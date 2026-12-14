import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { ImportantPromptStore } from './important-prompt.mjs';
import { buildCodexImportantPromptEntry } from './important-prompt-codex-entry.mjs';
import { buildDsh } from './build-dsh.mjs';

const script = fileURLToPath(new URL('./important-prompt-codex.mjs', import.meta.url));
const daily = fileURLToPath(new URL('./codex-daily.mjs', import.meta.url));
async function fixture(t) {
  const parent = await fs.realpath(tmpdir());
  const root = await fs.mkdtemp(join(parent, 'meditation-hook-protocol-'));
  assert.equal(dirname(await fs.realpath(root)), parent);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}
const invoke = (file, input) => {
  const result = spawnSync(process.execPath, [script, file], { input: JSON.stringify(input), encoding: 'utf8', timeout: 4500 });
  assert.equal(result.status, 0, String(result.error ?? result.stderr));
  return JSON.parse(result.stdout);
};

test('Codex hook CLI uses an explicit external settings path and fails open when disabled or unreadable', async t => {
  const root = await fixture(t);
  const file = join(root, 'external-settings.json');
  await fs.writeFile(file, JSON.stringify({ importantPrompt: { enabled: false } }));
  assert.deepEqual(invoke(file, {}), {});
  assert.deepEqual(invoke(join(root, 'missing.json'), {}), {});
  await assert.rejects(fs.stat(join(root, 'important-prompt.sqlite')), { code: 'ENOENT' });
});

test('Codex prompt-only CLI and hook use the same binding and consume only a persisted receipt', async t => {
  const root = await fixture(t);
  await fs.mkdir(join(root, 'sessions'));
  const archive = join(root, 'sessions', 'rollout-hook-fixture.jsonl');
  const promptFile = join(root, 'prompt.md');
  const stateFile = join(root, 'state.sqlite');
  const settingsFile = join(root, 'daily', 'settings.json');
  const binding = { host: 'codex', sessionId: 'hook-fixture', archive, cwd: root };
  const start = { type: 'event_msg', payload: { type: 'task_started', turn_id: 'ordinary', turn_attribution: { turn_trigger: 'composer' } } };
  const rows = [
    { type: 'session_meta', payload: { id: binding.sessionId } },
    { type: 'turn_context', payload: { model: 'fixture', effort: 'low' } },
    { type: 'event_msg', payload: { type: 'token_count', info: { model_context_window: 100000,
      last_token_usage: { input_tokens: 90000, output_tokens: 20, total_tokens: 90020 } } } },
    { type: 'event_msg', timestamp: '2026-11-20T00:00:00Z', payload: { type: 'task_complete', turn_id: 'prior' } },
  ];
  await fs.writeFile(archive, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  await fs.writeFile(promptFile, '隔离 CLI 最新全文 🐉');
  await fs.mkdir(dirname(settingsFile));
  await fs.writeFile(settingsFile, JSON.stringify({ enabled: false, codex: { home: root },
    importantPrompt: { enabled: true, files: [promptFile], stateFile, binding },
    policy: { idleMs: 1000, capacityFraction: 0.15, reserveTokens: 1000, maxMaterialBytes: 64000, wakeTimeoutMs: 1000 },
  }));
  const tick = spawnSync(process.execPath, [daily, '--tick', settingsFile], { encoding: 'utf8', timeout: 4500 });
  assert.equal(tick.status, 0, String(tick.error ?? tick.stderr));
  const registration = JSON.parse(tick.stdout);
  assert.equal(registration.state, 'important-prompt-only');
  assert.equal(registration.pending, true);
  await fs.appendFile(archive, JSON.stringify(start) + '\n');
  const event = { hook_event_name: 'UserPromptSubmit', session_id: binding.sessionId, turn_id: 'ordinary', cwd: root, transcript_path: archive };
  const entry = await buildCodexImportantPromptEntry({ directory: join(root, "fixture owner's catalog"),
    nodePath: process.execPath, settingsFile });
  const definitions = JSON.parse(await fs.readFile(entry.hooks, 'utf8')).hooks;
  function invokeEntry(input) {
    if (process.platform !== 'win32') return invoke(settingsFile, input);
    const powerShell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const command = definitions[input.hook_event_name][0].hooks[0].commandWindows;
    const run = spawnSync(powerShell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
      input: JSON.stringify(input), encoding: 'utf8', timeout: 4500, windowsHide: true,
    });
    assert.equal(run.status, 0, String(run.error ?? run.stderr));
    return JSON.parse(run.stdout);
  }
  const output = invokeEntry(event);
  assert.match(output.hookSpecificOutput.additionalContext, /隔离 CLI 最新全文 🐉/);
  let store = new ImportantPromptStore(stateFile);
  assert.equal(store.get(binding).pending, true); store.close();
  const proof = { type: 'response_item', payload: { type: 'message', role: 'developer',
    content: [{ type: 'input_text', text: output.hookSpecificOutput.additionalContext }],
    internal_chat_message_metadata_passthrough: { turn_id: 'ordinary', content_item_kinds: ['hooks.additional_context'],
      content_item_metadata: [{ provenance: { type: 'harness', hook: true } }] } } };
  await fs.appendFile(archive, JSON.stringify(proof) + '\n');
  assert.deepEqual(invokeEntry({ ...event, hook_event_name: 'Stop' }), {});
  store = new ImportantPromptStore(stateFile);
  assert.equal(store.get(binding).pending, false); store.close();
});

