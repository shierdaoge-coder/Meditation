import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { readArchiveCursor, readPendingReview } from './apply-changes.mjs';
import { codexTick } from './codex-daily.mjs';
import { handleCodexPassiveReview } from './important-prompt-codex.mjs';
import { sha256 } from './memory-files.mjs';
import { readDialogue } from './read-dialogue.mjs';
import { loadDailySettings, today } from './daily-settings.mjs';
import { passiveReviewPlan } from './maintenance-origin.mjs';

const eventRow = (type, turn, extra) => ({ type: 'event_msg', payload: { type, turn_id: turn, ...extra } });
const context = result => result.output.hookSpecificOutput?.additionalContext;
const start = (turn, trigger = 'composer') => eventRow('task_started', turn, {
  turn_attribution: { turn_id: turn, turn_trigger: trigger },
});
const end = (turn, { aborted = false, recent = false } = {}) => ({
  ...eventRow(aborted ? 'turn_aborted' : 'task_complete', turn),
  timestamp: new Date(Date.now() - (recent ? 0 : 60 * 60_000)).toISOString(),
});
function messages(turn, userText, inputTokens = 5_000) {
  return [
    { type: 'turn_context', payload: { model: 'fixture', effort: 'max' } },
    eventRow('item_completed', turn, { item: { type: 'UserMessage', content: [{ type: 'input_text', text: userText }] } }),
    eventRow('token_count', turn, { info: { model_context_window: 100_000,
      last_token_usage: { input_tokens: inputTokens, output_tokens: 20 } } }),
  ];
}

