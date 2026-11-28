import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { ImportantPromptStore, importantPromptSettings, importantPromptSource, readImportantPrompt } from './important-prompt.mjs';
import { installImportantPromptDsh } from './important-prompt-dsh.mjs';
import { readDialogue } from './read-dialogue.mjs';

const binding = { host: 'dsh', sessionId: 'prompt-main' };
const fixtureCleanups = new WeakMap();
async function fixture(t, text = '原始提示词。') {
  const parent = await fs.realpath(tmpdir());
  const root = await fs.mkdtemp(join(parent, 'meditation-prompt-'));
  assert.equal(dirname(await fs.realpath(root)), parent);
  const cleanup = [];
  t.after(async () => {
    for (const dispose of cleanup.reverse()) dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  const file = join(root, 'prompt.md');
  await fs.writeFile(file, text);
  const config = importantPromptSettings({ enabled: true, files: [file] }, { stateDirectory: root });
  fixtureCleanups.set(config, cleanup);
  return { root, file, config };
}

function runtime(config, { flush = async () => true, loaded = true } = {}) {
  const session = { id: binding.sessionId, log: [] };
  const agentHandlers = new Map();
  const agent = { session, ctx: { on(name, handler) { agentHandlers.set(name, handler); return () => agentHandlers.delete(name); } } };
  const handlers = new Map();
  let currentAgent = loaded ? agent : undefined;
  const ctx = { agents: { get: id => id === session.id ? currentAgent : undefined }, sessions: { flush },
    on(name, handler) { handlers.set(name, handler); return () => handlers.delete(name); } };
  let sequence = 0;
  const reports = [];
  const adapter = installImportantPromptDsh({ ctx, config, binding,
    makeMessage: data => ({ id: 'private-' + ++sequence, role: 'user', ...data }), report: async value => reports.push(value) });
  fixtureCleanups.get(config)?.push(adapter.dispose);
  const user = { id: 'real-user', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '正常聊天' }] };
  function payload(patch = {}) {
    return { agent, turn: 1, step: 1, signal: new AbortController().signal, messages: [user], ...patch };
  }
  const decision = () => ({ kind: 'enter', messages: [user], startsRequestSeries: true });
  return { adapter, session, agent, ctx, handlers, agentHandlers, reports, payload, user, decision,
    setAgent: value => { currentAgent = value; } };
}

 test('important prompt is disabled by default without opening files or state', () => {
  assert.deepEqual(importantPromptSettings(undefined), { enabled: false });
  assert.deepEqual(importantPromptSettings({ files: ['not-an-absolute-path'] }), { enabled: false });
  const adapter = installImportantPromptDsh({ config: { enabled: false } });
  assert.deepEqual(adapter.state(), { pending: false });
  adapter.dispose();
});

test('validates explicit file paths, duplicate files and byte limits', async t => {
  const { root, file } = await fixture(t);
  assert.throws(() => importantPromptSettings({ enabled: true, files: ['relative.md'] }, { stateDirectory: root }), /absolute/);
  assert.throws(() => importantPromptSettings({ enabled: true, files: [file, file] }, { stateDirectory: root }), /Duplicate/);
  assert.throws(() => importantPromptSettings({ enabled: true, files: [file], maxBytes: 0 }, { stateDirectory: root }), /byte limit/);
});

test('reads latest full UTF-8 text from every configured file, never a saved copy', async t => {
  const { root, file, config } = await fixture(t);
  const trait = join(root, 'trait.md');
  await fs.writeFile(file, '刚刚更新的中文 🐉 €');
  await fs.writeFile(trait, '第二份完整文本');
  const result = await readImportantPrompt({ ...config, files: [file, trait] });
  assert.match(result.text, /刚刚更新的中文 🐉 €/);
  assert.match(result.text, /第二份完整文本/);
  assert.equal(result.files.length, 2);
  assert.equal(await fs.readFile(file, 'utf8'), '刚刚更新的中文 🐉 €');
  assert.match(result.sha256, /^[a-f0-9]{64}$/);
});

test('rejects missing, oversized and malformed UTF-8 files without truncating', async t => {
  const { root, file, config } = await fixture(t);
  await assert.rejects(readImportantPrompt({ ...config, files: [join(root, 'missing.md')] }), /ENOENT/);
  await assert.rejects(readImportantPrompt({ ...config, maxBytes: 1 }), /byte limit/);
  await fs.writeFile(file, Buffer.from([0xc3, 0x28]));
  await assert.rejects(readImportantPrompt(config), /encoded data|encoding/i);
});

