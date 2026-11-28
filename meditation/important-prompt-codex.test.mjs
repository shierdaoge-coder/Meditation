import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { ImportantPromptStore, importantPromptSettings } from './important-prompt.mjs';
import { handleCodexImportantPrompt, readCodexPromptEvidence } from './important-prompt-codex.mjs';
import { readDialogue } from './read-dialogue.mjs';
import { codexTick } from './codex-daily.mjs';
import { loadDailySettings } from './daily-settings.mjs';

const eventRow = (type, fields = {}) => ({ type: 'event_msg', payload: { type, ...fields } });
const longToolOutput = () => ({ type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(5 * 1024 * 1024) } });
const policy = { idleMs: 1000, capacityFraction: 0.15, reserveTokens: 1000, maxMaterialBytes: 64000, wakeTimeoutMs: 1000 };
async function fixture(t) {
  const parent = await fs.realpath(tmpdir());
  const root = await fs.mkdtemp(join(parent, 'meditation-codex-prompt-'));
  assert.equal(dirname(await fs.realpath(root)), parent);
  await fs.mkdir(join(root, 'sessions'));
  const archive = join(root, 'sessions', 'rollout-codex-main.jsonl');
  const file = join(root, 'prompt.md');
  const binding = { host: 'codex', sessionId: 'codex-main', archive, cwd: root, after: 1 };
  const config = importantPromptSettings({ enabled: true, files: [file] }, { stateDirectory: root });
  const store = new ImportantPromptStore(config.stateFile);
  t.after(async () => { store.close(); await fs.rm(root, { recursive: true, force: true }); });
  const append = rows => fs.appendFile(archive, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  await fs.writeFile(file, '最初的重要提示词');
  await append([{ type: 'session_meta', payload: { id: binding.sessionId } }]);
  const event = (patch = {}) => ({ hook_event_name: 'UserPromptSubmit', session_id: binding.sessionId,
    cwd: root, transcript_path: archive, turn_id: 'normal-1', prompt: '普通聊天', ...patch });
  const start = (turn, trigger = 'composer') => append([eventRow('task_started', { turn_id: turn,
    turn_attribution: { turn_id: turn, turn_trigger: trigger } })]);
  const call = e => handleCodexImportantPrompt({ event: e, config, binding, store });
  const proof = (text, turn = 'normal-1', role = 'developer', hook = true) => ({ type: 'response_item', payload: {
    type: 'message', role, content: [{ type: 'input_text', text }],
    internal_chat_message_metadata_passthrough: { turn_id: turn, content_item_kinds: ['hooks.additional_context'],
      content_item_metadata: [{ provenance: { type: 'harness', hook } }] },
  } });
  return { root, archive, file, binding, config, store, append, event, start, call, proof };
}

test('Codex default-off hook does not touch state or transcript', async () => {
  const result = await handleCodexImportantPrompt({ config: { enabled: false } });
  assert.deepEqual(result, { output: {}, state: 'disabled' });
});

test('Codex binds the exact session, cwd and transcript, excludes subagents and unknown events', async t => {
  const f = await fixture(t);
  f.store.register(f.binding, 'today');
  await f.start('normal-1');
  for (const patch of [
    { session_id: 'other' }, { cwd: dirname(f.root) }, { transcript_path: null },
    { transcript_path: join(f.root, 'foreign.jsonl') }, { agent_id: 'child' }, { hook_event_name: 'SessionStart' },
  ]) {
    assert.deepEqual((await f.call(f.event(patch))).output, {});
    assert.equal(f.store.get(f.binding).delivery, undefined);
  }
});

test('Codex reads newest text only on a positively attributed composer turn', async t => {
  const f = await fixture(t);
  f.store.register(f.binding, 'today');
  await fs.writeFile(f.file, '登记之后才更新的中文 🐉 €');
  await f.start('normal-1');
  const result = await f.call(f.event());
  assert.equal(result.state, 'prepared');
  assert.match(result.output.hookSpecificOutput.additionalContext, /登记之后才更新的中文 🐉 €/);
  assert.equal(f.store.get(f.binding).pending, true, 'A successful hook output is not an injection receipt');
  assert.deepEqual((await f.call(f.event())).output, {});
  assert.equal(f.store.get(f.binding).pending, true);
});

test('Codex skips scheduled, queue, resumed, maintenance and unknown origins', async t => {
  const f = await fixture(t);
  f.store.register(f.binding, 'today');
  for (const trigger of ['automation_heartbeat_scheduled', 'queue', 'resume_interrupted_task', 'meditation-memory', undefined]) {
    const turn = String(trigger);
    await f.start(turn, trigger ?? null);
    assert.deepEqual((await f.call(f.event({ turn_id: turn }))).output, {});
    assert.equal(f.store.get(f.binding).delivery, undefined);
  }
});

test('Codex consumes only matching persisted developer/hook evidence, not a user lookalike', async t => {
  const f = await fixture(t);
  f.store.register(f.binding, 'today');
  await f.start('normal-1');
  const first = await f.call(f.event());
  const text = first.output.hookSpecificOutput.additionalContext;
  await f.append([f.proof(text, 'normal-1', 'user'), f.proof(text, 'wrong-turn'), f.proof(text, 'normal-1', 'developer', false)]);
  assert.deepEqual((await f.call(f.event({ hook_event_name: 'Stop' }))).output, {});
  assert.equal(f.store.get(f.binding).pending, true);
  await f.append([f.proof(text)]);
  await f.call(f.event({ hook_event_name: 'Stop', turn_id: 'different-turn' }));
  assert.equal(f.store.get(f.binding).pending, true, 'A foreign Stop cannot consume another turn’s delivery');
  await f.call(f.event({ hook_event_name: 'Stop' }));
  assert.equal(f.store.get(f.binding).pending, false);
  await f.start('normal-2');
  assert.deepEqual((await f.call(f.event({ turn_id: 'normal-2' }))).output, {});
});

test('Codex rejects altered private text even when the marker and role match', async t => {
  const f = await fixture(t);
  f.store.register(f.binding, 'today'); await f.start('normal-1');
  const first = await f.call(f.event());
  const text = first.output.hookSpecificOutput.additionalContext.replace('最初的重要提示词', '被改过的提示词');
  await f.append([f.proof(text)]);
  await f.call(f.event({ hook_event_name: 'Stop' }));
  assert.equal(f.store.get(f.binding).pending, true);
  const originalId = f.store.get(f.binding).delivery.id;
  await f.append([eventRow('task_complete', { turn_id: 'normal-1' })]);
  await f.start('normal-2');
  assert.deepEqual((await f.call(f.event({ turn_id: 'normal-2' }))).output, {});
  assert.equal(f.store.get(f.binding).delivery.id, originalId, 'Ambiguous evidence must not cause a duplicate injection');
});

test('Codex recovers persisted hook evidence on the next natural turn without reinjecting', async t => {
  const f = await fixture(t);
  f.store.register(f.binding, 'today'); await f.start('normal-1');
  const first = await f.call(f.event());
  await f.append([f.proof(first.output.hookSpecificOutput.additionalContext), eventRow('task_complete', { turn_id: 'normal-1' })]);
  await f.start('normal-2');
  assert.deepEqual((await f.call(f.event({ turn_id: 'normal-2' }))).output, {});
  assert.equal(f.store.get(f.binding).pending, false);
});

test('Codex finds early injection evidence after a multi-megabyte engineering turn', async t => {
  const f = await fixture(t);
  f.store.register(f.binding, 'today'); await f.start('normal-1');
  const first = await f.call(f.event());
  await f.append([f.proof(first.output.hookSpecificOutput.additionalContext),
    longToolOutput(),
    eventRow('task_complete', { turn_id: 'normal-1' })]);
  await f.start('normal-2');
  assert.deepEqual((await f.call(f.event({ turn_id: 'normal-2' }))).output, {});
  assert.equal(f.store.get(f.binding).pending, false);
});

test('Codex can release a long completed delivery with no receipt and keep the next day pending', async t => {
  const f = await fixture(t);
  f.store.register(f.binding, 'day-1');
  await f.start('normal-1');
  assert.equal((await f.call(f.event())).state, 'prepared');
  const old = f.store.get(f.binding).delivery;
  await f.append([longToolOutput(), eventRow('task_complete', { turn_id: 'normal-1' })]);
  await f.start('normal-2');
  f.store.register(f.binding, 'day-2');
  await fs.writeFile(f.file, '第二天刚更新的内容');

  const next = await f.call(f.event({ turn_id: 'normal-2' }));
  assert.equal(next.state, 'prepared');
  assert.notEqual(f.store.get(f.binding).delivery.id, old.id);
  assert.equal(f.store.get(f.binding).delivery.generation, 2);
  assert.match(next.output.hookSpecificOutput.additionalContext, /第二天刚更新的内容/);
});

test('Codex recovers a receipt between the prefix and tail without delivering it again', async t => {
  const f = await fixture(t);
  f.store.register(f.binding, 'today');
  await f.start('normal-1');
  const first = await f.call(f.event());
  await f.append([longToolOutput(), f.proof(first.output.hookSpecificOutput.additionalContext), longToolOutput(),
    eventRow('task_complete', { turn_id: 'normal-1' })]);
  await f.start('normal-2');
  const next = await f.call(f.event({ turn_id: 'normal-2' }));
  assert.deepEqual(next.output, {});
  assert.equal(f.store.get(f.binding).pending, false);
});

test('Codex keeps an ambiguous receipt between the prefix and tail pending', async t => {
  const f = await fixture(t);
  f.store.register(f.binding, 'today');
  await f.start('normal-1');
  const first = await f.call(f.event());
  const old = f.store.get(f.binding).delivery;
  const altered = first.output.hookSpecificOutput.additionalContext.replace('最初的重要提示词', '证据内容已变');
  await f.append([longToolOutput(), f.proof(altered), longToolOutput(), eventRow('task_complete', { turn_id: 'normal-1' })]);
  await f.start('normal-2');
  const next = await f.call(f.event({ turn_id: 'normal-2' }));
  assert.equal(next.state, 'awaiting-injection-evidence');
  assert.equal(f.store.get(f.binding).delivery.id, old.id);
});

test('Codex read failure retains pending, and an uncommitted finished attempt can retry', async t => {
  const f = await fixture(t);
  f.store.register(f.binding, 'today'); await f.start('normal-1');
  await fs.writeFile(f.file, Buffer.from([0xff]));
  assert.equal((await f.call(f.event())).state, 'refresh-pending');
  assert.equal(f.store.get(f.binding).delivery, undefined);
  await fs.writeFile(f.file, '已经修复');
  assert.equal((await f.call(f.event())).state, 'prepared');
  await f.append([eventRow('turn_aborted', { turn_id: 'normal-1' })]);
  await f.start('normal-2');
  assert.equal((await f.call(f.event({ turn_id: 'normal-2' }))).state, 'prepared');
});

test('Codex rejects an archive with a mismatched header and fails closed on an oversized evidence gap', async t => {
  const f = await fixture(t);
  const mismatched = { ...f.binding, sessionId: 'foreign' };
  await assert.rejects(readCodexPromptEvidence(mismatched), /binding mismatch/);
  await assert.rejects(readCodexPromptEvidence(f.binding, { begin: -1 }), /bounded read window/);
});

test('Codex developer private context is excluded while ordinary dialogue remains readable', async t => {
  const f = await fixture(t);
  const item = (type, text) => eventRow('item_completed', { turn_id: 'normal-1', item: { type, content: [{ type: 'text', text }] } });
  await f.start('normal-1');
  const privateRow = f.proof('PRIVATE-PROMPT-MARKER');
  await f.append([item('UserMessage', '真实用户'), privateRow, item('AgentMessage', '正常回复'), eventRow('task_complete', { turn_id: 'normal-1' })]);
  const dialogue = await readDialogue({ ...f.binding, after: 1 });
  assert.deepEqual(dialogue.turns.flatMap(turn => turn.messages).map(message => message.text), ['真实用户', '正常回复']);
});

test('Codex prompt-only polling works with meditation disabled and never starts a worker', async t => {
  const f = await fixture(t);
  await f.start('ordinary');
  await f.append([
    { type: 'turn_context', payload: { model: 'fixture', effort: 'low' } },
    eventRow('token_count', { info: { model_context_window: 100000,
      last_token_usage: { input_tokens: 90000, output_tokens: 20, total_tokens: 90020 } } }),
    { ...eventRow('task_complete', { turn_id: 'ordinary' }), timestamp: '2026-11-22T00:00:00Z' },
  ]);
  const file = join(f.root, 'daily', 'settings.json');
  const { host, sessionId, archive, cwd } = f.binding;
  const settings = { enabled: false, codex: { home: f.root },
    importantPrompt: { ...f.config, binding: { host, sessionId, archive, cwd } }, policy };
  await fs.mkdir(dirname(file));
  await fs.writeFile(file, JSON.stringify(settings));
  const config = await loadDailySettings(file, { host: 'codex' });
  const checked = await codexTick(config, file, { checkOnly: true });
  assert.equal(checked.state, 'checked-prompt-only');
  assert.equal(f.store.get(f.binding).pending, false);
  const registered = await codexTick(config, file, { checkOnly: false });
  assert.equal(registered.state, 'important-prompt-only');
  assert.equal(registered.pending, true);
  assert.equal(f.store.get(f.binding).generation, 1);
  await codexTick(config, file, { checkOnly: false });
  assert.equal(f.store.get(f.binding).generation, 1);
  await f.start('normal-1');
  const injected = await f.call(f.event());
  assert.equal(injected.state, 'prepared');
  await f.append([f.proof(injected.output.hookSpecificOutput.additionalContext)]);
  await f.call(f.event({ hook_event_name: 'Stop' }));
  assert.equal(f.store.get(f.binding).pending, false);
});

test('Codex lightweight check identifies a stale worker executable before reading the archive', async t => {
  const f = await fixture(t);
  const executable = join(f.root, 'stale-codex.exe');
  const config = { enabled: true, meditationEnabled: true, codex: { enabled: true, executable },
    bindings: { codex: f.binding, memoryRoot: f.root }, policy };
  await fs.unlink(f.archive);
  await assert.rejects(codexTick(config, join(f.root, 'settings.json'), { checkOnly: true }), {
    message: 'Configured Codex executable is unavailable: ' + executable,
  });
});