async function fixture(t, inputTokens) {
  const parent = await fs.realpath(tmpdir());
  const root = await fs.mkdtemp(join(parent, "meditation-passive hook 中文's-"));
  t.after(async () => {
    const resolved = await fs.realpath(root);
    assert.equal(dirname(resolved), parent);
    await fs.rm(resolved, { recursive: true, force: true });
  });
  const memoryRoot = join(root, 'DNA');
  await fs.mkdir(join(root, 'sessions'));
  const archive = join(root, 'sessions', 'rollout-passive-codex.jsonl');
  const settingsFile = join(root, 'settings.json');
  const binding = { host: 'codex', sessionId: 'passive-codex', cwd: root, archive, after: 1 };
  const scope = { ...binding, memoryRoot };
  const settings = {
    enabled: true, memoryRoot, timeZone: 'UTC',
    codex: { enabled: true, home: root, reviewMode: 'next-turn' }, bindings: { codex: binding },
    policy: { idleMs: 1_800_000, reserveTokens: 4_096, capacityFraction: 0.15, maxMaterialBytes: 65_536, wakeTimeoutMs: 60_000, oncePerDate: true },
  };
  await fs.mkdir(memoryRoot);
  await fs.writeFile(settingsFile, JSON.stringify(settings));
  const file = join(memoryRoot, 'importantMemory.md');
  await fs.writeFile(file, '# 重要记忆\n- 最初版本。\n');
  await fs.mkdir(join(memoryRoot, 'anchor-backups'));
  await Promise.all([
    fs.writeFile(join(memoryRoot, 'trait.md'), '# 行为准则\n'),
    fs.writeFile(join(memoryRoot, 'memoryCheck-list.md'), '# 检查单\n'),
    fs.writeFile(join(memoryRoot, 'skill-memory.md'), '# 记忆整理\n'),
  ]);
  const append = rows => fs.appendFile(archive, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  await append([{ type: 'session_meta', payload: { id: binding.sessionId } },
    start('old'), ...messages('old', '只在原档里的旧对话', inputTokens), end('old')]);
  const config = await loadDailySettings(settingsFile, { host: 'codex' });
  const call = (turn, patch = {}, extraContext) => handleCodexPassiveReview({
    config, extraContext, settingsFile, event: { hook_event_name: 'UserPromptSubmit', session_id: binding.sessionId,
      turn_id: turn, cwd: root, transcript_path: archive, model: 'fixture', prompt: '当前的正常用户消息', ...patch },
  });
  const tick = () => codexTick(config, settingsFile, { checkOnly: false });
  const proof = (turn, text, hook = true) => ({ type: 'response_item', payload: {
    type: 'message', role: 'developer', content: [{ type: 'input_text', text }],
    internal_chat_message_metadata_passthrough: { turn_id: turn, content_item_kinds: ['hooks.additional_context'],
      content_item_metadata: [{ provenance: { type: 'harness', hook } }] },
  } });
  return { file, archive, binding, scope, config, settingsFile, append, tick, call, proof };
}

test('only the bound composer receives the full latest memory once, with archived proof distinct from commit', async t => {
  const f = await fixture(t);
  assert.equal((await f.call('next')).state, 'no-pending-review');
  const registered = await f.tick();
  assert.equal(registered.state, 'review-pending');
  const latest = '# 重要记忆\n- 登记后更新的中文 🐉 €\n';
  await fs.writeFile(f.file, latest);
  const checklist = '# 检查单\n- 本批新规则\n';
  await fs.writeFile(join(f.scope.memoryRoot, 'memoryCheck-list.md'), checklist);
  await f.append([start('schedule', 'heartbeat'), end('schedule')]);
  assert.equal((await f.call('schedule')).state, 'not-a-natural-user-turn');
  await f.append([start('next')]);
  assert.equal((await f.call('next', { agent_id: 'child' })).state, 'not-bound');
  assert.equal((await f.call('next', { session_id: 'foreign' })).state, 'not-bound');
  const received = await f.call('next');
  assert.equal(received.state, 'review-prepared');
  const text = context(received);
  assert.ok(text.includes(latest));
  assert.equal(text.split(checklist).length, 2);
  assert.doesNotMatch(text, /最初版本|只在原档里的旧对话/);
  const pending = await readPendingReview(f.scope);
  assert.equal(pending.delivery.memorySha256, sha256(latest));
  assert.equal(pending.delivery.date, today('UTC'));
  const referenceDocument = pending.delivery.documents.find(doc => doc.path === 'memoryCheck-list.md');
  assert.equal(referenceDocument.kind, 'reference');
  assert.equal(referenceDocument.sha256, sha256(checklist));
  assert.equal(pending.delivery.through, registered.through);
  assert.deepEqual((await f.call('next')).output, {});

  await f.append([f.proof('next', text, false)]);
  assert.equal((await f.call('next', { hook_event_name: 'Stop' })).state, 'awaiting-review-evidence');
  await f.append([f.proof('next', text)]);
  assert.equal((await f.call('next', { hook_event_name: 'Stop' })).state, 'review-delivered');
  assert.equal((await readPendingReview(f.scope)).delivery.verified, true);
  assert.equal(await readArchiveCursor(f.scope), null);
  assert.equal(await fs.readFile(f.file, 'utf8'), latest);

  await f.append([...messages('next', '这条正常对话要归档'),
    eventRow('item_completed', 'next', { item: { type: 'AgentMessage', content: '正常助手回复' } }),
    end('next'), start('later')]);
  assert.equal((await f.call('later')).state, 'review-prepared', 'A finished turn with no submitted plan can retry');
  const archive = await readDialogue({ ...f.binding, after: registered.through });
  assert.deepEqual(archive.turns.flatMap(turn => turn.messages.map(message => message.text)),
    ['这条正常对话要归档', '正常助手回复']);
});

test('refreshes a waiting snapshot after a compaction and supplements only the lost original dialogue', async t => {
  const f = await fixture(t);
  const first = await f.tick();
  await f.append([{ type: 'compacted' }, start('recent')]);
  assert.equal((await f.call('recent')).state, 'review-capacity-unknown');
  assert.equal((await readPendingReview(f.scope)).delivery, undefined);
  await f.append([...messages('recent', '压缩后仍在上下文的对话'), end('recent', { recent: true })]);
  const refreshed = await f.tick();
  assert.equal(refreshed.state, 'review-pending');
  assert.ok(refreshed.through > first.through);
  await f.append([start('next')]);
  const supplied = context(await f.call('next'));
  assert.match(supplied, /只在原档里的旧对话/);
  assert.doesNotMatch(supplied, /压缩后仍在上下文的对话/);
});

test('defers on low capacity, a different active model, or an unobserved gap without claiming the batch', async t => {
  const f = await fixture(t, 94_000);
  assert.equal((await f.tick()).state, 'review-pending');
  await f.append([start('next')]);
  assert.equal((await f.call('next', { model: 'different' })).state, 'review-capacity-unknown');
  const result = await f.call('next', {}, 'x'.repeat(2_000));
  assert.equal(result.state, 'review-capacity-insufficient');
  await f.append([{ type: 'response_item', payload: { type: 'function_call_output', output: 'x'.repeat(5 * 1024 * 1024) } },
    end('next'), start('later')]);
  assert.equal((await f.call('later')).state, 'review-capacity-unknown');
  assert.equal((await readPendingReview(f.scope)).delivery, undefined);
});

test('a closed, unreceived attempt and an aborted attempt allow delivery on a later composer turn', async t => {
  const f = await fixture(t);
  await f.tick();
  await f.append([start('first')]);
  assert.equal((await f.call('first')).state, 'review-prepared');
  const prior = (await readPendingReview(f.scope)).delivery.id;
  await f.append([end('first'), start('second')]);
  const second = await f.call('second');
  assert.equal(second.state, 'review-prepared');
  assert.notEqual((await readPendingReview(f.scope)).delivery.id, prior);
  await f.append([f.proof('second', context(second)), end('second', { aborted: true }), start('third')]);
  assert.equal((await f.call('third')).state, 'review-prepared');
  assert.equal((await readPendingReview(f.scope)).delivery.turn, 'third');
  assert.equal(await readArchiveCursor(f.scope), null);
});

async function preparedReview(f) {
  const scheduled = await f.tick();
  assert.equal(scheduled.state, 'review-pending');
  await f.append([start('review')]);
  const output = context(await f.call('review'));
  assert.ok(output);
  const { delivery } = await readPendingReview(f.scope);
  return { batchId: delivery.id, date: delivery.date, through: scheduled.through, output };
}

function recordedPlan(review, changes, { turn = 'review', outputId = 'review-tool' } = {}) {
  const request = JSON.stringify({ kind: passiveReviewPlan, batchId: review.batchId, changes });
  return [
    { type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'review-tool', name: 'exec',
      input: 'text(JSON.stringify(' + request + '))' } },
    { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: outputId, output: [
      { type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
      { type: 'input_text', text: request + '\n' },
    ] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', phase: 'final_answer',
      content: [{ type: 'output_text', text: '自然对话的普通回复。' }] } },
  ].map(row => ({ ...row, payload: { ...row.payload, internal_chat_message_metadata_passthrough: { turn_id: turn } } }));
}