test('pending refresh persists, coalesces, binds host/session and consumes only matching evidence', async t => {
  const { config } = await fixture(t);
  let store = new ImportantPromptStore(config.stateFile);
  assert.equal(store.register(binding, 'trigger-1').generation, 1);
  assert.equal(store.register(binding, 'trigger-2').generation, 1);
  assert.equal(store.get({ ...binding, sessionId: 'other' }).pending, false);
  assert.equal(store.get({ ...binding, host: 'codex' }).pending, false);
  store.close();
  store = new ImportantPromptStore(config.stateFile);
  assert.equal(store.get(binding).pending, true);
  store.prepare(binding, { id: 'injection-1', sha256: 'a'.repeat(64) });
  assert.equal(store.acknowledge(binding, 'foreign-id'), false);
  assert.equal(store.get(binding).pending, true);
  assert.equal(store.acknowledge(binding, 'injection-1'), true);
  assert.equal(store.get(binding).pending, false);
  assert.equal(store.register(binding, 'trigger-2').pending, false);
  assert.equal(store.register(binding, 'trigger-1').pending, false, 'An out-of-order old trigger cannot rearm a consumed refresh');
  assert.equal(store.register(binding, 'next-day').generation, 2);
  store.close();
});

test('old confirmation cannot consume a refresh registered during injection', () => {
  const store = new ImportantPromptStore(':memory:');
  try {
    store.register(binding, 'one');
    store.prepare(binding, { id: 'in-flight', sha256: 'b'.repeat(64) });
    assert.equal(store.register(binding, 'two').generation, 2);
    store.acknowledge(binding, 'in-flight');
    assert.equal(store.get(binding).pending, true);
    assert.equal(store.get(binding).consumed, 1);
  } finally { store.close(); }
});

test('DSH uses one natural request, reads at admission, and consumes only a flushed log record', async t => {
  const { file, config } = await fixture(t);
  const run = runtime(config);
  t.after(run.adapter.dispose);
  run.adapter.register('today');
  await fs.writeFile(file, '触发之后、用户发言之前的新版本');
  const input = run.payload();
  assert.equal(run.handlers.has('agent/pre-step'), false, 'Never mount scoped pre-step on the plugin context');
  const scopedHandler = run.agentHandlers.get('agent/pre-step');
  assert.equal(typeof scopedHandler, 'function');
  const result = await scopedHandler(input, run.decision);
  assert.equal(result.messages.length, 2);
  assert.equal(result.startsRequestSeries, true);
  const message = result.messages[1];
  assert.equal(message.source.kind, importantPromptSource);
  assert.match(message.content[0].text, /触发之后、用户发言之前的新版本/);
  assert.equal(run.adapter.state().pending, true, 'Returning a pre-step decision is not delivery confirmation');
  const duplicate = await run.adapter.preStep(input, run.decision);
  assert.equal(duplicate.messages[1].id, message.id);
  const alreadyPresent = await run.adapter.preStep(input, async () => result);
  assert.equal(alreadyPresent.messages.length, 2);
  const event = { type: 'user/message', data: message };
  run.session.log.push(event);
  await run.adapter.observe(run.session, event);
  assert.equal(run.adapter.state().pending, false);
  const later = await run.adapter.preStep(run.payload({ turn: 2 }), run.decision);
  assert.equal(later.messages.length, 1);
  assert.ok(run.reports.some(value => value.state === 'important-prompt-refreshed'));
});

test('DSH attaches lazily to a loaded or replaced target agent scope', async t => {
  const { config } = await fixture(t);
  const run = runtime(config, { loaded: false });
  t.after(run.adapter.dispose);
  run.adapter.register('today');
  assert.equal(run.agentHandlers.has('agent/pre-step'), false);
  run.setAgent(run.agent);
  assert.equal(run.adapter.attach(), true);
  assert.equal(run.agentHandlers.has('agent/pre-step'), true);
  const replacementHandlers = new Map();
  const replacement = { session: run.session, ctx: { on(name, handler) {
    replacementHandlers.set(name, handler); return () => replacementHandlers.delete(name);
  } } };
  run.setAgent(replacement);
  assert.equal(run.adapter.attach(replacement), true);
  assert.equal(run.agentHandlers.has('agent/pre-step'), false);
  const result = await replacementHandlers.get('agent/pre-step')(run.payload({ agent: replacement }), run.decision);
  assert.equal(result.messages.length, 2);
});

