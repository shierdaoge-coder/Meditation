import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { startSharedCodexAppServer } from './codex-app-server.mjs';
import { startCodexDesktopRelay, launchCodexDesktop } from './codex-desktop-window.mjs';
import { requireCodexExecutable } from './codex-executable.mjs';
import { checkCodexRecoveryHost } from './codex-network-recovery.mjs';
import { codexDesktopConnectionFile, loadDailySettings } from './daily-settings.mjs';
import { networkRecoveryEnabled } from './network-recovery.mjs';

const execute = promisify(execFile);

async function waitFor(probe, message, signal) {
  const deadline = Date.now() + 30_000;
  do {
    signal.throwIfAborted();
    if (await probe()) return;
    await delay(100, undefined, { signal });
  } while (Date.now() < deadline);
  throw new Error(message);
}

function windowsTool(name, args) {
  return execute(join(process.env.SystemRoot, 'System32', name), args, { windowsHide: true, timeout: 4000 });
}

async function desktopRunning() {
  const { stdout } = await windowsTool('tasklist.exe', ['/FI', 'IMAGENAME eq ChatGPT.exe', '/FO', 'CSV', '/NH']);
  return /^"ChatGPT\.exe",/im.test(stdout);
}

async function secureHostDirectory(directory) {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  if (relative(directory, await fs.realpath(directory))) throw new Error('Unexpected Codex host directory');
  const { stdout } = await windowsTool('whoami.exe', ['/user', '/fo', 'csv', '/nh']);
  const sid = stdout.match(/"((?:S-1-\d+)(?:-\d+)+)"/)?.[1];
  if (!sid) throw new Error('Could not identify the current desktop user');
  await windowsTool('icacls.exe', [directory, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`]);
}

async function run(file, record) {
  if (process.platform !== 'win32') throw new Error('The desktop launcher requires Windows');
  const config = await loadDailySettings(file, { host: 'codex' });
  if (!networkRecoveryEnabled(config, 'codex')) throw new Error('Codex network recovery is disabled');
  if (await desktopRunning()) return record('desktop-already-open');
  const { home, codex: source } = config.bindings;
  const executable = await requireCodexExecutable(config.codex.executable);
  const connectionFile = codexDesktopConnectionFile(home);
  const directory = dirname(connectionFile);
  if (relative(connectionFile, config.networkRecovery.codexConnectionFile)) throw new Error('The launcher needs the default connection file');
  await secureHostDirectory(directory);
  const guard = new DatabaseSync(join(directory, 'desktop-lease.sqlite'));
  let host, relay, published = false;
  const shutdown = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.once(signal, () => shutdown.abort());
  try {
    guard.exec('BEGIN EXCLUSIVE');
    if (await desktopRunning()) return await record('desktop-already-open');
    const env = { ...process.env, CODEX_HOME: home };
    host = await startSharedCodexAppServer({ executable, cwd: source.cwd, env,
      options: ['--enable', 'code_mode_host', '--enable', 'prefer_mxc'] });
    let hostExited = false;
    void host.stopped.then(() => { hostExited = true; });
    relay = await startCodexDesktopRelay(host.connection);
    await launchCodexDesktop({ url: relay.url, cwd: source.cwd, threadId: source.sessionId, env });
    await waitFor(() => relay.connected() > 0, 'The Codex desktop did not connect to the shared host', shutdown.signal);
    const connection = { ...host.connection, ownerPid: process.pid };
    const temporary = join(directory, 'connection-' + process.pid + '.json');
    try {
      await fs.writeFile(temporary, JSON.stringify(connection), { flag: 'wx', mode: 0o600 });
      await fs.rename(temporary, connectionFile);
    } finally {
      await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    published = true;
    await waitFor(async () => {
      const state = await checkCodexRecoveryHost(config, source);
      return state.state === 'host-ready';
    }, 'The bound Codex session did not open on the shared host', shutdown.signal);
    await record('host-ready');
    let connectedAt = Date.now();
    while (!shutdown.signal.aborted) {
      await delay(1000);
      if (hostExited) throw new Error('The shared App Server exited');
      if (relay.connected()) connectedAt = Date.now();
      if (Date.now() - connectedAt > 15_000) break;
    }
    await record('host-stopped');
  } finally {
    try {
      if (published) await fs.unlink(connectionFile);
    } finally {
      try { await relay?.close(); }
      finally {
        try { await host?.close(); }
        finally { guard.close(); }
      }
    }
  }
}

if (import.meta.main) {
  const file = process.argv[2] && resolve(process.argv[2]);
  const record = (state, reason) => fs.appendFile(join(dirname(file), 'codex-shared-desktop-status.jsonl'),
    JSON.stringify({ at: new Date().toISOString(), state, reason }) + '\n');
  try {
    if (!file || process.argv.length !== 3) throw new Error('Usage: node codex-shared-desktop.mjs <settings-file>');
    await run(file, record);
  } catch (error) {
    // Neither the relay route nor the App Server bearer token belongs in logs.
    if (file) await record('error', error.code ?? String(error.message).split(/\r?\n/, 1)[0]).catch(() => {});
    else console.error(error.message);
    process.exitCode = 1;
  }
}
