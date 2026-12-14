import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { readArchiveCursor, readCodexMaintenanceTurns } from './apply-changes.mjs';
import { sha256 } from './memory-files.mjs';
import { importantPromptSettings, loadCodexPromptBinding } from './important-prompt.mjs';
import { networkRecoveryBinding, networkRecoveryEnabled } from './network-recovery.mjs';

export const project = import.meta.dirname;
export const readJson = async path => JSON.parse((await fs.readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
export const missing = error => { if (error.code !== 'ENOENT') throw error; };
export const today = timeZone => new Intl.DateTimeFormat('en-CA', {
  timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
}).format(new Date());

export async function exactDirectory(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Expected an absolute local directory');
  if (!(await fs.lstat(path)).isDirectory()) throw new Error('Expected a regular local directory');
  return fs.realpath(path);
}

async function nativeBinding(host, source, home) {
  if (source?.host !== host || typeof source.sessionId !== 'string' || !source.sessionId.trim() ||
      typeof source.archive !== 'string' || !isAbsolute(source.archive)) throw new Error('Invalid ' + host + ' session binding');
  const archive = await fs.realpath(source.archive);
  const archiveRoot = await fs.realpath(join(home, 'sessions'));
  const relation = relative(archiveRoot, archive);
  if (!relation || relation.startsWith('..') || isAbsolute(relation) || !archive.includes(source.sessionId) ||
      !(await fs.stat(archive)).isFile()) throw new Error('The selected archive is outside the configured host session directory');
  return { ...source, archive, ...(host === 'codex' && { cwd: await exactDirectory(source.cwd) }) };
}

export async function loadDailySettings(file, { host }) {
  if (!['dsh', 'codex'].includes(host) || typeof file !== 'string' || !isAbsolute(file)) {
    throw new Error('Expected a host and an absolute settings file');
  }
  const settings = await readJson(file);
  const meditationEnabled = settings.enabled === true && settings[host]?.enabled === true;
  const importantPrompt = importantPromptSettings(settings.importantPrompt, { stateDirectory: dirname(file) });
  const recoveryEnabled = networkRecoveryEnabled(settings, host);
  if (!meditationEnabled && !importantPrompt.enabled && !recoveryEnabled) return;
  const { idleMs, reserveTokens, capacityFraction, maxMaterialBytes, wakeTimeoutMs } = settings.policy ?? {};
  if (![idleMs, reserveTokens, maxMaterialBytes, wakeTimeoutMs].every(value => Number.isSafeInteger(value) && value > 0) ||
      !Number.isFinite(capacityFraction) || capacityFraction < 0 || capacityFraction > 1) {
    throw new Error('Invalid meditation policy');
  }
  if (settings.timeZone !== undefined) today(settings.timeZone);
  const defaults = { codex: process.env.CODEX_HOME || join(homedir(), '.codex'),
    dsh: process.env.DSH_HOME || join(homedir(), '.dsh') };
  const home = await exactDirectory(settings[host]?.home ?? defaults[host]);
  const promptBinding = host === 'codex' && importantPrompt.enabled
    ? await nativeBinding(host, await loadCodexPromptBinding(settings.importantPrompt, file, settings), home) : undefined;
  const source = settings.bindings?.[host]
    ? await nativeBinding(host, settings.bindings[host], home) : promptBinding;
  if (!source) throw new Error('Missing binding for ' + host);
  if (meditationEnabled && (!Number.isSafeInteger(source.after) || source.after < (host === 'codex' ? 1 : -1))) {
    throw new Error('Invalid initial memory cursor');
  }
  if (host === 'codex' && (meditationEnabled || recoveryEnabled)) {
    const { executable, model, effort, reviewMode = 'worker' } = settings.codex ?? {};
    if (meditationEnabled && !['worker', 'next-turn'].includes(reviewMode)) {
      throw new Error('Invalid Codex meditation review mode');
    }
    const workerEnabled = meditationEnabled && reviewMode === 'worker';
    if (((workerEnabled || recoveryEnabled) && !isAbsolute(executable ?? '')) ||
        (workerEnabled && (typeof model !== 'string' || !model || !['low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(effort)))) {
      throw new Error('Invalid Codex executable or memory worker settings');
    }
  }
  let networkRecovery = settings.networkRecovery;
  if (recoveryEnabled) {
    const position = networkRecovery[host + 'After'];
    networkRecoveryBinding(source, settings);
    if (!Number.isSafeInteger(position) || position < (host === 'codex' ? 1 : -1)) {
      throw new Error('Set the recovery activation position reported by inspect-binding.mjs');
    }
    if (host === 'codex') {
      const codexConnectionFile = networkRecovery.codexConnectionFile ?? codexDesktopConnectionFile(home);
      if (typeof codexConnectionFile !== 'string' || !isAbsolute(codexConnectionFile)) throw new Error('Invalid Codex connection file');
      networkRecovery = { ...networkRecovery, codexConnectionFile };
    }
  }
  const memoryRoot = meditationEnabled ? await exactDirectory(settings.memoryRoot) : undefined;
  return { ...settings, meditationEnabled, importantPrompt, networkRecovery, promptBinding,
    bindings: { home, memoryRoot, [host]: source },
    policy: { idleMs, reserveTokens, maxMaterialBytes, wakeTimeoutMs, capacityFraction, oncePerDate: true } };
}

export function codexDesktopConnectionFile(home) {
  return join(home, 'meditation-network-host', 'connection.json');
}

export async function sourceAtCursor(source, memoryRoot) {
  const cursor = await readArchiveCursor({ ...source, memoryRoot });
  const maintenanceTurns = source.host === 'codex' ? await readCodexMaintenanceTurns({ memoryRoot, sessionId: source.sessionId }) : undefined;
  return { ...source, after: cursor ?? source.after, maintenanceTurns };
}

export async function backupMemory(memoryRoot, stateDir, date) {
  const backup = join(stateDir, 'before-memory');
  await exactDirectory(join(memoryRoot, 'anchor-backups'));
  await fs.mkdir(join(backup, 'anchor-backups'), { recursive: true });
  const hashes = {};
  for (const name of ['importantMemory.md', 'trait.md', 'memoryCheck-list.md', 'skill-memory.md',
    'memoryDeletionLog.md', 'anchor-backups/anchor-' + date + '.md']) {
    const existing = await fs.lstat(join(memoryRoot, name)).catch(missing);
    if (!existing) {
      if (!name.startsWith('anchor-backups/') && name !== 'memoryDeletionLog.md') throw new Error('A required memory file is missing');
      hashes[name] = null;
      continue;
    }
    if (!existing.isFile() || existing.isSymbolicLink()) throw new Error('Refusing a nonregular memory file');
    const contents = await fs.readFile(join(memoryRoot, name));
    await fs.writeFile(join(backup, name), contents, { flag: 'wx' });
    hashes[name] = sha256(contents);
    if (sha256(await fs.readFile(join(memoryRoot, name))) !== hashes[name]) throw new Error('Memory changed during backup');
  }
  await fs.writeFile(join(backup, 'SHA256.json'), JSON.stringify(hashes, null, 2) + '\n', { flag: 'wx' });
  return backup;
}
