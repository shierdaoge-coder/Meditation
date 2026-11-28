import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function networkRecoveryEnabled(settings, host) {
  return host === undefined
    ? settings?.networkRecovery?.dsh === true || settings?.networkRecovery?.codex === true
    : settings?.networkRecovery?.[host] === true;
}

export function networkRecoveryBinding(source, settings) {
  const recoveryAfter = settings?.networkRecovery?.[source.host + 'After'] ?? -1;
  if (!Number.isSafeInteger(recoveryAfter) || recoveryAfter < -1) {
    throw new Error('Invalid network recovery activation position');
  }
  return { ...source, recoveryAfter };
}

export function networkRecoveryProbeUrl(settings, host, provider) {
  const urls = settings?.networkRecovery?.[host + 'ProbeUrls'];
  const value = provider && Object.hasOwn(urls ?? {}, provider) && urls[provider];
  if (typeof value !== 'string') return;
  try {
    const url = new URL(value);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash) return url.href;
  } catch {
    return;
  }
}

export async function networkRecoveryReachable(url, probe = fetch) {
  try {
    const response = await probe(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(2500) });
    return (response.status >= 200 && response.status < 400) || [401, 403, 404, 405].includes(response.status);
  } catch {
    return false;
  }
}

function bindingKey({ host, sessionId }) {
  if (!['dsh', 'codex'].includes(host) || typeof sessionId !== 'string' || !sessionId.trim()) {
    throw new Error('Network recovery needs a bound session');
  }
  return [host, sessionId];
}

