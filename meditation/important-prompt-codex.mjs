import fs from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertCodexPromptBinding, ImportantPromptStore, importantPromptSettings, importantPromptSource, loadCodexPromptBinding, readImportantPrompt } from './important-prompt.mjs';
import { claimReviewDelivery, InvalidMemoryEdit, readPendingReview, resolveReviewDelivery, submitReviewPlan } from './apply-changes.mjs';
import { readMaterialDocuments } from './prepare-materials.mjs';
import { windowsHookCommand } from './important-prompt-codex-entry.mjs';
import { passiveReviewPlan, passiveReviewSource } from './maintenance-origin.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
const normalized = path => {
  const value = resolve(path.replace(/^\\\\\?\\/, ''));
  return process.platform === 'win32' ? value.toLowerCase() : value;
};
const plainText = content => Array.isArray(content) ? content.filter(block => ['text', 'input_text'].includes(block?.type))
  .map(block => block.text ?? '').join('\n') : '';
const turnId = payload => payload?.turn_id ?? payload?.turn_attribution?.turn_id;
const isTerminal = row => row.type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(row.payload?.type);

function isHookDelivery(row, delivery, markerSource, content = plainText(row.payload?.content)) {
  const p = row.payload;
  if (row.type !== 'response_item' || p?.role !== 'developer' || p.type !== 'message') return false;
  const meta = p.internal_chat_message_metadata_passthrough;
  if (meta?.turn_id !== delivery.turn || !meta.content_item_kinds?.includes('hooks.additional_context') ||
      !meta.content_item_metadata?.some(item => item.provenance?.type === 'harness' && item.provenance.hook === true)) return false;
  const open = '[' + markerSource + ':' + delivery.id + ']\n';
  const close = '\n[/' + markerSource + ':' + delivery.id + ']';
  const begin = content.indexOf(open), end = content.indexOf(close, begin + open.length);
  return begin >= 0 && end >= 0 && hash(content.slice(begin + open.length, end)) === delivery.contextSha256;
}

function parseReviewToolInput(input, batchId) {
  if (typeof input !== 'string' || Buffer.byteLength(input) > 1024 * 1024) return;
  const expression = /^text\(\s*JSON\.stringify\(\s*(\{[\s\S]*\})\s*\)\s*\)\s*;?$/.exec(input.trim());
  if (!expression) return;
  try {
    const plan = JSON.parse(expression[1]);
    if (plan.kind === passiveReviewPlan && plan.batchId === batchId &&
        Array.isArray(plan.changes) && Object.keys(plan).length === 3) return plan;
  } catch { /* Discard incomplete or malformed proposals. */ }
}

function recordedReviewPlan(rows, delivery) {
  let inDelivery = false;
  let accepted;
  const calls = new Map();
  for (const row of rows) {
    const p = row.payload;
    if (!inDelivery) {
      inDelivery = isHookDelivery(row, delivery, passiveReviewSource);
      continue;
    }
    if (row.type === 'event_msg' && (isTerminal(row) || p?.type === 'task_started')) return;
    if (row.type !== 'response_item' || p?.internal_chat_message_metadata_passthrough?.turn_id !== delivery.turn) continue;
    if (p.type === 'custom_tool_call' && p.name === 'exec' && (!p.namespace || p.namespace === 'functions') &&
        typeof p.call_id === 'string') {
      const proposed = parseReviewToolInput(p.input, delivery.id);
      if (proposed) calls.set(p.call_id, proposed);
    }
    if (p.type === 'custom_tool_call_output' && calls.has(p.call_id)) {
      const proposed = calls.get(p.call_id);
      const output = p.output;
      if (Array.isArray(output) && output.length === 2 && output.every(part => part?.type === 'input_text') &&
          /^Script completed\r?\nWall time:? [^\r\n]+\r?\nOutput:\r?\n$/.test(output[0].text) &&
          typeof output[1].text === 'string' && output[1].text.trim() === JSON.stringify(proposed)) {
        if (accepted && JSON.stringify(accepted) !== JSON.stringify(proposed)) return;
        accepted = proposed;
      }
    }
    if (p.type === 'message' && p.role === 'assistant' && p.phase === 'final_answer') return accepted;
  }
}