test('Codex independent entry pins absolute executable/script/settings and never installs itself', async t => {
  const root = await fixture(t);
  const settingsFile = join(root, 'settings.json');
  await fs.writeFile(settingsFile, JSON.stringify({ importantPrompt: { enabled: false } }));
  const entry = await buildCodexImportantPromptEntry({ directory: join(root, 'catalog'), nodePath: process.execPath, settingsFile });
  assert.equal(entry.installed, false);
  const hooks = JSON.parse(await fs.readFile(entry.hooks, 'utf8'));
  assert.deepEqual(Object.keys(hooks.hooks).sort(), ['Stop', 'UserPromptSubmit']);
  assert.equal(hooks.hooks.UserPromptSubmit[0].hooks[0].additionalContextLimit, 0, 'Disable native context spilling: send the complete files in the original request');
  const command = await fs.readFile(entry.commandWindows, 'utf8');
  assert.ok(command.includes('"' + settingsFile + '"'));
  assert.ok(command.includes('"' + script + '"'));
  assert.ok(command.includes('"' + process.execPath + '"'));
  const manifest = JSON.parse(await fs.readFile(join(entry.plugin, 'plugin.json'), 'utf8'));
  assert.equal(manifest.extensions['com.openai'].hooks, './hooks/hooks.json');
  await assert.rejects(buildCodexImportantPromptEntry({ directory: entry.directory, nodePath: process.execPath, settingsFile }), { code: 'EEXIST' });
});

test('the generated DSH package contains its runtime modules', async t => {
  const root = await fixture(t);
  const settingsFile = join(root, 'dsh-settings.json');
  const directory = join(root, 'package');
  await fs.writeFile(settingsFile, JSON.stringify({ bindings: { dsh: { sessionId: 'test-session' } } }));
  await buildDsh({ directory, settingsFile });
  const manifest = JSON.parse(await fs.readFile(join(directory, 'package.json'), 'utf8'));
  for (const name of ['important-prompt.mjs', 'important-prompt-dsh.mjs', 'read-dialogue.mjs',
    'prepare-materials.mjs', 'apply-changes.mjs', 'maintenance-origin.mjs']) {
    assert.ok(manifest.files.includes(name), 'Missing published runtime module: ' + name);
    assert.ok((await fs.stat(join(directory, name))).isFile());
  }
});
