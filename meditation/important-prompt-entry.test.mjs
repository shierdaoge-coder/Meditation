import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { apply } from './dsh-plugin.mjs';
import { ImportantPromptStore, importantPromptSource } from './important-prompt.mjs';

async function fixture(t, enabled) {
  const parent = await fs.realpath(tmpdir());
  const root = await fs.mkdtemp(join(parent, 'meditation-prompt-entry-'));
  assert.equal(dirname(await fs.realpath(root)), parent);
  const callbacks = new Map();
  const effects = new Set();
  const effect = execute => {
    const dispose = execute();
    if (typeof dispose === 'function') effects.add(dispose);
    return () => { if (effects.delete(dispose)) dispose(); };
  };
  const on = (name, callback) => {
    if (!callbacks.has(name)) callbacks.set(name, new Set());
    callbacks.get(name).add(callback);
    return () => callbacks.get(name).delete(callback);
  };
  t.after(async () => {
    for (const dispose of [...effects].reverse()) { effects.delete(dispose); await dispose(); }
    for (const callback of [...(callbacks.get('dispose') ?? [])].reverse()) await callback();
    await fs.rm(root, { recursive: true, force: true });
  });
  const sdk = join(root, 'node_modules', '@deepseek-ai', 'dsh-llm');
  await fs.mkdir(sdk, { recursive: true });
  await fs.writeFile(join(sdk, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-llm', type: 'module', exports: './index.js' }));
  await fs.writeFile(join(sdk, 'index.js'), 'let id=0;export const createUserMessage=data=>({id:"entry-private-"+(++id),role:"user",...data});');
  const promptFile = join(root, 'prompt.md');
  await fs.writeFile(promptFile, '登记时的旧提示词');
  const sessionId = 'configured-test-session';
  const model = { provider: 'fixture', model: 'fixture' };
  await fs.mkdir(join(root, 'sessions'));
  const archive = join(root, 'sessions', sessionId + '.jsonl');
  const rows = [
    { type: 'session', version: 4, id: sessionId },
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'request/context', data: { ...model, contextWindow: 100000 } },
    { seq: 2, type: 'assistant/message', data: { message: { role: 'assistant', source: { kind: 'model', ...model } }, usage: { totalTokens: 90000 } } },
    { seq: 3, time: 0, type: 'turn/end', data: { turn: 1 } },
  ];
  await fs.writeFile(archive, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const settings = { enabled: false, dsh: { home: root, sdkEntry: join(root, 'sdk.mjs'), pollMs: 3600000 },
    bindings: { dsh: { host: 'dsh', sessionId, archive, after: -1 } },
    policy: { idleMs: 1, capacityFraction: 0.15, reserveTokens: 1000, maxMaterialBytes: 64000, wakeTimeoutMs: 1000 },
    importantPrompt: { enabled, files: [promptFile], stateFile: join(root, 'prompt.sqlite') } };
  const settingsFile = join(root, 'settings.json');
  await fs.writeFile(settingsFile, JSON.stringify(settings));
  let wakes = 0;
  const session = { id: sessionId, seq: 3, log: [] };
  const agentCallbacks = new Map();
  const agent = { session, status: 'idle', model: { current: () => model },
    ctx: { on(name, callback) { if (!agentCallbacks.has(name)) agentCallbacks.set(name, new Set());
      agentCallbacks.get(name).add(callback); return () => agentCallbacks.get(name).delete(callback); } },
    followup() { wakes++; throw new Error('Unexpected extra model turn'); } };
  const ctx = { effect, on, agents: { get: id => id === sessionId ? agent : undefined }, sessions: { flush: async () => true }, tools: { definitions: () => [] } };
  return { root, callbacks, agentCallbacks, settings, settingsFile, promptFile, agent, ctx, wakes: () => wakes };
}

async function reportWithState(path, state) {
  const until = Date.now() + 2000;
  while (Date.now() < until) {
    const text = await fs.readFile(path, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; return ''; });
    const found = text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line)).find(record => record.state === state);
    if (found) return found;
    await delay(5);
  }
  throw new Error('Missing fixture entry report: ' + state);
}

test('DSH entry remains inactive when both independent switches are off', async t => {
  const f = await fixture(t, false);
  await apply(f.ctx, { settings_file: f.settingsFile });
  assert.equal(f.callbacks.get('agent/pre-step'), undefined);
  assert.equal(f.wakes(), 0);
  await assert.rejects(fs.stat(f.settings.importantPrompt.stateFile), { code: 'ENOENT' });
});

test('DSH entry registers prompt-only work while meditation is disabled and uses the bound natural turn', async t => {
  const f = await fixture(t, true);
  await apply(f.ctx, { settings_file: f.settingsFile });
  const report = await reportWithState(join(f.root, 'dsh-status.jsonl'), 'important-prompt-only');
  assert.equal(report.pending, true);
  assert.equal(f.wakes(), 0);
  await fs.writeFile(f.promptFile, '用户发言时最新的完整提示词');
  const user = { id: 'human-input', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '正常用户发言' }] };
  assert.equal(f.callbacks.has('agent/pre-step'), false);
  const handler = [...f.agentCallbacks.get('agent/pre-step')][0];
  const result = await handler({ agent: f.agent, turn: 2, step: 1, messages: [user], signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [user] }));
  assert.equal(result.messages.length, 2);
  assert.equal(result.messages[1].source.kind, importantPromptSource);
  assert.match(result.messages[1].content[0].text, /用户发言时最新的完整提示词/);
  assert.equal(f.wakes(), 0);
  const store = new ImportantPromptStore(f.settings.importantPrompt.stateFile);
  try { assert.equal(store.get({ host: 'dsh', sessionId: f.agent.session.id }).pending, true); }
  finally { store.close(); }
});

test('DSH entry honors disabling prompt refresh before the natural turn', async t => {
  const f = await fixture(t, true);
  await apply(f.ctx, { settings_file: f.settingsFile });
  await reportWithState(join(f.root, 'dsh-status.jsonl'), 'important-prompt-only');
  await fs.writeFile(f.settingsFile, JSON.stringify({ ...f.settings, importantPrompt: { ...f.settings.importantPrompt, enabled: false } }));
  const user = { id: 'human-input', role: 'user', source: { kind: 'user' } };
  assert.equal(f.callbacks.has('agent/pre-step'), false);
  const handler = [...f.agentCallbacks.get('agent/pre-step')][0];
  const result = await handler({ agent: f.agent, turn: 2, step: 1, messages: [user], signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [user] }));
  assert.equal(result.messages.length, 1);
});
