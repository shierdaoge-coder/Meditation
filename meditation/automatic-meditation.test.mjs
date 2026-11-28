import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { readArchiveCursor, readWakeResult } from './apply-changes.mjs';
import { runAutomaticMeditation, wakeDecision } from './automatic-meditation.mjs';
import { createDshTarget } from './dsh-target.mjs';
import { maintenanceSource } from './maintenance-origin.mjs';
import { prepareMaterials } from './prepare-materials.mjs';

const model = { provider: 'fixture', model: 'text' };
const policy = { idleMs: 200, capacityFraction: 0.15, reserveTokens: 1200, maxMaterialBytes: 10000, wakeTimeoutMs: 1000 };
const date = '2026-11-17';

test('determines idle and capacity triggers with a controlled clock', () => {
  const idle = { status: 'idle', idleSince: 100, usage: { window: 100000, used: 22000 } };
  assert.equal(wakeDecision(idle, 299, policy).state, 'idle-countdown');
  assert.equal(wakeDecision(idle, 300, policy).reason, 'idle');
  const tight = { ...idle, usage: { window: 100000, used: 86000 } };
  assert.equal(wakeDecision(tight, 101, policy).reason, 'capacity');
  assert.equal(wakeDecision({ ...tight, status: 'running' }, 101, policy).state, 'busy');
  assert.equal(wakeDecision({ ...tight, usage: { window: 100000, used: 99000 } }, 101, policy).state, 'insufficient-context');
  assert.equal(wakeDecision({ ...tight, usage: undefined }, 500, policy).state, 'usage-unknown');
});

test('DSH usage includes cache and waits for a fresh sample after compaction or model change', () => {
  const target = createDshTarget({ now: () => 100, timeoutMs: 1000 });
  let selection = model;
  const agent = { status: 'idle', model: { current: () => selection } };
  const request = { type: 'request/context', data: { ...model, contextWindow: 100000 } };
  const answer = { type: 'assistant/message', data: {
    message: { source: { kind: 'model', ...model } },
    usage: { inputTokens: 350, cacheReadTokens: 85560, cacheWriteTokens: 200, outputTokens: 15 },
  } };
  target.observe(request);
  target.observe(answer);
  assert.equal(target.state(agent).usage.used, 86125);
  assert.equal(wakeDecision(target.state(agent), 101, policy).reason, 'capacity');
  target.observe({ type: 'compaction/start' });
  target.observe(answer);
  assert.equal(target.state(agent).status, 'compacting');
  target.observe({ type: 'compaction/end' });
  assert.equal(target.state(agent).usage, undefined);
  target.observe(request);
  target.observe({ ...answer, data: { ...answer.data, usage: { totalTokens: 6000 } } });
  assert.equal(target.state(agent).usage.used, 6000);
  selection = { ...model, model: 'different' };
  assert.equal(target.state(agent).usage, undefined);
  selection = model;
  assert.equal(target.state(agent).usage, undefined);
});

test('DSH settles a timed-out wait and releases its tool restriction once the agent is idle', { timeout: 1500 }, async () => {
  const idle = Promise.withResolvers();
  let releases = 0;
  let wakes = 0;
  const target = createDshTarget({
    makeMessage: (message) => ({ id: 'maintenance-message', ...message }), definitions: () => [], timeoutMs: 20,
  });
  const agent = {
    status: 'idle',
    ctx: { tools: { restrict: () => () => { releases++; } } },
    whenIdle: () => idle.promise,
    followup(message) {
      wakes++;
      this.status = 'running';
      target.observe({ type: 'turn/start', data: { turn: 1 } });
      target.observe({ type: 'user/message', data: message });
    },
  };
  assert.deepEqual(await target.generate(agent, '整理'), { state: 'uncertain', reason: 'completion-timeout', turn: 1 });
  assert.equal(releases, 0);
  agent.status = 'idle';
  assert.equal((await target.generate(agent, '又一次')).state, 'not-dispatched');
  idle.resolve();
  await setImmediate();
  assert.equal(releases, 1);
  target.observe({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } });
  target.dispose();
  assert.equal(releases, 1);
  assert.equal(wakes, 1);
});

