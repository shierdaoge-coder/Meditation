import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { documentKind, isMemoryDate, sha256 } from './memory-files.mjs';

const deletionLog = 'memoryDeletionLog.md';

function isHash(value) {
  return typeof value === 'string' && /^[a-f\d]{64}$/.test(value);
}

function validSource(host, sessionId) {
  return ['dsh', 'codex'].includes(host) && typeof sessionId === 'string' && Boolean(sessionId.trim());
}

function validateScope({ date, host, sessionId, after, through }) {
  if (!isMemoryDate(date) || !validSource(host, sessionId)) {
    throw new Error('Invalid material date or source');
  }
  if (!Number.isSafeInteger(after) || !Number.isSafeInteger(through) || after < -1 || through < after) {
    throw new Error('Invalid material cursor range');
  }
}

function readMaterial(materials) {
  if (materials?.version !== 1 || !Array.isArray(materials.documents)) throw new Error('Expected a version 1 material bundle');
  const { date, source = {}, range = {} } = materials;
  const scope = { date, host: source.host, sessionId: source.sessionId, after: range.after, through: range.through };
  validateScope(scope);
  if (source.cursorUnit !== (source.host === 'dsh' ? 'sequence' : 'line')) throw new Error('Unexpected material cursor unit');
  if (!Number.isSafeInteger(range.completeThrough) || range.through > range.completeThrough) throw new Error('Material cursor exceeds the complete archive range');
  const paths = new Set();
  const documents = materials.documents.map((document) => {
    const { path, kind, sha256: hash } = document ?? {};
    if (!kind || documentKind(path, date) !== kind || !(isHash(hash) || (kind === 'anchor' && hash === null))) {
      throw new Error('Invalid material document');
    }
    const key = process.platform === 'win32' ? path.toLowerCase() : path;
    if (paths.has(key)) throw new Error(`Duplicate material document ${path}`);
    paths.add(key);
    return { path, kind, hash };
  });
  for (const kind of ['anchor', 'memory', 'trait', 'reference']) {
    if (!documents.some((document) => document.kind === kind)) throw new Error(`Missing ${kind} document in materials`);
  }
  return { scope, documents };
}

function readChanges(plan, documents) {
  if (!Array.isArray(plan?.changes) || Object.keys(plan).length !== 1) throw new InvalidMemoryEdit('Expected a JSON object with a changes array');
  const writable = new Map(documents.filter(({ kind }) => kind !== 'reference').map(({ path, kind }) => [path, kind]));
  return plan.changes.map((change) => {
    const { path, op, old, text, reason } = change ?? {};
    const kind = writable.get(path);
    if (!kind) throw new InvalidMemoryEdit(`Change targets a file outside the writable material documents: ${path}`);
    if (kind === 'anchor' && op !== 'append') throw new InvalidMemoryEdit('Daily anchors accept append operations');
    if (op === 'append' && Object.keys(change).length === 3 && typeof text === 'string' && text.trim()) return { path, op, text };
    if (typeof old === 'string' && old.trim() && Object.keys(change).length === 4) {
      if (op === 'replace' && typeof text === 'string' && text.trim()) return { path, op, old, text };
      if (op === 'remove' && typeof reason === 'string' && reason.trim()) return { path, op, old, reason };
    }
    throw new InvalidMemoryEdit(`Invalid change for ${path}`);
  });
}