test('DSH skips foreign sessions, maintenance, later steps, rejection and cancellation', async t => {
  const { config } = await fixture(t);
  const run = runtime(config);
  t.after(run.adapter.dispose);
  run.adapter.register('today');
  const maintenance = { ...run.user, source: { kind: 'meditation-memory' } };
  const aborted = new AbortController(); aborted.abort();
  for (const patch of [
    { step: 2 }, { agent: { session: { id: 'different' } } },
    { agent: { session: { id: binding.sessionId } } }, { messages: [maintenance] }, { signal: aborted.signal },
  ]) assert.equal((await run.adapter.preStep(run.payload(patch), run.decision)).messages.length, 1);
  assert.deepEqual(await run.adapter.preStep(run.payload(), async () => ({ kind: 'reject' })), { kind: 'reject' });
  assert.equal(run.adapter.state().pending, true);
  assert.equal(run.adapter.state().delivery, undefined);
});

test('DSH read failure retains pending and retries on a later natural user turn', async t => {
  const { file, config } = await fixture(t);
  await fs.writeFile(file, Buffer.from([0xff]));
  const run = runtime(config);
  t.after(run.adapter.dispose);
  run.adapter.register('today');
  assert.equal((await run.adapter.preStep(run.payload(), run.decision)).messages.length, 1);
  assert.equal(run.adapter.state().pending, true);
  assert.equal(run.adapter.state().delivery, undefined);
  await fs.writeFile(file, '错误修复后的完整提示词');
  assert.equal((await run.adapter.preStep(run.payload({ turn: 2 }), run.decision)).messages.length, 2);
});

test('DSH does not consume on failed flush and recovers committed evidence after restart', async t => {
  const { config } = await fixture(t);
  const run = runtime(config, { flush: async () => false });
  run.adapter.register('today');
  const result = await run.adapter.preStep(run.payload(), run.decision);
  const event = { type: 'user/message', data: result.messages[1] };
  run.session.log.push(event);
  await run.adapter.observe(run.session, event);
  assert.equal(run.adapter.state().pending, true);
  run.adapter.dispose();
  const resumed = runtime(config);
  t.after(resumed.adapter.dispose);
  resumed.session.log.push(event);
  assert.equal((await resumed.adapter.preStep(resumed.payload({ turn: 2 }), resumed.decision)).messages.length, 1);
  assert.equal(resumed.adapter.state().pending, false);
});

test('DSH retries a cancelled uncommitted admission without losing pending state', async t => {
  const { file, config } = await fixture(t);
  const run = runtime(config);
  t.after(run.adapter.dispose);
  run.adapter.register('today');
  const first = await run.adapter.preStep(run.payload(), run.decision);
  await fs.writeFile(file, '下一自然回合要读的新版本');
  const next = await run.adapter.preStep(run.payload({ turn: 2 }), run.decision);
  assert.notEqual(next.messages[1].id, first.messages[1].id);
  assert.match(next.messages[1].content[0].text, /下一自然回合要读的新版本/);
  assert.equal(run.adapter.state().pending, true);
});

test('the reader excludes a private prompt and preserves the normal assistant', async t => {
  const { root } = await fixture(t);
  const blocks = text => [{ type: 'text', text }];
  const rows = [
    { type: 'session', version: 4, id: binding.sessionId },
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: blocks('真实用户消息') } },
    { seq: 2, type: 'user/message', data: { role: 'user', source: { kind: importantPromptSource }, content: blocks('PRIVATE-PROMPT-MARKER') } },
    { seq: 3, type: 'assistant/message', data: { turn: 1, message: { role: 'assistant', source: { kind: 'model' }, content: blocks('正常回答') } } },
    { seq: 4, type: 'turn/end', data: { turn: 1 } },
  ];
  const archive = join(root, 'archive.jsonl');
  await fs.writeFile(archive, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const dialogue = await readDialogue({ ...binding, archive, after: -1 });
  assert.deepEqual(dialogue.turns.flatMap(turn => turn.messages).map(row => row.text), ['真实用户消息', '正常回答']);
});