export class NetworkRecoveryLedger {
  constructor(file) {
    mkdirSync(dirname(file), { recursive: true });
    const existing = lstatSync(file, { throwIfNoEntry: false });
    if (existing && !existing.isFile()) throw new Error('Expected a regular network recovery ledger');
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(`PRAGMA busy_timeout = 1000;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS recovery_sessions (
          host TEXT NOT NULL, session_id TEXT NOT NULL, author_position INTEGER NOT NULL,
          checkpoint TEXT, PRIMARY KEY(host, session_id)
        );
        CREATE TABLE IF NOT EXISTS interrupted_turns (
          host TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL,
          author_position INTEGER NOT NULL, reason TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('pending', 'submitting', 'submitted', 'superseded')),
          submission_id TEXT UNIQUE, recovery_turn TEXT,
          PRIMARY KEY(host, session_id, turn_id)
        );`);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close() { this.db.close(); }

  session(source) {
    return this.db.prepare('SELECT * FROM recovery_sessions WHERE host = ? AND session_id = ?').get(...bindingKey(source));
  }

  get(source, turnId) {
    return this.db.prepare(`SELECT * FROM interrupted_turns
      WHERE host = ? AND session_id = ? AND turn_id = ?`).get(...bindingKey(source), String(turnId));
  }

  submitting(source) {
    return this.db.prepare(`SELECT submission_id, turn_id FROM interrupted_turns
      WHERE host = ? AND session_id = ? AND state = 'submitting'`).get(...bindingKey(source));
  }

  observe(source, { authorPosition, failure, status, checkpoint, receipt }) {
    const key = bindingKey(source);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const previous = this.session(source);
      const previousCheckpoint = previous?.checkpoint && JSON.parse(previous.checkpoint);
      if (receipt) this.reconcileSubmission(source, receipt);
      // A slower read must not write an older snapshot over a concurrent poll.
      if (checkpoint && previousCheckpoint?.offset > checkpoint.offset) {
        this.db.exec('COMMIT');
        return { state: 'source-advanced' };
      }
      const position = Math.max(previous?.author_position ?? -1, authorPosition ?? -1);
      const savedCheckpoint = checkpoint ? JSON.stringify(checkpoint) : previous?.checkpoint ?? null;
      this.db.prepare(`INSERT INTO recovery_sessions VALUES (?, ?, ?, ?)
        ON CONFLICT(host, session_id) DO UPDATE SET author_position = excluded.author_position, checkpoint = excluded.checkpoint
        WHERE author_position <> excluded.author_position OR checkpoint IS NOT excluded.checkpoint`)
        .run(...key, position, savedCheckpoint);
      const floor = source.recoveryAfter ?? -1;
      this.db.prepare(`UPDATE interrupted_turns SET state = 'superseded'
        WHERE host = ? AND session_id = ? AND state = 'pending' AND (author_position < ? OR author_position <= ?)`)
        .run(...key, position, floor);
      if (failure && failure.authorPosition === position && position > floor) {
        this.db.prepare(`INSERT INTO interrupted_turns(host, session_id, turn_id, author_position, reason, state)
          VALUES (?, ?, ?, ?, ?, 'pending') ON CONFLICT(host, session_id, turn_id) DO NOTHING`)
          .run(...key, String(failure.turnId), position, failure.reason);
      }
      const sending = this.submitting(source);
      const current = this.db.prepare(`SELECT turn_id, state FROM interrupted_turns
        WHERE host = ? AND session_id = ? AND author_position = ?`).get(...key, position);
      this.db.exec('COMMIT');
      if (sending) return { state: 'awaiting-receipt', turnId: sending.turn_id };
      if (current?.state === 'pending') {
        return { state: status === 'idle' ? 'pending' : 'waiting-for-idle', turnId: current.turn_id };
      }
      if (current?.state === 'submitted') return { state: 'submitted', turnId: current.turn_id };
      return { state: status === 'idle' ? 'no-interruption' : status };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  // The native adapter reserves this ID immediately before a submission.
  beginSubmission(source, turnId) {
    const key = bindingKey(source);
    const updated = this.db.prepare(`UPDATE interrupted_turns
      SET state = 'submitting', submission_id = COALESCE(submission_id, ?)
      WHERE host = ? AND session_id = ? AND turn_id = ? AND state = 'pending'
        AND NOT EXISTS (SELECT 1 FROM interrupted_turns WHERE host = ? AND session_id = ? AND state = 'submitting')
      RETURNING submission_id`).get(randomUUID(), ...key, String(turnId), ...key);
    return updated?.submission_id;
  }

  reconcileSubmission(source, { submissionId, outcome, turnId }) {
    if (typeof submissionId !== 'string' || !submissionId) throw new Error('Missing network recovery submission ID');
    const key = bindingKey(source);
    if (outcome === 'accepted') {
      const recoveryTurn = turnId == null ? null : String(turnId);
      return this.db.prepare(`UPDATE interrupted_turns SET state = 'submitted', recovery_turn = COALESCE(recovery_turn, ?)
        WHERE host = ? AND session_id = ? AND submission_id = ? AND (recovery_turn IS NULL OR ? IS NULL OR recovery_turn = ?)`)
        .run(recoveryTurn, ...key, submissionId, recoveryTurn, recoveryTurn).changes === 1;
    }
    if (outcome !== 'not-submitted') return false;
    // Only explicit host evidence of an unaccepted submission can release this ID.
    return this.db.prepare(`UPDATE interrupted_turns SET state = CASE
        WHEN author_position = (SELECT author_position FROM recovery_sessions WHERE host = ? AND session_id = ?)
        THEN 'pending' ELSE 'superseded' END
      WHERE host = ? AND session_id = ? AND submission_id = ? AND state = 'submitting'`)
      .run(...key, ...key, submissionId).changes === 1;
  }
}

export async function checkNetworkRecovery(file, source, readEvidence) {
  const ledger = new NetworkRecoveryLedger(file);
  try {
    const saved = ledger.session(source)?.checkpoint;
    const snapshot = await readEvidence(saved ? JSON.parse(saved) : undefined, ledger.submitting(source)?.submission_id);
    return ledger.observe(source, snapshot);
  } finally {
    ledger.close();
  }
}
