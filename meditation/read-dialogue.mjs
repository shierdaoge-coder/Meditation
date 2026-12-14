import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { zstdDecompressSync } from 'node:zlib';
import { maintenanceSource } from './maintenance-origin.mjs';
import { sha256 } from './memory-files.mjs';

const textBlockTypes = new Set(['text', 'Text', 'input_text', 'output_text']);

function visibleText(content, metadata) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const kinds = metadata?.content_item_kinds;
  const items = metadata?.content_item_metadata;
  const aligned = Array.isArray(kinds) && Array.isArray(items) &&
    kinds.length === content.length && items.length === content.length;
  return content
    .filter((part, index) => {
      if (!textBlockTypes.has(part?.type) || typeof part.text !== 'string') return false;
      const provenance = aligned ? items[index]?.provenance : undefined;
      return !(provenance?.type === 'harness' && provenance.hook === true && kinds[index] === 'hooks.additional_context');
    })
    .map((part) => part.text)
    .join('\n');
}

function dshEvent(row) {
  const event = row.event ?? row;
  const { type, data = {} } = event;
  const entry = { at: row.seq ?? event.seq, time: row.time ?? event.time, turn: data.turn };
  if (type === 'turn/start') entry.boundary = 'start';
  if (type === 'turn/end') entry.boundary = 'end';
  entry.maintenance = type === 'user/message' && data.source?.kind === maintenanceSource;
  if (type === 'user/message' && data.source?.kind === 'user') {
    entry.message = { role: 'user', text: visibleText(data.content) };
  }
  if (type === 'assistant/message' && data.message?.role === 'assistant') {
    const source = data.message.source?.kind;
    if (source === 'model' || source == null) {
      entry.message = { role: 'assistant', text: visibleText(data.message.content) };
    }
  }
  return entry;
}

function codexEvent(row, line, sessionId) {
  const entry = { at: line, time: row.timestamp };
  if (row.type !== 'event_msg') return entry;
  const { type, turn_id: turn, thread_id: threadId, item, message } = row.payload ?? {};
  if (threadId != null && threadId !== sessionId) return entry;
  entry.turn = turn;
  if (type === 'task_started') entry.boundary = 'start';
  if (type === 'task_complete' || type === 'turn_aborted') entry.boundary = 'end';
  if (type === 'item_completed' && item?.type === 'UserMessage') {
    entry.message = { role: 'user', text: visibleText(item.content, item.internal_chat_message_metadata_passthrough) };
  }
  if (type === 'item_completed' && item?.type === 'AgentMessage') {
    if (item.phase == null || item.phase === 'commentary' || item.phase === 'final_answer') {
      entry.message = { role: 'assistant', text: visibleText(item.content, item.internal_chat_message_metadata_passthrough) };
    }
  }
  if (type === 'user_message' || type === 'agent_message') {
    entry.message = { role: type === 'user_message' ? 'user' : 'assistant',
      text: visibleText(message, row.payload.internal_chat_message_metadata_passthrough) };
    entry.legacy = true;
  }
  return entry;
}

function messageKey(message) {
  return `${message.role}\0${message.text}`;
}

function maintenanceDigests(host, turns) {
  const digests = new Map();
  if (turns === undefined) return digests;
  if (host !== 'codex' || !Array.isArray(turns)) throw new Error('Expected Codex maintenance turns');
  for (const marker of turns) {
    const { turnId, promptSha256 } = marker ?? {};
    if (typeof turnId !== 'string' || !turnId.trim() || digests.has(turnId) ||
        typeof promptSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(promptSha256)) {
      throw new Error('Invalid Codex maintenance turn marker');
    }
    digests.set(turnId, promptSha256);
  }
  return digests;
}

function collectTurnMessages(turn, after, interrupted = false) {
  if (turn.promptSha256 && !turn.maintenance && turn.messages.length) {
    throw new Error(`Codex maintenance prompt does not match archived turn ${turn.id}`);
  }
  const visible = turn.maintenance || interrupted ? turn.messages.filter(({ role }) => role === 'user') : turn.messages;
  const canonical = new Set(visible.filter(({ legacy }) => !legacy).map(messageKey));
  return visible
    .filter((message) => message.at > after && (!message.legacy || !canonical.has(messageKey(message))))
    .map(({ legacy, ...message }) => interrupted ? { ...message, interrupted: true } : message);
}