async function statIfPresent(path) {
  try { return await fs.lstat(path); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function requireRegularFile(path) {
  const stat = await statIfPresent(path);
  if (stat && !stat.isFile()) throw new Error(`Expected a regular file at ${path}`);
  return Boolean(stat);
}

async function requireDirectory(path, create = false) {
  if (create) await fs.mkdir(path, { recursive: true });
  const stat = await statIfPresent(path);
  if (stat && !stat.isDirectory()) throw new Error(`Expected a local directory at ${path}`);
}

async function notePath(root, path, createParent = false) {
  if (path.startsWith('anchor-backups/')) await requireDirectory(join(root, 'anchor-backups'), createParent);
  return join(root, path);
}

async function snapshot(root, path) {
  const file = await notePath(root, path);
  if (!await requireRegularFile(file)) return { hash: null, text: '' };
  const bytes = await fs.readFile(file);
  const text = bytes.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw new Error(`Expected valid UTF-8 in ${path}`);
  return { hash: sha256(bytes), text };
}

function newlineFor(text) {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

function withNewlines(text, newline) {
  return text.replace(/\r?\n/g, newline);
}

function append(text, addition) {
  const newline = newlineFor(text);
  const block = withNewlines(addition, newline);
  return `${text}${text && !text.endsWith('\n') ? newline : ''}${block}${block.endsWith('\n') ? '' : newline}`;
}

function startsWithAnchorDate(text, date) {
  const heading = /^#[ \t]+[^\r\n]+/u.exec(text.trimStart())?.[0];
  return heading?.match(/\d{4}-\d\d-\d\d/u)?.[0] === date;
}

function canAppendToNewerAnchor(current, originalHash, date) {
  if (!startsWithAnchorDate(current.text, date)) return false;
  if (originalHash === null || originalHash === sha256('')) return true;

  // A saved delivery may only contain the original hash. The existing
  // append routine preserves it as a prefix ending at a line boundary.
  const digest = createHash('sha256');
  let offset = 0;
  for (const newline of current.text.matchAll(/\r?\n/g)) {
    digest.update(current.text.slice(offset, newline.index));
    if (digest.copy().digest('hex') === originalHash) return true;
    digest.update(newline[0]);
    if (digest.copy().digest('hex') === originalHash) return true;
    offset = newline.index + newline[0].length;
  }
  return false;
}

function originalOffset(text, normalizedOffset) {
  let removed = 0;
  for (const newline of text.matchAll(/\r\n/g)) {
    if (newline.index - removed >= normalizedOffset) break;
    removed++;
  }
  return normalizedOffset + removed;
}

export class InvalidMemoryEdit extends Error {}

function edit(text, change) {
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const body = bom ? text.slice(1) : text;
  if (change.op === 'append') return bom + append(body, change.text);

  const normalized = withNewlines(body, '\n');
  const old = withNewlines(change.old, '\n');
  const at = normalized.indexOf(old);
  if (at < 0) throw new InvalidMemoryEdit(`Old text not found in ${change.path}`);
  if (normalized.indexOf(old, at + 1) !== -1) throw new InvalidMemoryEdit(`Ambiguous old text in ${change.path}`);
  const start = originalOffset(body, at);
  const end = originalOffset(body, at + old.length);
  const replacement = change.op === 'remove' ? '' : withNewlines(change.text, newlineFor(body));
  return bom + body.slice(0, start) + replacement + body.slice(end);
}

function occursOnce(text, fragment) {
  const first = text.indexOf(fragment);
  return first >= 0 && text.indexOf(fragment, first + 1) < 0;
}

function coveredRemoval(file, change, preceding) {
  const old = withNewlines(change.old, '\n');
  const original = withNewlines(file.original, '\n');
  if (withNewlines(file.draft, '\n').includes(old) || !occursOnce(original, old)) return false;
  const lines = old.replace(/^\n|\n$/g, '');
  const sameFile = preceding.filter(edit => edit.path === change.path);
  if (sameFile.some(edit => edit.op === 'remove' && withNewlines(edit.old, '\n').replace(/^\n|\n$/g, '') === lines)) return false;
  return sameFile.some(edit => {
    if (edit.op !== 'replace') return false;
    const replaced = withNewlines(edit.old, '\n');
    return occursOnce(original, replaced) && `\n${replaced}\n`.includes(`\n${lines}\n`) && !withNewlines(edit.text, '\n').includes(old);
  });
}

async function planBatch(root, batchId, scope, documents, changes) {
  const files = new Map();
  for (const { path, kind, hash } of documents) {
    const current = await snapshot(root, path);
    const newerAnchor = current.hash !== hash;
    if (newerAnchor && (kind !== 'anchor' || !canAppendToNewerAnchor(current, hash, scope.date))) {
      throw new Error(`Material version conflict in ${path}`);
    }
    files.set(path, { path, before: current.hash, original: current.text, draft: current.text, newerAnchor });
  }
  for (const [index, change] of changes.entries()) {
    const file = files.get(change.path);
    if (change.op === 'remove' && coveredRemoval(file, change, changes.slice(0, index))) continue;
    const addition = file.newerAnchor && startsWithAnchorDate(change.text, scope.date)
      ? { ...change, text: '\n\n#' + change.text.trimStart() } : change;
    file.draft = edit(file.draft, addition);
  }
  const removals = changes.filter(({ op }) => op === 'remove');
  if (removals.length) {
    const current = await snapshot(root, deletionLog);
    const oneLine = (text) => text.trim().replace(/\s+/g, ' ');
    const entries = removals.map(({ path, old, reason }) => `- ${new Date().toISOString()} 从 ${path} 移除「${oneLine(old)}」。依据为${oneLine(reason)}。`).join('\n');
    const base = current.hash === null ? '# 记忆删除与更正日志\n' : current.text;
    files.set(deletionLog, {
      path: deletionLog, before: current.hash, original: current.text,
      draft: append(base, `\n## ${scope.date} 记忆整理\n\n${entries}\n`),
    });
  }
  return {
    batchId, ...scope, removals: removals.length,
    files: [...files.values()].map(({ path, before, original, draft }) => (
      original === draft ? { path, before, after: before } : { path, before, after: sha256(draft), text: draft }
    )),
  };
}

function checkBatch(batch) {
  validateScope(batch);
  if (!isHash(batch.batchId) || !Array.isArray(batch.files) || !Number.isSafeInteger(batch.removals) || batch.removals < 0) {
    throw new Error('Invalid pending memory batch');
  }
  const paths = new Set();
  for (const { path, before, after, text } of batch.files) {
    const key = process.platform === 'win32' && typeof path === 'string' ? path.toLowerCase() : path;
    const kind = documentKind(path, batch.date);
    if ((!kind && path !== deletionLog) || paths.has(key) || !(before === null || isHash(before))) {
      throw new Error('Invalid file in pending memory batch');
    }
    if (text === undefined ? after !== before : kind === 'reference' || typeof text !== 'string' || sha256(text) !== after) {
      throw new Error(`Invalid pending content for ${path}`);
    }
    paths.add(key);
  }
}

function positionFor(db, host, sessionId) {
  return db.prepare('SELECT position FROM cursors WHERE host = ? AND session_id = ?').get(host, sessionId)?.position ?? null;
}

function checkCursor(db, { host, sessionId, after }) {
  const current = positionFor(db, host, sessionId);
  if (current !== null && current !== after) throw new Error(`Cursor conflict. Expected ${current}, got ${after}`);
}

async function replaceFile(root, stateDir, batchId, index, file) {
  const target = await notePath(root, file.path, true);
  const temporary = join(stateDir, `stage-${batchId}-${index}.tmp`);
  if (await requireRegularFile(temporary)) await fs.unlink(temporary);
  const handle = await fs.open(temporary, 'wx');
  try {
    try {
      await handle.writeFile(file.text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    if ((await snapshot(root, file.path)).hash !== file.before) throw new Error(`Concurrent edit in ${file.path}`);
    await fs.rename(temporary, target);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

async function finishBatch(root, stateDir, db, batch) {
  checkBatch(batch);
  checkCursor(db, batch);
  const current = await Promise.all(batch.files.map(({ path }) => snapshot(root, path)));
  for (const [index, file] of batch.files.entries()) {
    const { hash } = current[index];
    if (hash !== file.before && hash !== file.after) throw new Error(`Recovery version conflict in ${file.path}`);
  }
  for (const [index, file] of batch.files.entries()) {
    if (current[index].hash !== file.after) await replaceFile(root, stateDir, batch.batchId, index, file);
  }
  for (const file of batch.files) {
    if ((await snapshot(root, file.path)).hash !== file.after) throw new Error(`Could not verify written version of ${file.path}`);
  }

  const { batchId, host, sessionId, after, through, removals } = batch;
  const receipt = { batchId, host, sessionId, after, through, removals, files: batch.files.filter(({ text }) => text !== undefined).map(({ path }) => path) };
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(`INSERT INTO cursors(host, session_id, position) VALUES (?, ?, ?)
      ON CONFLICT(host, session_id) DO UPDATE SET position = excluded.position`).run(host, sessionId, through);
    db.prepare('INSERT INTO receipts(batch_id, payload) VALUES (?, ?)').run(batchId, JSON.stringify(receipt));
    db.exec('DELETE FROM pending WHERE slot = 1');
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return receipt;
}

async function withWriter(root, operation) {
  const stateDir = join(root, '.meditation');
  await requireDirectory(stateDir, true);
  const lockFile = join(stateDir, 'writer.sqlite');
  const ledgerFile = join(stateDir, 'ledger.sqlite');
  await requireRegularFile(lockFile);
  const lock = new DatabaseSync(lockFile);
  try {
    // The writer lock stays held while the pending batch commits in the separate ledger.
    try { lock.exec('BEGIN IMMEDIATE'); }
    catch (error) {
      if ([5, 6].includes(error.errcode & 255)) throw new Error('Memory writer is busy', { cause: error });
      throw error;
    }
    await requireRegularFile(ledgerFile);
    const db = new DatabaseSync(ledgerFile);
    try {
      db.exec(`PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS cursors(host TEXT, session_id TEXT, position INTEGER, PRIMARY KEY(host, session_id));
        CREATE TABLE IF NOT EXISTS receipts(batch_id TEXT PRIMARY KEY, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS pending(slot INTEGER PRIMARY KEY CHECK(slot = 1), payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS pending_reviews(
          host TEXT NOT NULL, session_id TEXT NOT NULL,
          after_position INTEGER NOT NULL, through_position INTEGER NOT NULL,
          snapshot TEXT, delivery TEXT,
          PRIMARY KEY(host, session_id)
        );
        CREATE TABLE IF NOT EXISTS wake_attempts(
          id TEXT PRIMARY KEY, host TEXT NOT NULL, session_id TEXT NOT NULL,
          after_position INTEGER NOT NULL, last_visible INTEGER NOT NULL,
          expires_at INTEGER NOT NULL, status TEXT NOT NULL, result TEXT, run_day TEXT
        );
        CREATE TABLE IF NOT EXISTS codex_maintenance_turns(
          session_id TEXT NOT NULL, turn_id TEXT NOT NULL, prompt_sha256 TEXT NOT NULL,
          wake_id TEXT NOT NULL UNIQUE, PRIMARY KEY(session_id, turn_id)
        );`);
      const wakeColumns = db.prepare('PRAGMA table_info(wake_attempts)').all().map(({ name }) => name);
      if (!wakeColumns.includes('result')) {
        db.exec('ALTER TABLE wake_attempts ADD COLUMN result TEXT');
      }
      if (!wakeColumns.includes('run_day')) {
        db.exec('ALTER TABLE wake_attempts ADD COLUMN run_day TEXT');
      }
      const reviewColumns = db.prepare('PRAGMA table_info(pending_reviews)').all().map(({ name }) => name);
      if (!reviewColumns.includes('snapshot')) db.exec('ALTER TABLE pending_reviews ADD COLUMN snapshot TEXT');
      if (!reviewColumns.includes('delivery')) db.exec('ALTER TABLE pending_reviews ADD COLUMN delivery TEXT');
      return await operation(stateDir, db);
    } finally {
      db.close();
    }
  } finally {
    lock.close();
  }
}

async function finishPending(root, stateDir, db) {
  const pending = db.prepare('SELECT payload FROM pending WHERE slot = 1').get();
  if (pending) return finishBatch(root, stateDir, db, JSON.parse(pending.payload));
}

function preparePlan(materials, plan) {
  const { scope, documents } = readMaterial(materials);
  const changes = readChanges(plan, documents);
  const batchId = sha256(JSON.stringify({ scope, documents, changes }));
  return { scope, documents, changes, batchId };
}

async function applyPlan(root, stateDir, db, { scope, documents, changes, batchId }) {
  const previous = db.prepare('SELECT payload FROM receipts WHERE batch_id = ?').get(batchId);
  if (previous) return { ...JSON.parse(previous.payload), replayed: true };
  checkCursor(db, scope);

  const batch = await planBatch(root, batchId, scope, documents, changes);
  db.prepare('INSERT INTO pending (slot, payload) VALUES (1, ?)').run(JSON.stringify(batch));
  return { ...await finishBatch(root, stateDir, db, batch), replayed: false };
}

export async function applyChanges({ memoryRoot, materials, plan }) {
  const prepared = preparePlan(materials, plan);
  const root = await fs.realpath(memoryRoot);
  return withWriter(root, async (stateDir, db) => {
    await finishPending(root, stateDir, db);
    return applyPlan(root, stateDir, db, prepared);
  });
}

async function finishWakeResult(root, stateDir, db, row) {
  const { materials, text, ...outcome } = JSON.parse(row.result);
  let prepared;
  try { prepared = preparePlan(materials, JSON.parse(text)); }
  catch (error) {
    db.prepare("UPDATE wake_attempts SET status = 'invalid-plan' WHERE id = ?").run(row.id);
    const message = error instanceof SyntaxError ? 'Wake result is not valid JSON' : error.message;
    return { state: 'invalid-plan', wakeId: row.id, message, ...outcome };
  }
  let receipt;
  try { receipt = await applyPlan(root, stateDir, db, prepared); }
  catch (error) {
    if (outcome.review && error instanceof InvalidMemoryEdit) {
      // These edits fail before the writer stages any file replacements.
      db.prepare('DELETE FROM wake_attempts WHERE id = ?').run(row.id);
      return { state: 'invalid-plan', message: error.message };
    }
    return { state: 'write-pending', wakeId: row.id, message: error.message, ...outcome };
  }
  const completed = outcome.review
    ? JSON.stringify({ review: outcome.review, receiptBatchId: receipt.batchId }) : null;
  db.prepare("UPDATE wake_attempts SET status = 'completed', result = ? WHERE id = ?").run(completed, row.id);
  return { state: 'completed', wakeId: row.id, ...outcome, receipt };
}

export async function recoverMemoryWrites(memoryRoot, source, { passiveReview = false } = {}) {
  if (source && !validSource(source.host, source.sessionId)) throw new Error('Invalid archive source');
  const root = await fs.realpath(memoryRoot);
  const stateDir = join(root, '.meditation');
  await requireDirectory(stateDir);
  if (!await requireRegularFile(join(stateDir, 'ledger.sqlite'))) return;
  return withWriter(root, async (stateDir, db) => {
    const receipt = await finishPending(root, stateDir, db);
    if (source) {
      const row = (passiveReview
        ? db.prepare("SELECT id, status, result FROM wake_attempts WHERE host = ? AND session_id = ? AND status = 'result-ready' " +
          "AND json_type(result, '$.review') = 'object' ORDER BY expires_at LIMIT 1")
        : db.prepare(`SELECT id, status, result FROM wake_attempts WHERE host = ? AND session_id = ?
          AND status IN ('result-ready', 'invalid-plan', 'uncertain') ORDER BY expires_at DESC LIMIT 1`)).get(source.host, source.sessionId);
      if (row?.status === 'result-ready') return finishWakeResult(root, stateDir, db, row);
      if (row) return { state: row.status, wakeId: row.id };
    }
    if (receipt) return { state: 'recovered', receipt };
  });
}

function dailyAttempt(db, host, sessionId, date) {
  return db.prepare("SELECT status FROM wake_attempts WHERE host = ? AND session_id = ? AND run_day = ? AND status IN ('completed', 'failed', 'interrupted') LIMIT 1")
    .get(host, sessionId, date);
}

export async function readDailyAttempt({ memoryRoot, host, sessionId, date }) {
  if (!validSource(host, sessionId) || !isMemoryDate(date)) throw new Error('Invalid daily archive scope');
  const stateDir = join(await fs.realpath(memoryRoot), '.meditation');
  await requireDirectory(stateDir);
  const file = join(stateDir, 'ledger.sqlite');
  if (!await requireRegularFile(file)) return;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (db.prepare('PRAGMA table_info(wake_attempts)').all().some(({ name }) => name === 'run_day')) {
      return dailyAttempt(db, host, sessionId, date);
    }
  } finally { db.close(); }
}

export async function registerPendingReview({ memoryRoot, host, sessionId, date, after, through, snapshot }) {
  validateScope({ date, host, sessionId, after, through });
  if (through === after) throw new Error('Pending review needs a new archive range');
  const root = await fs.realpath(memoryRoot);
  return withWriter(root, (_stateDir, db) => {
    const cursor = positionFor(db, host, sessionId);
    if (cursor !== null && cursor !== after) return { state: 'cursor-changed', cursor };
    const prior = dailyAttempt(db, host, sessionId, date);
    if (prior) return { state: 'daily-limit', attemptStatus: prior.status };

    const result = db.prepare(
      'INSERT INTO pending_reviews(host, session_id, after_position, through_position, snapshot) VALUES (?, ?, ?, ?, ?) ' +
      'ON CONFLICT(host, session_id) DO UPDATE SET ' +
      'after_position = excluded.after_position, through_position = excluded.through_position, ' +
      'snapshot = excluded.snapshot, delivery = CASE WHEN pending_reviews.after_position = excluded.after_position ' +
      'THEN pending_reviews.delivery ELSE NULL END ' +
      'WHERE pending_reviews.after_position <> excluded.after_position ' +
      'OR pending_reviews.through_position < excluded.through_position ' +
      'OR (pending_reviews.through_position = excluded.through_position AND pending_reviews.snapshot IS NOT excluded.snapshot)'
    ).run(host, sessionId, after, through, snapshot === undefined ? null : JSON.stringify(snapshot));
    const pending = db.prepare('SELECT after_position, through_position FROM pending_reviews WHERE host = ? AND session_id = ?')
      .get(host, sessionId);
    return { state: 'review-pending', after: pending.after_position, through: pending.through_position, changed: result.changes !== 0 };
  });
}

function pendingReviewRow(db, host, sessionId) {
  return db.prepare('SELECT * FROM pending_reviews WHERE host = ? AND session_id = ?').get(host, sessionId);
}

const reviewAttemptId = (host, sessionId, batchId) => sha256(JSON.stringify(['passive-review', host, sessionId, batchId]));

export async function readPendingReview({ memoryRoot, host, sessionId }) {
  if (!validSource(host, sessionId)) throw new Error('Invalid pending review source');
  const stateDir = join(await fs.realpath(memoryRoot), '.meditation');
  await requireDirectory(stateDir);
  const file = join(stateDir, 'ledger.sqlite');
  if (!await requireRegularFile(file)) return;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'pending_reviews' AND type = 'table'").get()) return;
    const row = pendingReviewRow(db, host, sessionId);
    if (!row) return;
    const cursor = positionFor(db, host, sessionId);
    if (cursor !== null && cursor !== row.after_position) return;
    return {
      after: row.after_position, through: row.through_position,
      snapshot: row.snapshot ? JSON.parse(row.snapshot) : undefined,
      delivery: row.delivery ? JSON.parse(row.delivery) : undefined,
    };
  } finally { db.close(); }
}

export async function claimReviewDelivery({ memoryRoot, host, sessionId, pending, delivery }) {
  if (!validSource(host, sessionId)) throw new Error('Invalid pending review source');
  const root = await fs.realpath(memoryRoot);
  return withWriter(root, (_stateDir, db) => {
    const row = pendingReviewRow(db, host, sessionId);
    const cursor = positionFor(db, host, sessionId);
    if (!row || row.delivery || row.after_position !== pending.after || row.through_position !== pending.through ||
        (cursor !== null && cursor !== pending.after) || row.snapshot !== JSON.stringify(pending.snapshot)) return false;
    db.prepare('UPDATE pending_reviews SET delivery = ? WHERE host = ? AND session_id = ?')
      .run(JSON.stringify(delivery), host, sessionId);
    return true;
  });
}

export async function resolveReviewDelivery({ memoryRoot, host, sessionId, id, delivered }) {
  if (!validSource(host, sessionId)) throw new Error('Invalid pending review source');
  const root = await fs.realpath(memoryRoot);
  return withWriter(root, (_stateDir, db) => {
    const row = pendingReviewRow(db, host, sessionId);
    const delivery = row?.delivery && JSON.parse(row.delivery);
    if (!delivery || delivery.id !== id) return false;
    if (!delivered && db.prepare('SELECT 1 FROM wake_attempts WHERE id = ?').get(reviewAttemptId(host, sessionId, id))) return false;
    db.prepare('UPDATE pending_reviews SET delivery = ? WHERE host = ? AND session_id = ?')
      .run(delivered ? JSON.stringify({ ...delivery, verified: true }) : null, host, sessionId);
    return true;
  });
}

export async function submitReviewPlan({ memoryRoot, host, sessionId, batchId, plan, confirmedDelivery }) {
  if (!validSource(host, sessionId) || host !== 'codex' ||
      typeof batchId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(batchId)) {
    throw new Error('Invalid review batch or session');
  }
  const root = await fs.realpath(memoryRoot);
  const stateDir = join(root, '.meditation');
  await requireDirectory(stateDir);
  if (!await requireRegularFile(join(stateDir, 'ledger.sqlite'))) return { state: 'review-not-delivered' };
  const id = reviewAttemptId(host, sessionId, batchId);
  const text = JSON.stringify(plan);
  const planHash = sha256(text);
  return withWriter(root, async (stateDir, db) => {
    let row = db.prepare('SELECT id, status, result FROM wake_attempts WHERE id = ?').get(id);
    if (row) {
      const saved = JSON.parse(row.result);
      if (saved?.review?.planHash !== planHash) return { state: 'review-plan-conflict' };
      if (row.status === 'completed') {
        const receipt = db.prepare('SELECT payload FROM receipts WHERE batch_id = ?').get(saved.receiptBatchId);
        if (!receipt) throw new Error('Completed review receipt is missing');
        return { state: 'completed', receipt: { ...JSON.parse(receipt.payload), replayed: true } };
      }
      if (row.status !== 'result-ready') return { state: row.status };
    } else {
      const pending = pendingReviewRow(db, host, sessionId);
      const delivery = pending?.delivery && JSON.parse(pending.delivery);
      if (!confirmedDelivery || delivery?.id !== batchId || delivery.contextSha256 !== confirmedDelivery.contextSha256 ||
          delivery.turn !== confirmedDelivery.turn) return { state: 'review-not-delivered' };
      const { date, through, documents, lastVisible } = delivery;
      const after = pending.after_position;
      if (!Number.isSafeInteger(lastVisible) || lastVisible <= after || lastVisible > through || through > pending.through_position) {
        throw new Error('Invalid delivered review range');
      }
      const materials = {
        version: 1, date, source: { host, sessionId, cursorUnit: 'line' },
        range: { after, through, completeThrough: through }, documents,
      };
      const prepared = preparePlan(materials, plan);
      checkCursor(db, prepared.scope);
      const prior = dailyAttempt(db, host, sessionId, date);
      if (prior) return { state: 'daily-limit', attemptStatus: prior.status };
      const result = JSON.stringify({ materials, text, turn: delivery.turn, review: { batchId, planHash } });
      db.prepare(`INSERT INTO wake_attempts(id, host, session_id, after_position, last_visible, expires_at, status, result, run_day)
        VALUES (?, ?, ?, ?, ?, ?, 'result-ready', ?, ?)`).run(id, host, sessionId, after, lastVisible, Date.now(), result, date);
      row = { id, status: 'result-ready', result };
    }
    try { await finishPending(root, stateDir, db); }
    catch (error) { return { state: 'write-pending', wakeId: id, message: error.message }; }
    return finishWakeResult(root, stateDir, db, row);
  });
}

export async function reserveWake({ memoryRoot, materials, now, expiresAt, once = false, oncePerDate = false }) {
  const { scope, documents } = readMaterial(materials);
  const { date, host, sessionId, after, through } = scope;
  const lastVisible = materials.messages?.at(-1)?.at;
  if (!Number.isSafeInteger(lastVisible) || lastVisible <= after || lastVisible > through) throw new Error('Wake reservation needs a visible archive increment');
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(expiresAt) || expiresAt <= now) throw new Error('Invalid wake deadline');
  const root = await fs.realpath(memoryRoot);
  const id = randomBytes(32).toString('hex');
  return withWriter(root, async (_stateDir, db) => {
    checkCursor(db, scope);
    db.prepare("DELETE FROM wake_attempts WHERE status = 'reserved' AND expires_at <= ?").run(now);
    const duplicate = db.prepare(`SELECT id, status, expires_at FROM wake_attempts WHERE host = ? AND session_id = ?
      AND (? OR (after_position = ? AND last_visible >= ?) OR status IN ('running', 'uncertain', 'result-ready', 'invalid-plan'))
      ORDER BY expires_at DESC LIMIT 1`).get(host, sessionId, Number(once), after, lastVisible);
    if (duplicate?.status === 'uncertain' || (duplicate?.status === 'running' && duplicate.expires_at <= now)) {
      return { state: 'uncertain', wakeId: duplicate.id };
    }
    if (duplicate) return { state: 'already-attempted', attemptStatus: duplicate.status };
    const today = oncePerDate && dailyAttempt(db, host, sessionId, date);
    if (today) return { state: 'daily-limit', attemptStatus: today.status };
    if (db.prepare("SELECT 1 FROM wake_attempts WHERE status IN ('reserved', 'running', 'result-ready') AND expires_at > ? LIMIT 1").get(now)) {
      return { state: 'writer-in-use' };
    }
    if (db.prepare('SELECT 1 FROM pending WHERE slot = 1').get()) return { state: 'pending-writes' };
    for (const { path, hash } of documents) {
      if ((await snapshot(root, path)).hash !== hash) return { state: 'material-changed' };
    }
    db.prepare(`INSERT INTO wake_attempts(id, host, session_id, after_position, last_visible, expires_at, status, run_day)
      VALUES (?, ?, ?, ?, ?, ?, 'reserved', ?)`).run(id, host, sessionId, after, lastVisible, expiresAt, oncePerDate ? date : null);
    return { state: 'reserved', id };
  });
}

export async function beginWakeDispatch({ memoryRoot, id, now }) {
  if (!isHash(id) || !Number.isSafeInteger(now)) throw new Error('Invalid wake dispatch');
  const root = await fs.realpath(memoryRoot);
  return withWriter(root, (_stateDir, db) => db.prepare(`UPDATE wake_attempts SET status = 'running'
    WHERE id = ? AND status = 'reserved' AND expires_at > ?`).run(id, now).changes === 1);
}

export async function saveWakeResult({ memoryRoot, id, materials, result, reason, inputBytes }) {
  if (!isHash(id) || typeof result?.text !== 'string') throw new Error('Expected a complete text wake result');
  const { scope, documents } = readMaterial(materials);
  const materialVersion = { version: materials.version, date: materials.date, source: materials.source, range: materials.range,
    documents: documents.map(({ path, kind, hash }) => ({ path, kind, sha256: hash })) };
  const saved = JSON.stringify({ materials: materialVersion, text: result.text, usage: result.usage, turn: result.turn, reason, inputBytes });
  const stateDir = join(await fs.realpath(memoryRoot), '.meditation');
  await requireDirectory(stateDir);
  const ledger = join(stateDir, 'ledger.sqlite');
  if (!await requireRegularFile(ledger)) throw new Error('Wake ledger is unavailable');
  // Recording an answer does not depend on acquiring the file-replacement lock.
  const db = new DatabaseSync(ledger);
  try {
    db.exec('PRAGMA busy_timeout = 2000; PRAGMA synchronous = FULL');
    const update = db.prepare(`UPDATE wake_attempts SET status = 'result-ready', result = ?
      WHERE id = ? AND host = ? AND session_id = ? AND after_position = ? AND status = 'running'`)
      .run(saved, id, scope.host, scope.sessionId, scope.after);
    if (update.changes !== 1) throw new Error('Wake result does not match a dispatched attempt');
  } finally { db.close(); }
}

export async function readWakeResult({ memoryRoot, id }) {
  if (!isHash(id)) throw new Error('Invalid wake result ID');
  const stateDir = join(await fs.realpath(memoryRoot), '.meditation');
  await requireDirectory(stateDir);
  const ledger = join(stateDir, 'ledger.sqlite');
  if (!await requireRegularFile(ledger)) return null;
  const db = new DatabaseSync(ledger, { readOnly: true });
  try {
    if (!db.prepare('PRAGMA table_info(wake_attempts)').all().some(({ name }) => name === 'result')) return null;
    const row = db.prepare('SELECT status, result FROM wake_attempts WHERE id = ?').get(id);
    return row?.result ? { wakeId: id, state: row.status, ...JSON.parse(row.result) } : null;
  } finally { db.close(); }
}

export async function finishWake({ memoryRoot, id, status }) {
  if (!isHash(id) || !['completed', 'failed', 'interrupted', 'uncertain', 'not-dispatched'].includes(status)) throw new Error('Invalid wake completion');
  const root = await fs.realpath(memoryRoot);
  return withWriter(root, (_stateDir, db) => {
    if (status === 'not-dispatched') db.prepare("DELETE FROM wake_attempts WHERE id = ? AND status IN ('reserved', 'running')").run(id);
    else db.prepare("UPDATE wake_attempts SET status = ? WHERE id = ? AND status = 'running'").run(status, id);
  });
}

export async function recordCodexMaintenanceTurn({ memoryRoot, sessionId, wakeId, turnId, promptSha256 }) {
  if (!validSource('codex', sessionId) || !isHash(wakeId) || !isHash(promptSha256) ||
      typeof turnId !== 'string' || !turnId.trim()) throw new Error('Invalid Codex maintenance turn');
  const root = await fs.realpath(memoryRoot);
  return withWriter(root, (_stateDir, db) => {
    const existing = db.prepare('SELECT * FROM codex_maintenance_turns WHERE wake_id = ?').get(wakeId);
    if (existing) {
      if (existing.session_id !== sessionId || existing.turn_id !== turnId || existing.prompt_sha256 !== promptSha256) {
        throw new Error('Codex wake already has a different turn marker');
      }
      return;
    }
    const saved = db.prepare(`INSERT INTO codex_maintenance_turns(session_id, turn_id, prompt_sha256, wake_id)
      SELECT session_id, ?, ?, id FROM wake_attempts
      WHERE id = ? AND host = 'codex' AND session_id = ? AND status = 'running'`)
      .run(turnId, promptSha256, wakeId, sessionId);
    if (saved.changes !== 1) throw new Error('Codex turn does not match a dispatched wake');
  });
}

export async function readCodexMaintenanceTurns({ memoryRoot, sessionId }) {
  if (!validSource('codex', sessionId)) throw new Error('Invalid Codex archive source');
  const stateDir = join(await fs.realpath(memoryRoot), '.meditation');
  await requireDirectory(stateDir);
  const file = join(stateDir, 'ledger.sqlite');
  if (!await requireRegularFile(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'codex_maintenance_turns'").get();
    return exists ? db.prepare(`SELECT turn_id AS turnId, prompt_sha256 AS promptSha256
      FROM codex_maintenance_turns WHERE session_id = ? ORDER BY turn_id`).all(sessionId) : [];
  } finally { db.close(); }
}

export async function readArchiveCursor({ memoryRoot, host, sessionId }) {
  if (!validSource(host, sessionId)) throw new Error('Invalid archive source');
  const stateDir = join(await fs.realpath(memoryRoot), '.meditation');
  await requireDirectory(stateDir);
  const ledgerFile = join(stateDir, 'ledger.sqlite');
  if (!await requireRegularFile(ledgerFile)) return null;
  const db = new DatabaseSync(ledgerFile, { readOnly: true });
  try {
    const initialized = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'cursors'").get();
    return initialized ? positionFor(db, host, sessionId) : null;
  } finally { db.close(); }
}

if (import.meta.main) {
  try {
    const [materialFile, changesFile, memoryRoot] = process.argv.slice(2);
    if (process.argv.length !== 5) throw new Error('Usage: node apply-changes.mjs <material.json> <changes.json> <memory-root> or --inspect-wake <memory-root> <wake-id>');
    if (materialFile === '--inspect-wake') {
      process.stdout.write(`${JSON.stringify(await readWakeResult({ memoryRoot: resolve(changesFile), id: memoryRoot }))}\n`);
    } else {
      const [materials, plan] = (await Promise.all([fs.readFile(materialFile, 'utf8'), fs.readFile(changesFile, 'utf8')]))
        .map((content) => JSON.parse(content.replace(/^\uFEFF/, '')));
      process.stdout.write(`${JSON.stringify(await applyChanges({ memoryRoot: resolve(memoryRoot), materials, plan }))}\n`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