test('the trusted Stop writes a recorded data-only proposal after a normal answer', async t => {
  const f = await fixture(t);
  const review = await preparedReview(f);
  const diary = 'anchor-backups/anchor-' + review.date + '.md';
  const changes = [
    { path: diary, op: 'append', text: '# ' + review.date + '\n\n- 停止时核验写入 🐉' },
    { path: 'importantMemory.md', op: 'replace', old: '最初版本。', text: 'Stop 写入。' },
  ];
  await f.append([f.proof('review', review.output), ...recordedPlan(review, changes)]);
  assert.equal((await f.call('different', { hook_event_name: 'Stop' })).state, 'not-delivery-turn');
  assert.equal(await readArchiveCursor(f.scope), null);
  const result = await f.call('review', { hook_event_name: 'Stop' });
  assert.equal(result.state, 'completed');
  assert.deepEqual(result.output, {});
  assert.equal(await readArchiveCursor(f.scope), review.through);
  assert.equal(await readPendingReview(f.scope), undefined);
  assert.match(await fs.readFile(f.file, 'utf8'), /Stop 写入。/);
  assert.match(await fs.readFile(join(f.scope.memoryRoot, diary), 'utf8'), /停止时核验写入 🐉/);
  assert.equal((await f.call('review', { hook_event_name: 'Stop' })).state, 'no-pending-review');
});

