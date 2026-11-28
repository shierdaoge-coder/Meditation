import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { assertCodexPromptBinding, ImportantPromptStore, importantPromptSettings, loadCodexPromptBinding, readImportantPrompt } from './important-prompt.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const normalized = path => {
  const value = resolve(path.replace(/^\\\\\?\\/, ''));
  return process.platform === 'win32' ? value.toLowerCase() : value;
};
const plainText = content => Array.isArray(content) ? content.filter(block => ['text', 'input_text'].includes(block?.type))
  .map(block => block.text ?? '').join('\n') : '';
const turnId = payload => payload?.turn_id ?? payload?.turn_attribution?.turn_id;
const isTerminal = row => row.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(row.payload?.type);

async function* completeCodexRows(handle, start, end) {
  const buffer = Buffer.alloc(64 * 1024);
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let partial = '';
  for (let position = start; position < end;) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - position), position);
    if (!bytesRead) throw new Error('Codex archive changed while reading');
    position += bytesRead;
    const lines = decoder.decode(buffer.subarray(0, bytesRead), { stream: true }).split('\n');
    lines[0] = partial + lines[0];
    partial = lines.pop();
    for (const line of lines) {
      if (line.trim()) yield JSON.parse(line);
    }
  }
}

// Bounded, read-only evidence. A missing/truncated proof is never interpreted
// as successful delivery, nor as permission to consume a pending refresh.
export async function readCodexPromptEvidence(binding, delivery, maxBytes = 4 * 1024 * 1024, { recover = false } = {}) {
  const handle = await fs.open(binding.archive, 'r');
  try {
    const { size } = await handle.stat();
    const head = Buffer.alloc(Math.min(size, 65536));
    await handle.read(head, 0, head.length, 0);
    const newline = head.indexOf(10);
    if (newline < 0) throw new Error('Codex archive header is incomplete');
    const header = JSON.parse(head.subarray(0, newline).toString('utf8'));
    if (header.type !== 'session_meta' || header.payload?.id !== binding.sessionId) throw new Error('Codex archive binding mismatch');
    if (delivery && (!Number.isSafeInteger(delivery.begin) || delivery.begin < 0 || size < delivery.begin)) {
      throw new Error('Codex injection offset is outside the bounded read window');
    }
    async function slice(start, atBoundary) {
      const end = Math.min(size, start + maxBytes);
      const bytes = Buffer.alloc(end - start);
      let offset = 0;
      while (offset < bytes.length) {
        const result = await handle.read(bytes, offset, bytes.length - offset, start + offset);
        if (!result.bytesRead) throw new Error('Codex archive changed while reading');
        offset += result.bytesRead;
      }
      const first = start && !atBoundary ? bytes.indexOf(10) + 1 : 0;
      const last = bytes.lastIndexOf(10);
      if ((start && !atBoundary && first === 0) || last < first) return { rows: [], atBoundary: bytes.at(-1) === 10 };
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(first, last + 1));
      return { rows: text.split('\n').filter(line => line.trim()).map(line => JSON.parse(line)), atBoundary: bytes.at(-1) === 10 };
    }
    const tail = await slice(Math.max(0, size - maxBytes), size <= maxBytes);
    // The developer receipt is near the injection point, not necessarily near
    // EOF after a long engineering turn. Read that bounded prefix separately.
    let completeStart = false;
    if (delivery && delivery.beginAtBoundary !== false) {
      const previous = Buffer.alloc(1);
      completeStart = delivery.begin === 0 ||
        (await handle.read(previous, 0, 1, delivery.begin - 1)).bytesRead === 1 && previous[0] === 10;
    }
    const prefix = delivery ? await slice(delivery.begin, completeStart) : { rows: [] };
    const triggers = new Map(), terminal = new Set();
    const endedDelivery = row => isTerminal(row) && turnId(row.payload) === delivery?.turn;
    let delivered = false, ambiguous = false;
    let absenceCovered = completeStart && prefix.rows.some(endedDelivery);
    function inspect(row) {
      const p = row.payload;
      if (row.type === 'event_msg' && p?.type === 'task_started') {
        triggers.set(turnId(p), p.turn_attribution?.turn_trigger);
      }
      if (isTerminal(row)) terminal.add(turnId(p));
      if (!delivery) return;
      const content = plainText(p?.content);
      const marker = `[meditation-important-prompt:${delivery.id}]`;
      if (!content.includes(marker)) return;
      ambiguous = true;
      if (row.type !== 'response_item' || p.role !== 'developer' || p.type !== 'message') return;
      const meta = p.internal_chat_message_metadata_passthrough;
      if (meta?.turn_id !== delivery.turn || !meta.content_item_kinds?.includes('hooks.additional_context') ||
          !meta.content_item_metadata?.some(item => item.provenance?.type === 'harness' && item.provenance.hook === true)) return;
      const open = marker + '\n';
      const close = `\n[/meditation-important-prompt:${delivery.id}]`;
      const begin = content.indexOf(open), end = content.indexOf(close, begin + open.length);
      if (begin >= 0 && end >= 0 && hash(content.slice(begin + open.length, end)) === delivery.contextSha256) delivered = true;
    }
    prefix.rows.forEach(inspect);
    tail.rows.forEach(inspect);
    // A terminal row in the tail alone says nothing about the unread gap.
    // On a later submission, read complete records through the old turn's end.
    if (recover && delivery && completeStart && !delivered && !absenceCovered && size - delivery.begin > maxBytes) {
      for await (const row of completeCodexRows(handle, delivery.begin, size)) {
        inspect(row);
        if (endedDelivery(row)) {
          absenceCovered = true;
          break;
        }
        if (delivered) break;
      }
    }
    return { triggers, terminal, delivered, ambiguous, absenceCovered, size, atBoundary: tail.atBoundary };
  } finally { await handle.close(); }
}

