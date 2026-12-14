import fs from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const shellQuote = text => "'" + text.replaceAll("'", "'\\''") + "'";
export function windowsHookCommand(...paths) {
  // PowerShell passes the original Unicode paths straight to Node.
  return '& ' + paths.map(path => "'" + path.replaceAll("'", "''") + "'").join(' ');
}

export async function buildCodexImportantPromptEntry({ directory, nodePath, settingsFile,
  script = fileURLToPath(new URL('./important-prompt-codex.mjs', import.meta.url)) }) {
  for (const path of [directory, nodePath, settingsFile, script]) {
    if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Hook entry requires absolute local paths');
    if (/[\r\n"%!]/.test(path)) throw new Error('Unsupported command path characters');
  }
  for (const path of [nodePath, settingsFile, script]) if (!(await fs.stat(path)).isFile()) throw new Error('Hook entry input is not a file');
  directory = join(await fs.realpath(dirname(directory)), basename(directory));
  const relation = relative(await fs.realpath(import.meta.dirname), directory);
  if (!relation || (relation !== '..' && !relation.startsWith('..' + sep) && !isAbsolute(relation))) {
    throw new Error('Choose a new private marketplace directory outside the release source');
  }
  if (/[\r\n"%!]/.test(directory)) throw new Error('Unsupported command path characters');
  await fs.mkdir(directory);
  const plugin = join(directory, 'plugins', 'meditation-important-prompt');
  const hooks = join(plugin, 'hooks');
  await fs.mkdir(hooks, { recursive: true });
  await fs.mkdir(join(plugin, '.codex-plugin'), { recursive: true });
  await fs.mkdir(join(directory, '.agents', 'plugins'), { recursive: true });
  const json = value => JSON.stringify(value, null, 2) + '\n';
  const manifest = { name: 'meditation-important-prompt', version: '0.1.0',
    description: 'Important-prompt refresh and passive memory review for a bound Codex session',
    extensions: { 'com.openai': { hooks: './hooks/hooks.json' } } };
  const cmd = join(hooks, 'run-hook.cmd');
  const sh = join(hooks, 'run-hook.sh');
  await fs.writeFile(cmd, `@echo off\r\n@"${nodePath}" "${script}" "${settingsFile}"\r\n`, { flag: 'wx' });
  await fs.writeFile(sh, '#!/bin/sh\nexec ' + [nodePath, script, settingsFile].map(shellQuote).join(' ') + '\n', { flag: 'wx', mode: 0o700 });
  const command = { type: 'command', command: 'sh ' + shellQuote(sh), commandWindows: windowsHookCommand(cmd), timeout: 5 };
  const submit = { hooks: [{ ...command, additionalContextLimit: 0 }] };
  await fs.writeFile(join(hooks, 'hooks.json'), json({ hooks: { UserPromptSubmit: [submit], Stop: [{ hooks: [command] }] } }), { flag: 'wx' });
  await fs.writeFile(join(plugin, 'plugin.json'), json(manifest), { flag: 'wx' });
  await fs.writeFile(join(plugin, '.codex-plugin', 'plugin.json'), json(manifest), { flag: 'wx' });
  const marketplace = join(directory, '.agents', 'plugins', 'marketplace.json');
  await fs.writeFile(marketplace, json({ name: 'meditation-local', plugins: [{ name: manifest.name,
    source: { source: 'local', path: './plugins/' + manifest.name },
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' } }] }), { flag: 'wx' });
  return { directory, plugin, marketplace, hooks: join(hooks, 'hooks.json'), commandWindows: cmd,
    settingsFile, script, installed: false };
}

if (import.meta.main) {
  try {
    const [directory, nodePath, settingsFile] = process.argv.slice(2);
    if (!directory || !nodePath || !settingsFile || process.argv.length !== 5) throw new Error('Usage: node important-prompt-codex-entry.mjs <new-directory> <node-executable> <settings-file>');
    console.log(JSON.stringify(await buildCodexImportantPromptEntry({ directory: resolve(directory), nodePath: resolve(nodePath), settingsFile: resolve(settingsFile) })));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