test('a normal completion without Stop recovers the stored data-only proposal on the next tick', async t => {
  const f = await fixture(t);
  const review = await preparedReview(f);
  await f.append([f.proof('review', review.output), ...recordedPlan(review, [])]);
  assert.equal((await f.tick()).state, 'busy');
  assert.equal(await readArchiveCursor(f.scope), null);
  await f.append([end('review')]);
  assert.equal((await f.tick()).state, 'completed');
  assert.equal(await readArchiveCursor(f.scope), review.through);
  assert.equal((await f.tick()).state, 'daily-limit');
});

test('unrelated tool data and forbidden edits cannot consume an archived delivery', async t => {
  const f = await fixture(t);
  const review = await preparedReview(f);
  await f.append([f.proof('review', review.output), ...recordedPlan(review, [], { outputId: 'other-tool' })]);
  assert.equal((await f.call('review', { hook_event_name: 'Stop' })).state, 'review-delivered');
  assert.equal(await readArchiveCursor(f.scope), null);

  await f.append([end('review'), start('second')]);
  const output = context(await f.call('second'));
  const { delivery } = await readPendingReview(f.scope);
  await f.append([f.proof('second', output), ...recordedPlan({ batchId: delivery.id }, [
    { path: 'memoryCheck-list.md', op: 'append', text: '不可写入的内容' },
  ], { turn: 'second' })]);
  assert.equal((await f.call('second', { hook_event_name: 'Stop' })).state, 'invalid-plan');
  assert.equal((await readPendingReview(f.scope)).delivery, undefined);
  assert.equal(await readArchiveCursor(f.scope), null);
  assert.equal(await fs.readFile(join(f.scope.memoryRoot, 'memoryCheck-list.md'), 'utf8'), '# 检查单\n');
});

test('the public CLI polls, injects the checklist, and accepts a verified submission from private settings', async t => {
  const f = await fixture(t);
  const run = (file, args, input) => {
    const child = spawnSync(process.execPath, [join(import.meta.dirname, file), ...args], {
      input: input === undefined ? undefined : JSON.stringify(input), encoding: 'utf8', timeout: 5000,
    });
    assert.equal(child.status, 0, String(child.error ?? child.stderr));
    return JSON.parse(child.stdout);
  };
  assert.equal(run('codex-daily.mjs', ['--tick', f.settingsFile]).state, 'review-pending');
  await f.append([start('review')]);
  const output = run('important-prompt-codex.mjs', [f.settingsFile], {
    hook_event_name: 'UserPromptSubmit', session_id: f.binding.sessionId, turn_id: 'review',
    cwd: f.binding.cwd, transcript_path: f.archive, model: 'fixture', prompt: '普通用户消息',
  });
  const delivered = output.hookSpecificOutput.additionalContext;
  assert.match(delivered, /本批记忆检查单/);
  assert.match(delivered, /# 检查单/);
  const { delivery } = await readPendingReview(f.scope);
  await f.append([f.proof('review', delivered)]);
  const plan = { kind: passiveReviewPlan, batchId: delivery.id, changes: [] };
  const submit = () => run('submit-passive-review.mjs', [f.settingsFile], plan);
  assert.equal(submit().state, 'completed');
  assert.equal(await readArchiveCursor(f.scope), delivery.through);
  assert.equal(submit().receipt.replayed, true);
});