function checkHeader(header, host, sessionId) {
  const isDsh = host === 'dsh';
  const expectedType = isDsh ? 'session' : 'session_meta';
  if (header?.type !== expectedType || (isDsh && header.version !== 4)) {
    throw new Error(`Unrecognized ${host} archive header`);
  }
  if ((isDsh ? header.id : header.payload?.id) !== sessionId) {
    throw new Error(`Archive does not match ${host} session ${sessionId}`);
  }
}

// DSH appends independent Zstandard frames. Some Node builds decode only the first one.
function decodeZstdArchive(bytes) {
  const parts = [];
  let offset = 0;
  while (offset < bytes.length) {
    const start = offset;
    const advance = (length) => {
      if (length > bytes.length - offset) throw new Error(`Incomplete Zstandard frame at byte ${start}`);
      offset += length;
    };

    advance(4);
    const magic = bytes.readUInt32LE(start);
    if (magic >= 0x184d2a50 && magic <= 0x184d2a5f) {
      advance(4);
      advance(bytes.readUInt32LE(offset - 4));
      continue;
    }
    if (magic !== 0xfd2fb528) throw new Error(`Invalid Zstandard frame at byte ${start}`);

    advance(1);
    const descriptor = bytes[offset - 1];
    const singleSegment = (descriptor & 32) !== 0;
    const sizeFlag = descriptor >>> 6;
    const dictionarySizes = [0, 1, 2, 4];
    const contentSizeBytes = sizeFlag === 0 ? Number(singleSegment) : 1 << sizeFlag;
    advance(Number(!singleSegment) + dictionarySizes[descriptor & 3] + contentSizeBytes);

    let blockHeader;
    do {
      advance(3);
      blockHeader = bytes.readUIntLE(offset - 3, 3);
      const type = (blockHeader >>> 1) & 3;
      if (type === 3) throw new Error(`Invalid Zstandard block at byte ${offset - 3}`);
      advance(type === 1 ? 1 : blockHeader >>> 3);
    } while ((blockHeader & 1) === 0);
    if (descriptor & 4) advance(4);
    parts.push(zstdDecompressSync(bytes.subarray(start, offset)));
  }
  return Buffer.concat(parts);
}

export async function readArchiveText(archive, { start = 0, end } = {}) {
  let bytes;
  if (end === undefined) bytes = await readFile(archive);
  else {
    const parts = [];
    if (end > start) {
      for await (const part of createReadStream(archive, { start, end: end - 1 })) parts.push(part);
    }
    bytes = Buffer.concat(parts);
    if (bytes.length !== end - start) throw new Error('Archive size changed during the protected read');
  }
  const raw = /\.(?:zst|zstd)$/i.test(archive) ? decodeZstdArchive(bytes) : bytes;
  return raw.toString('utf8').replace(/^\uFEFF/, '');
}

export async function* readArchiveLines(archive, range) {
  if (/\.(?:zst|zstd)$/i.test(archive)) {
    if (range) throw new Error('Byte ranges require a plain JSONL archive');
    const lines = (await readArchiveText(archive)).split('\n');
    for (const [index, text] of lines.entries()) {
      yield { text, line: index + 1, terminated: index + 1 < lines.length };
    }
    return;
  }

  const startAt = range?.start ?? 0;
  if (range?.end === startAt) return;
  const input = createReadStream(archive, {
    encoding: 'utf8', start: startAt, ...(range && { end: range.end - 1 }),
  });
  let byteEnd = startAt;
  let line = 0;
  let prefix = '';
  for await (const chunk of input) {
    let start = 0;
    let end = chunk.indexOf('\n');
    while (end !== -1) {
      const text = prefix + chunk.slice(start, end);
      line++;
      if (range) byteEnd += Buffer.byteLength(text) + 1;
      yield { text: line === 1 && startAt === 0 ? text.replace(/^\uFEFF/, '') : text, line,
        terminated: true, ...(range && { byteEnd }) };
      prefix = '';
      start = end + 1;
      end = chunk.indexOf('\n', start);
    }
    prefix += chunk.slice(start);
  }
  if (prefix) yield { text: line === 0 && startAt === 0 ? prefix.replace(/^\uFEFF/, '') : prefix, line: line + 1, terminated: false };
}