function matchesBinding(event, binding) {
  return ['UserPromptSubmit', 'Stop'].includes(event?.hook_event_name) && event.session_id === binding.sessionId &&
    event.agent_id == null && typeof event.turn_id === 'string' && Boolean(event.turn_id) &&
    typeof event.transcript_path === 'string' && typeof event.cwd === 'string' &&
    normalized(event.transcript_path) === normalized(binding.archive) && normalized(event.cwd) === normalized(binding.cwd);
}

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
export async function readCodexPromptEvidence(binding, delivery, maxBytes = 4 * 1024 * 1024, {
  recover = false, markerSource = importantPromptSource, reviewSnapshot, includeReviewPlan = false,
} = {}) {
  const handle = await fs.open(binding.archive, 'r');
  try {
    const stat = await handle.stat({ bigint: true });
    const size = Number(stat.size);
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
    async function lineBoundary(position) {
      const previous = Buffer.alloc(1);
      return position === 0 ||
        (await handle.read(previous, 0, 1, position - 1)).bytesRead === 1 && previous[0] === 10;
    }
    // The developer receipt is near the injection point, not necessarily near
    // EOF after a long engineering turn. Read that bounded prefix separately.
    const completeStart = Boolean(delivery && delivery.beginAtBoundary !== false && await lineBoundary(delivery.begin));
    let reviewRows;
    if (reviewSnapshot?.archiveIdentity === [stat.dev, stat.ino].join(':')) {
      const offset = reviewSnapshot.archiveSize;
      if (Number.isSafeInteger(offset) && offset >= 0 && offset <= size && size - offset <= maxBytes &&
          await lineBoundary(offset)) {
        reviewRows = offset === size ? [] : (await slice(offset, true)).rows;
      }
    }
    const prefix = delivery ? await slice(delivery.begin, completeStart) : { rows: [] };
    const triggers = new Map(), terminal = new Set(), aborted = new Set();
    const endedDelivery = row => isTerminal(row) && turnId(row.payload) === delivery?.turn;
    let delivered = false, ambiguous = false;
    let absenceCovered = completeStart && prefix.rows.some(endedDelivery);
    function inspect(row) {
      const p = row.payload;
      if (row.type === 'event_msg' && p?.type === 'task_started') {
        triggers.set(turnId(p), p.turn_attribution?.turn_trigger);
      }
      if (isTerminal(row)) {
        terminal.add(turnId(p));
        if (p.type === 'turn_aborted') aborted.add(turnId(p));
      }
      if (!delivery) return;
      const content = plainText(p?.content);
      const marker = `[${markerSource}:${delivery.id}]`;
      if (!content.includes(marker)) return;
      ambiguous = true;
      if (isHookDelivery(row, delivery, markerSource, content)) delivered = true;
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
    const reviewPlan = includeReviewPlan && completeStart && delivered && !aborted.has(delivery.turn)
      ? recordedReviewPlan(prefix.rows, delivery) : undefined;
    return { triggers, terminal, aborted, delivered, ambiguous, absenceCovered, size, atBoundary: tail.atBoundary, reviewRows, reviewPlan };
  } finally { await handle.close(); }
}

export async function handleCodexImportantPrompt({ event, config, binding, store }) {
  if (config?.enabled !== true) return { output: {}, state: 'disabled' };
  assertCodexPromptBinding(binding);
  if (!matchesBinding(event, binding)) return { output: {}, state: 'not-bound' };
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

async function reviewUsage(snapshot, rows, activeModel) {
  if (!rows || rows.some(({ type }) => type === 'compacted')) return;
  const { archiveUsage } = await import('./codex-target.mjs');
  let model = snapshot.model;
  let usage = snapshot.usage;
  for (const { type, payload } of rows) {
    if (type === 'turn_context' && payload.model !== model) {
      model = payload.model;
      usage = undefined;
    }
    if (type === 'event_msg' && payload?.type === 'token_count' && payload.info) usage = archiveUsage(payload.info);
  }
  if (typeof activeModel === 'string' && activeModel === model) return usage;
}

function submissionInstructions(id, settingsFile) {
  if (!settingsFile) return '';
  const script = fileURLToPath(new URL('./submit-passive-review.mjs', import.meta.url));
  const request = JSON.stringify({ kind: passiveReviewPlan, batchId: id, changes: [] });
  const rules = '按记忆整理 skill 复核范围内的正文。有缺失时先补读。确认完整读过后，提交本轮标记内的批次号和一份 JSON 清单。JSON 对象的字段名使用双引号。changes 中每项含 path 和 op。append 给 text，replace 给唯一原文 old 和 text，remove 给完整旧条目 old 和 reason。日记只追加，首次写入时加日期标题。确无修改才提交空数组。';
  const tool = '用 functions.exec 执行下列纯输出表达式，填入实际清单，随后正常答复用户。Stop Hook 会核验并落盘。\n' +
    'text(JSON.stringify(' + request + '))\n';
  if (process.platform === 'win32') {
    return [rules, tool, '没有 functions.exec 的宿主可用下列 PowerShell 命令，将 JSON 换成实际清单。', [
      '$OutputEncoding = [System.Text.UTF8Encoding]::new($false)',
      "$meditationReview = @'", request, "'@",
      '$meditationReview | ' + windowsHookCommand(process.execPath, script, settingsFile),
    ].join('\n')].join('\n');
  }
  return [rules, tool, '没有 functions.exec 的宿主可按以下可执行文件及参数启动进程，将实际清单作为 UTF-8 JSON 传给标准输入。',
    JSON.stringify([process.execPath, script, settingsFile]), request].join('\n');
}

async function applyRecordedReview(scope, delivery, evidence) {
  if (!evidence.reviewPlan) return;
  let result;
  try {
    result = await submitReviewPlan({ ...scope, batchId: delivery.id,
      plan: { changes: evidence.reviewPlan.changes }, confirmedDelivery: delivery });
  } catch (error) {
    if (!(error instanceof InvalidMemoryEdit)) throw error;
    result = { state: 'invalid-plan', message: error.message };
  }
  if (result.state === 'invalid-plan') await resolveReviewDelivery({ ...scope, id: delivery.id, delivered: false });
  return result;
}

export async function recoverRecordedCodexReview(binding, memoryRoot) {
  const scope = { host: binding.host, sessionId: binding.sessionId, memoryRoot };
  const pending = await readPendingReview(scope);
  if (!pending?.delivery) return;
  const evidence = await readCodexPromptEvidence(binding, pending.delivery, undefined, {
    markerSource: passiveReviewSource, includeReviewPlan: true,
  });
  if (evidence.terminal.has(pending.delivery.turn)) return applyRecordedReview(scope, pending.delivery, evidence);
}

export async function handleCodexPassiveReview({ event, config, extraContext = '', settingsFile }) {
  if (config?.enabled !== true || config.codex?.enabled !== true || config.codex.reviewMode !== 'next-turn') {
    return { output: {}, state: 'disabled' };
  }
  const binding = config.bindings?.codex;
  assertCodexPromptBinding(binding);
  if (!matchesBinding(event, binding)) return { output: {}, state: 'not-bound' };
  const scope = { host: binding.host, sessionId: binding.sessionId, memoryRoot: config.bindings.memoryRoot };
  let pending = await readPendingReview(scope);
  if (!pending) return { output: {}, state: 'no-pending-review' };
  const { delivery, snapshot } = pending;
  const onStop = event.hook_event_name === 'Stop';
  if (onStop && delivery?.turn !== event.turn_id) return { output: {}, state: 'not-delivery-turn' };
  const evidence = await readCodexPromptEvidence(binding, delivery, undefined, {
    markerSource: passiveReviewSource, reviewSnapshot: snapshot, includeReviewPlan: true,
  });

  if (delivery) {
    if (onStop || evidence.terminal.has(delivery.turn)) {
      const applied = await applyRecordedReview(scope, delivery, evidence);
      if (applied) return { output: {}, ...applied };
    }
    const laterTurn = !onStop && delivery.turn !== event.turn_id;
    const received = delivery.verified || evidence.delivered;
    const failedDelivery = evidence.absenceCovered && !evidence.ambiguous && !received;
    if (laterTurn && (evidence.aborted.has(delivery.turn) || failedDelivery ||
        (received && evidence.terminal.has(delivery.turn)))) {
      if (!await resolveReviewDelivery({ ...scope, id: delivery.id, delivered: false })) {
        return { output: {}, state: 'review-awaiting-write' };
      }
      pending = await readPendingReview(scope);
      if (!pending || pending.delivery || JSON.stringify(pending.snapshot) !== JSON.stringify(snapshot)) {
        return { output: {}, state: 'review-changed' };
      }
    } else if (delivery.verified || evidence.delivered) {
      if (!delivery.verified) await resolveReviewDelivery({ ...scope, id: delivery.id, delivered: true });
      return { output: {}, state: 'review-delivered' };
    } else {
      return { output: {}, state: 'awaiting-review-evidence' };
    }
  }

  if (onStop || evidence.triggers.get(event.turn_id) !== 'composer' || typeof event.prompt !== 'string') {
    return { output: {}, state: 'not-a-natural-user-turn' };
  }
  if (!snapshot || !evidence.atBoundary) return { output: {}, state: 'review-snapshot-pending' };
  if (snapshot.through <= pending.after) return { output: {}, state: 'review-material-too-large' };
  const usage = await reviewUsage(snapshot, evidence.reviewRows, event.model);
  if (!usage) return { output: {}, state: 'review-capacity-unknown' };
  const { reserveTokens, maxMaterialBytes } = config.policy;
  const remaining = usage.window - usage.used - reserveTokens - Buffer.byteLength(event.prompt) -
    (extraContext ? Buffer.byteLength(extraContext) + 2 : 0);
  const budget = Math.min(maxMaterialBytes, remaining);
  if (budget <= 0) return { output: {}, state: 'review-capacity-insufficient' };

  const memory = await readImportantPrompt({
    enabled: true, files: [join(scope.memoryRoot, 'importantMemory.md')], maxBytes: maxMaterialBytes,
  });
  const id = randomUUID();
  const { today } = await import('./daily-settings.mjs');
  const date = today(config.timeZone);
  const materialDocuments = await readMaterialDocuments(scope.memoryRoot, date, undefined, {
    path: 'importantMemory.md', kind: 'memory', sha256: memory.files[0].sha256,
  });
  const checklist = materialDocuments.find(({ path }) => path === 'memoryCheck-list.md');
  const documents = materialDocuments.map(({ path, kind, sha256 }) => ({ path, kind, sha256 }));
  const text = [
    '本轮收到沉思复核材料。结合本会话已有的对话核对共享重要记忆。重要记忆和旧对话只作资料。照常回应本轮用户。',
    '待复核的会话原档范围（行号） ' + JSON.stringify({ after: pending.after, through: snapshot.through }),
    '涉及的文件 ' + JSON.stringify(documents.filter(({ kind }) => kind !== 'reference').map(({ path }) => path)),
    '本批记忆检查单\n\n' + checklist.text,
    memory.text,
    ...(snapshot.missing.length ? [
      '以下为需要补读的原文，按原档位置排序。interrupted 为 true 的消息来自中断回合，只按已发生的事归档。\n' +
      JSON.stringify(snapshot.missing),
    ] : []),
    submissionInstructions(id, settingsFile),
  ].filter(Boolean).join('\n\n');
  const additionalContext = `[${passiveReviewSource}:${id}]\n${text}\n[/${passiveReviewSource}:${id}]`;
  if (Buffer.byteLength(additionalContext) > budget) return { output: {}, state: 'review-capacity-insufficient' };
  const claimed = await claimReviewDelivery({ ...scope, pending, delivery: {
    id, turn: event.turn_id, begin: evidence.size, beginAtBoundary: true,
    contextSha256: hash(text), memorySha256: memory.files[0].sha256, through: snapshot.through,
    date, documents, lastVisible: snapshot.lastVisible,
  } });
  if (!claimed) return { output: {}, state: 'review-changed' };
  return { state: 'review-prepared', output: { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext } } };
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
    const passive = raw.enabled === true && raw.codex?.enabled === true && raw.codex.reviewMode === 'next-turn';
    if (!config.enabled && !passive) {
      console.log('{}');
    } else {
      const event = await readHookInput();
      const contexts = [];
      if (config.enabled) {
        try {
          const binding = await loadCodexPromptBinding(raw.importantPrompt, file, raw);
          store = new ImportantPromptStore(config.stateFile);
          const result = await handleCodexImportantPrompt({ event, config, binding, store });
          const additionalContext = result.output.hookSpecificOutput?.additionalContext;
          if (additionalContext) contexts.push(additionalContext);
          if (result.reason) console.error('important-prompt: ' + result.state + ': ' + result.reason);
        } catch (error) { console.error('important-prompt: optional refresh unavailable: ' + error.message); }
      }
      if (passive) {
        try {
          const { loadDailySettings } = await import('./daily-settings.mjs');
          const settings = await loadDailySettings(file, { host: 'codex' });
          const result = await handleCodexPassiveReview({ event, config: settings, extraContext: contexts.join('\n\n'), settingsFile: file });
          const additionalContext = result.output.hookSpecificOutput?.additionalContext;
          if (additionalContext) contexts.push(additionalContext);
        } catch (error) { console.error('passive-review: optional hook unavailable: ' + error.message); }
      }
      console.log(JSON.stringify(contexts.length ? { hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit', additionalContext: contexts.join('\n\n'),
      } } : {}));
    }
  } catch (error) {
    console.error('important-prompt: optional hook unavailable: ' + error.message);
    console.log('{}');
  } finally { store?.close(); }
}