export async function handleCodexImportantPrompt({ event, config, binding, store }) {
  if (config?.enabled !== true) return { output: {}, state: 'disabled' };
  assertCodexPromptBinding(binding);
  if (!['UserPromptSubmit', 'Stop'].includes(event?.hook_event_name) || event.session_id !== binding.sessionId ||
      event.agent_id != null || typeof event.turn_id !== 'string' || !event.turn_id ||
      typeof event.transcript_path !== 'string' || typeof event.cwd !== 'string' ||
      normalized(event.transcript_path) !== normalized(binding.archive) || normalized(event.cwd) !== normalized(binding.cwd)) {
    return { output: {}, state: 'not-bound' };
  }
  try {
    let state = store.get(binding);
    if (!state.pending) return { output: {}, state: 'no-pending-refresh' };
    if (event.hook_event_name === 'Stop' && state.delivery?.turn !== event.turn_id) {
      return { output: {}, state: 'not-delivery-turn' };
    }
    const evidence = await readCodexPromptEvidence(binding, state.delivery, undefined, {
      recover: event.hook_event_name === 'UserPromptSubmit' && state.delivery?.turn !== event.turn_id,
    });
    if (state.delivery) {
      if (evidence.delivered) {
        store.acknowledge(binding, state.delivery.id);
      } else if (!evidence.ambiguous && evidence.absenceCovered && state.delivery.turn !== event.turn_id && evidence.terminal.has(state.delivery.turn)) {
        store.release(binding, state.delivery.id);
      } else {
        return { output: {}, state: 'awaiting-injection-evidence' };
      }
    }
    if (event.hook_event_name === 'Stop') return { output: {}, state: 'evidence-checked' };
    state = store.get(binding);
    if (!state.pending) return { output: {}, state: 'already-injected' };
    // Only a positively attributed composer turn counts as a natural user
    // message. A schedule, queue, worker or absent attribution fails closed.
    if (evidence.triggers.get(event.turn_id) !== 'composer') return { output: {}, state: 'not-a-natural-user-turn' };
    const snapshot = await readImportantPrompt(config);
    const id = randomUUID();
    const delivery = store.prepare(binding, { id, turn: event.turn_id, begin: evidence.size, beginAtBoundary: evidence.atBoundary,
      sha256: snapshot.sha256, contextSha256: hash(snapshot.text) });
    if (!delivery) return { output: {}, state: 'refresh-already-prepared' };
    const additionalContext = `[meditation-important-prompt:${id}]\n${snapshot.text}\n[/meditation-important-prompt:${id}]`;
    return { state: 'prepared', output: { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext } } };
  } catch (error) {
    // A normal user submission must remain usable when any optional read fails.
    return { output: {}, state: 'refresh-pending', reason: error.message };
  }
}

async function readHookInput() {
  return new Promise((resolveInput, reject) => {
    let input = '';
    const timer = setTimeout(() => finish(new Error('Codex hook input timed out')), 1500);
    const finish = (error, value) => {
      clearTimeout(timer);
      process.stdin.removeListener('data', data);
      process.stdin.removeListener('end', end);
      process.stdin.removeListener('error', finish);
      process.stdin.pause();
      error ? reject(error) : resolveInput(value);
    };
    const data = chunk => {
      input += chunk;
      if (Buffer.byteLength(input) > 1024 * 1024) return finish(new Error('Codex hook input is too large'));
      try { const value = JSON.parse(input); finish(undefined, value); } catch { /* Wait for one complete JSON object. */ }
    };
    const end = () => { try { finish(undefined, JSON.parse(input)); } catch (error) { finish(error); } };
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', data).once('end', end).once('error', finish);
  });
}

if (import.meta.main) {
  let store;
  try {
    if (!process.argv[2]) throw new Error('Expected the configured settings file');
    const file = resolve(process.argv[2]);
    const raw = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    const config = importantPromptSettings(raw.importantPrompt, { stateDirectory: dirname(file) });
    if (!config.enabled) {
      console.log('{}');
    } else {
      const binding = await loadCodexPromptBinding(raw.importantPrompt, file);
      const event = await readHookInput();
      store = new ImportantPromptStore(config.stateFile);
      const result = await handleCodexImportantPrompt({ event, config, binding, store });
      console.log(JSON.stringify(result.output));
      if (result.reason) console.error('important-prompt: ' + result.state + ': ' + result.reason);
    }
  } catch (error) {
    console.error('important-prompt: optional hook unavailable: ' + error.message);
    console.log('{}');
  } finally { store?.close(); }
}