export async function readDialogue({ host, sessionId, archive, after, maintenanceTurns, checkpoint }) {
  const digests = maintenanceDigests(host, maintenanceTurns);
  if (checkpoint !== undefined && (host !== 'codex' || !Number.isSafeInteger(checkpoint?.line) ||
    checkpoint.line < 2 || checkpoint.line > after || typeof checkpoint.turn !== 'string' || !checkpoint.turn)) {
    throw new Error('Invalid Codex archive checkpoint');
  }
  const turns = [];
  let headerSeen = false;
  let currentTurn;
  let interruptedMessages = [];
  let incompleteTail = false;
  let previousAt = -1;
  let completeThrough = -1;

  let checkpointSeen = checkpoint === undefined;
  for await (const { text, line, terminated } of readArchiveLines(archive)) {
    if (headerSeen && !checkpointSeen && line < checkpoint.line) continue;
    if (!text.trim() && (checkpointSeen || line !== checkpoint.line)) continue;
    let row;
    try {
      row = JSON.parse(text);
    } catch (cause) {
      if (!terminated && headerSeen && checkpointSeen) {
        incompleteTail = true;
        break;
      }
      throw new Error(`Invalid ${host} archive record at line ${line}`, { cause });
    }
    if (!headerSeen) {
      checkHeader(row, host, sessionId);
      headerSeen = true;
      if (host === 'codex') previousAt = completeThrough = line;
      continue;
    }
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error(`Invalid ${host} archive record at line ${line}`);
    }

    const entry = host === 'dsh' ? dshEvent(row) : codexEvent(row, line, sessionId);
    if (!checkpointSeen) {
      if (line !== checkpoint.line || entry.boundary !== 'end' || entry.turn !== checkpoint.turn) {
        throw new Error(`Codex archive checkpoint does not match line ${checkpoint.line}`);
      }
      checkpointSeen = true;
      previousAt = completeThrough = line;
      continue;
    }
    if (!Number.isSafeInteger(entry.at) || entry.at <= previousAt) {
      throw new Error(`Invalid ${host} archive position at line ${line}`);
    }
    previousAt = entry.at;

    if (entry.boundary === 'start') {
      const validTurn = host === 'codex' ? typeof entry.turn === 'string' && entry.turn.trim() !== '' : entry.turn != null;
      if (!validTurn || (currentTurn && (host !== 'codex' || currentTurn.id === entry.turn))) {
        throw new Error(`Invalid turn start at ${host} position ${entry.at}`);
      }
      if (currentTurn) {
        // Hold interrupted text until a real ending can anchor the cursor.
        interruptedMessages.push(...collectTurnMessages(currentTurn, after, true));
      }
      currentTurn = { id: entry.turn, messages: [], promptSha256: digests.get(entry.turn) };
    }
    if (entry.maintenance && currentTurn) currentTurn.maintenance = true;
    if (entry.message?.text.trim()) {
      if (!currentTurn || (entry.turn != null && entry.turn !== currentTurn.id)) {
        throw new Error(`Visible message outside its turn at ${host} position ${entry.at}`);
      }
      if (currentTurn.promptSha256 && entry.message.role === 'user' && sha256(entry.message.text) === currentTurn.promptSha256) {
        currentTurn.maintenance = true;
      } else {
        currentTurn.messages.push({
          at: entry.at, time: entry.time, turn: currentTurn.id, ...entry.message, legacy: entry.legacy,
        });
      }
    }
    if (entry.boundary === 'end') {
      if (!currentTurn || entry.turn !== currentTurn.id) {
        throw new Error(`Invalid turn end at ${host} position ${entry.at}`);
      }
      const messages = interruptedMessages.concat(collectTurnMessages(currentTurn, after));
      if (messages.length) turns.push({ through: entry.at, messages });
      interruptedMessages = [];
      currentTurn = undefined;
    }
    if (!currentTurn) completeThrough = entry.at;
  }

  if (!headerSeen) throw new Error(`Empty ${host} archive`);
  if (!checkpointSeen) throw new Error(`Codex archive checkpoint is missing at line ${checkpoint.line}`);
  if (after > completeThrough) throw new Error(`Cursor ${after} exceeds the last complete ${host} position ${completeThrough}`);
  return { turns, completeThrough, incompleteTail: incompleteTail || currentTurn !== undefined };
}