async function fixture(t) {
  const temp = await fs.realpath(tmpdir());
  const memoryRoot = await fs.mkdtemp(join(temp, 'meditation-trigger-'));
  assert.equal(dirname(await fs.realpath(memoryRoot)), temp);
  t.after(() => fs.rm(memoryRoot, { recursive: true, force: true }));
  const sessionId = 'dsh-fixture';
  const archive = join(memoryRoot, 'archive.jsonl');
  const records = [
    { type: 'session', version: 4, id: sessionId },
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '作者确认采用短句。' }] } },
    { seq: 2, type: 'turn/end', data: { turn: 1 } },
  ];
  const add = (rows) => fs.appendFile(archive, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  await Promise.all([
    add(records),
    fs.writeFile(join(memoryRoot, 'importantMemory.md'), '# 样本记忆\n- 使用长句。\n'),
    fs.writeFile(join(memoryRoot, 'trait.md'), '# 样本 trait\n'),
    fs.writeFile(join(memoryRoot, 'skill-memory.md'), '# 样本 skill\n'),
    fs.writeFile(join(memoryRoot, 'memoryCheck-list.md'), '# 样本检查单\n'),
  ]);
  const input = {
    source: { host: 'dsh', sessionId, archive, after: -1 }, memoryRoot, date, rules: '请输出修改清单 JSON。', policy,
    readState: () => ({ status: 'idle', idleSince: 0, usage: { window: 100000, used: 86000 } }),
    now: () => 100,
  };
  return { input, add };
}

test('one DSH wake carries the bundle, executes the returned edits, and excludes its own result', async (t) => {
  const { input, add } = await fixture(t);
  let restricted = false;
  let wakes = 0;
  const target = createDshTarget({
    makeMessage: (message) => ({ id: 'known-message-id', role: 'user', ...message }),
    definitions: () => restricted ? [] : ['ordinary-tool'], timeoutMs: 1000,
  });
  const response = { changes: [{ path: 'importantMemory.md', op: 'replace', old: '- 使用长句。', text: '- 使用短句。' }] };
  const agent = { status: 'idle', ctx: { tools: { restrict(options) {
    assert.deepEqual(options, { allow: [] });
    restricted = true;
    return () => { restricted = false; };
  } } }, followup(message) {
    wakes++;
    assert.equal(message.source.kind, maintenanceSource);
    assert.ok(message.content[0].text.includes('作者确认采用短句。'));
    const events = [
      { seq: 3, type: 'turn/start', data: { turn: 2 } },
      { seq: 4, type: 'user/message', data: message },
      { seq: 5, type: 'assistant/message', data: { turn: 2, usage: { totalTokens: 500 }, message: {
        role: 'assistant', source: { kind: 'model', ...model }, content: [{ type: 'text', text: JSON.stringify(response) }],
      } } },
      { seq: 6, type: 'turn/end', data: { turn: 2, reason: { kind: 'completed' } } },
    ];
    void add(events).then(() => events.forEach(target.observe));
  } };
  const request = { ...input, generate: ({ prompt }) => target.generate(agent, prompt) };
  const success = await runAutomaticMeditation(request);
  assert.equal(success.state, 'completed');
  assert.equal(success.turn, 2);
  assert.equal(success.usage.totalTokens, 500);
  assert.equal(success.receipt.through, 2);
  assert.equal(restricted, false);
  assert.match(await fs.readFile(join(input.memoryRoot, 'importantMemory.md'), 'utf8'), /使用短句/);
  assert.equal((await runAutomaticMeditation(request)).state, 'no-increment');
  assert.equal(wakes, 1);
  const next = await prepareMaterials({ ...input, source: { ...input.source, after: 2 } });
  assert.deepEqual(next.messages, []);
});

