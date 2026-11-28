import { open, stat } from 'node:fs/promises';
import { readArchiveLines } from './read-dialogue.mjs';

export const networkRecoverySource = 'meditation-network-recovery';

const localTransportCodes = new Set(['TRANSPORT', 'ECONNRESET', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT']);
const codexTransportKinds = new Set(['responsestreamdisconnected', 'responsestreamconnectionfailed', 'httpconnectionfailed']);
const knownConnectionMessage = /\b(?:stream disconnected before completion|error sending request for url|failed to connect|timed out (?:while )?connecting|ECONNRESET|ENETUNREACH|ETIMEDOUT)\b/i;

export function createDshRecoveryObserver() {
  let lastSeq = -1;
  let current;
  let authorPosition;
  let failure;
  const inbox = { 'next-turn': 0, 'next-step': 0 };
  let inboxKnown = true;
  const receipts = new Map();

  function observe(row) {
    const { type, data = {} } = row.event ?? row;
    const seq = row.seq ?? row.event?.seq;
    if (!Number.isSafeInteger(seq) || seq <= lastSeq) return;
    lastSeq = seq;
    if (type === 'agent/inbox/spliced') {
      const { target, start, removedCount = 0, inserted } = data;
      if (!Object.hasOwn(inbox, target) || !Number.isSafeInteger(start) || start < 0 ||
          !Number.isSafeInteger(removedCount) || removedCount < 0 || start + removedCount > inbox[target] ||
          !Array.isArray(inserted)) {
        inboxKnown = false;
        return;
      }
      inbox[target] += inserted.length - removedCount;
      if (inserted.some(message => message.source?.kind === 'user')) {
        authorPosition = seq;
        failure = undefined;
      }
    }
    if (type === 'turn/start') current = { id: data.turn };
    if (type === 'user/message') {
      if (data.source?.kind === 'user') {
        authorPosition = seq;
        failure = undefined;
        if (current) current.authorPosition = seq;
      }
      const submissionId = data.source?.requestId ?? data.id;
      if (data.source?.kind === networkRecoverySource && typeof submissionId === 'string' && current?.id != null) {
        receipts.set(submissionId, { submissionId, outcome: 'accepted', turnId: current.id });
      }
    }
    if (type !== 'turn/end' || !current || current.id == null || current.id !== data.turn) return;
    if (current.authorPosition != null && data.reason?.kind === 'error' &&
        localTransportCodes.has(data.reason.error?.code) && data.reason.error?.status == null) {
      failure = { turnId: current.id, authorPosition: current.authorPosition, reason: 'dsh-transport' };
    }
    current = undefined;
  }

  function snapshot(status, submissionId) {
    if (status === 'idle') {
      if (current || !inboxKnown) status = 'unknown';
      else if (inbox['next-turn'] || inbox['next-step']) status = 'busy';
    }
    return {
      authorPosition, failure, receipt: receipts.get(submissionId),
      status,
    };
  }

  return { observe, snapshot };
}

function codexConnectionFailure(error) {
  if (!error) return false;
  const info = error.codex_error_info ?? error.codexErrorInfo;
  const kind = typeof info === 'string' ? info : Object.keys(info ?? {})[0];
  const details = info?.[kind];
  if ((details?.http_status_code ?? details?.httpStatusCode) != null) return false;
  const normalized = kind?.replaceAll('_', '').toLowerCase();
  return codexTransportKinds.has(normalized) ||
    ((normalized == null || normalized === 'other') && knownConnectionMessage.test(error.message ?? ''));
}

async function startCodexCheckpoint(source, size) {
  const floor = source.recoveryAfter;
  if (!(floor > 0)) return { offset: 0 };
  if (floor > size) throw new Error('The Codex archive is shorter than its recovery activation position');
  let first;
  for await (const line of readArchiveLines(source.archive, { start: 0, end: size })) {
    first = line;
    break;
  }
  const header = first?.terminated && JSON.parse(first.text);
  if (header?.type !== 'session_meta' || header.payload?.id !== source.sessionId) {
    throw new Error('Codex recovery archive identity mismatch');
  }
  const file = await open(source.archive, 'r');
  try {
    const buffer = Buffer.alloc(16 * 1024);
    for (let finish = floor; finish > first.byteEnd;) {
      const start = Math.max(first.byteEnd, finish - buffer.length);
      const { bytesRead } = await file.read(buffer, 0, finish - start, start);
      if (bytesRead !== finish - start) throw new Error('The Codex archive changed during recovery activation');
      const endedLine = buffer.subarray(0, bytesRead).lastIndexOf(10);
      if (endedLine >= 0) return { offset: start + endedLine + 1, ended: true };
      finish = start;
    }
    return { offset: first.byteEnd, ended: true };
  } finally { await file.close(); }
}

export async function readCodexRecoveryEvidence(source, previous, submissionId) {
  const before = await stat(source.archive, { bigint: true });
  const identity = [before.dev, before.ino].join(':');
  const size = Number(before.size);
  if (!Number.isSafeInteger(size)) throw new Error('Invalid Codex archive size');
  if (previous && (previous.identity !== identity || size < previous.offset)) return { status: 'archive-replaced' };

  let { offset, authorPosition, current, failure, ended } = previous ?? await startCodexCheckpoint(source, size);
  let receipt;
  for await (const { text, byteEnd, terminated } of readArchiveLines(source.archive, { start: offset, end: size })) {
    if (!terminated) break;
    if (offset === 0) {
      const header = JSON.parse(text);
      if (header.type !== 'session_meta' || header.payload?.id !== source.sessionId) {
        throw new Error('Codex recovery archive identity mismatch');
      }
      offset = byteEnd;
      continue;
    }
    offset = byteEnd;
    if (!/"type"\s*:\s*"event_msg"/.test(text)) continue;
    const row = JSON.parse(text);
    if (row.type !== 'event_msg' || !row.payload) continue;
    const p = row.payload;
    if (p.thread_id != null && p.thread_id !== source.sessionId) continue;
    const id = p.turn_id;
    if (typeof id !== 'string' || !id || (p.root_turn_id != null && p.root_turn_id !== id)) continue;
    if (p.type === 'task_started') {
      const trigger = p.turn_attribution?.turn_trigger;
      const fromAuthor = trigger === 'composer' &&
        (p.turn_attribution.turn_id == null || p.turn_attribution.turn_id === id);
      if (fromAuthor) {
        authorPosition = byteEnd;
        failure = undefined;
      }
      current = { id, trigger, ...(fromAuthor && { authorPosition }) };
      ended = false;
    }
    if (p.type === 'item_completed' && p.item?.type === 'UserMessage' && submissionId &&
        p.item.client_id === submissionId && current?.id === id && current.trigger === 'queue') {
      receipt = { submissionId, outcome: 'accepted', turnId: id };
    }
    if ((p.type === 'task_complete' || p.type === 'turn_aborted') && current?.id === id) {
      if (current.authorPosition != null && p.type === 'task_complete' && codexConnectionFailure(p.error)) {
        failure = { turnId: id, authorPosition: current.authorPosition, reason: 'codex-connection' };
      }
      current = undefined;
      ended = true;
    }
  }
  const after = await stat(source.archive, { bigint: true });
  if (before.dev !== after.dev || before.ino !== after.ino || after.size < before.size ||
      (before.size === after.size && before.mtimeNs !== after.mtimeNs)) return { status: 'archive-changed' };
  const complete = offset === size && before.size === after.size;
  return {
    status: complete && ended && !current ? 'idle' : 'busy', authorPosition, failure, receipt,
    checkpoint: { identity, offset, authorPosition, current, failure, ended },
  };
}