test('repeated candidate notifications and a failed plan do not dispatch the same increment twice', async (t) => {
  const { input, add } = await fixture(t);
  const entered = Promise.withResolvers();
  const reply = Promise.withResolvers();
  let wakes = 0;
  const options = { ...input, generate: () => { wakes++; entered.resolve(); return reply.promise; } };
  const first = runAutomaticMeditation(options);
  await entered.promise;
  assert.deepEqual(await runAutomaticMeditation(options), { state: 'already-attempted', attemptStatus: 'running' });
  reply.resolve({ text: 'invalid plan JSON' });
  const failed = await first;
  assert.equal(failed.state, 'invalid-plan');
  assert.equal((await readWakeResult({ memoryRoot: input.memoryRoot, id: failed.wakeId })).text, 'invalid plan JSON');
  await add([{ seq: 3, type: 'session/title', data: { title: 'same visible input' } }]);
  assert.deepEqual(await runAutomaticMeditation(options), { state: 'invalid-plan', wakeId: failed.wakeId });
  assert.equal(wakes, 1);
});

test('a known pre-dispatch failure allows the same material to be submitted once', async (t) => {
  const { input } = await fixture(t);
  const cancel = await runAutomaticMeditation({ ...input, generate: () => ({ state: 'not-dispatched' }) });
  assert.equal(cancel.state, 'not-dispatched');
  const success = await runAutomaticMeditation({ ...input, generate: () => ({ text: '{"changes":[]}' }) });
  assert.equal(success.state, 'completed');
  assert.equal(success.receipt.through, 2);
});

test('daily operation leaves extra increments at the cursor until the next date', async (t) => {
  const { input, add } = await fixture(t);
  let requests = 0;
  const config = { ...input, policy: { ...input.policy, once: false, oncePerDate: true }, generate: () => {
    requests++;
    return { text: '{"changes":[]}' };
  } };
  const first = await runAutomaticMeditation(config);
  assert.equal(first.state, 'completed');
  assert.equal(first.receipt.through, 2);
  await add([
    { seq: 3, type: 'turn/start', data: { turn: 2 } },
    { seq: 4, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '新的日常消息。' }] } },
    { seq: 5, type: 'turn/end', data: { turn: 2 } },
  ]);
  assert.deepEqual(await runAutomaticMeditation(config), { state: 'daily-limit', attemptStatus: 'completed' });
  assert.equal(requests, 1);
  const next = await runAutomaticMeditation({ ...config, date: '2026-11-18' });
  assert.equal(next.state, 'completed');
  assert.equal(next.receipt.after, 2);
  assert.equal(next.receipt.through, 5);
  assert.equal(requests, 2);
});

test('a saved model plan resumes after a version conflict without usage or another wake', async (t) => {
  const { input } = await fixture(t);
  const { memoryRoot, source } = input;
  const memory = join(memoryRoot, 'importantMemory.md');
  const original = await fs.readFile(memory, 'utf8');
  const edited = `${original}- 人工改动。\n`;
  const plan = JSON.stringify({ changes: [{ path: 'importantMemory.md', op: 'replace', old: '使用长句。', text: '使用短句。' }] });
  const first = await runAutomaticMeditation({
    ...input,
    async generate() {
      await fs.writeFile(memory, edited);
      return { text: plan, turn: 2, usage: { totalTokens: 321 } };
    },
  });
  assert.equal(first.state, 'write-pending');
  assert.match(first.message, /Material version conflict in importantMemory.md/);
  assert.equal(await fs.readFile(memory, 'utf8'), edited);
  assert.equal(await readArchiveCursor({ memoryRoot, ...source }), null);
  const saved = await readWakeResult({ memoryRoot, id: first.wakeId });
  assert.equal(saved.text, plan);
  assert.equal(saved.materials.messages, undefined);
  assert.equal(saved.materials.documents.some(({ text }) => text !== undefined), false);

  const recover = { ...input, parked: true, readState: () => ({ status: 'idle' }), generate: () => assert.fail('A saved plan must not wake the model') };
  assert.deepEqual(await runAutomaticMeditation(recover), first);
  await fs.writeFile(memory, original);
  const completed = await runAutomaticMeditation(recover);
  assert.equal(completed.state, 'completed');
  assert.equal(completed.wakeId, first.wakeId);
  assert.equal(completed.receipt.through, 2);
  assert.equal(completed.usage.totalTokens, 321);
  assert.equal(await fs.readFile(memory, 'utf8'), original.replace('使用长句。', '使用短句。'));
  assert.equal(await readArchiveCursor({ memoryRoot, ...source }), 2);
  assert.equal(await readWakeResult({ memoryRoot, id: first.wakeId }), null);
});
