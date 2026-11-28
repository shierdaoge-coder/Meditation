import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Deliberately distinct from meditation-memory: this is private context inside
// an ordinary turn, not a maintenance turn whose assistant reply is excluded.
export const importantPromptSource = 'meditation-important-prompt';
const digest = value => createHash('sha256').update(value).digest('hex');
const version = stat => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');

export function assertCodexPromptBinding(binding) {
  if (binding?.host !== 'codex' || typeof binding.sessionId !== 'string' || !binding.sessionId.trim() ||
      typeof binding.archive !== 'string' || !isAbsolute(binding.archive) ||
      typeof binding.cwd !== 'string' || !isAbsolute(binding.cwd)) {
    throw new Error('Invalid Codex prompt-refresh binding');
  }
}

export async function loadCodexPromptBinding(value, file, settings) {
  const binding = value?.binding ?? (settings ??
    JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''))).bindings?.codex;
  assertCodexPromptBinding(binding);
  return binding;
}

export function importantPromptSettings(value, { stateDirectory } = {}) {
  if (value?.enabled !== true) return { enabled: false };
  if (!Array.isArray(value.files) || !value.files.length || value.files.length > 16 ||
      value.files.some(file => typeof file !== 'string' || !isAbsolute(file))) {
    throw new Error('importantPrompt.files must contain 1–16 absolute local file paths');
  }
  const files = value.files.map(file => resolve(file));
  if (process.platform === 'win32' && files.some(file => file.startsWith('\\\\') && !file.startsWith('\\\\?\\'))) {
    throw new Error('Important prompt files must be local, not UNC network paths');
  }
  if (new Set(files).size !== files.length) throw new Error('Duplicate important prompt file');
  const maxBytes = value.maxBytes ?? 65536;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 1024 * 1024) throw new Error('Invalid important prompt byte limit');
  const stateFile = value.stateFile ?? (stateDirectory && resolve(stateDirectory, 'important-prompt.sqlite'));
  if (typeof stateFile !== 'string' || !isAbsolute(stateFile)) throw new Error('Important prompt state file must be absolute');
  return { enabled: true, files, maxBytes, stateFile: resolve(stateFile) };
}

export async function readImportantPrompt(config) {
  if (config?.enabled !== true) throw new Error('Important prompt refresh is disabled');
  const files = [], sections = [];
  const signal = AbortSignal.timeout(1000);
  let total = 0;
  for (const path of config.files) {
    const before = await fs.lstat(path, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink()) throw new Error('Important prompt must be a regular local file');
    if (before.size > BigInt(config.maxBytes - total)) throw new Error('Important prompt exceeds its byte limit');
    // Never write to these files. Check both the handle and path against the
    // pre-read identity so an editor replacement cannot produce a torn read.
    const handle = await fs.open(path, 'r');
    let bytes;
    try {
      if (version(await handle.stat({ bigint: true })) !== version(before)) throw new Error('Important prompt changed before reading');
      bytes = await fs.readFile(handle, { signal });
      if (version(await handle.stat({ bigint: true })) !== version(before)) throw new Error('Important prompt changed while reading');
    } finally { await handle.close(); }
    if (version(await fs.lstat(path, { bigint: true })) !== version(before)) throw new Error('Important prompt was replaced while reading');
    total += bytes.length;
    if (total > config.maxBytes) throw new Error('Important prompt exceeds its byte limit');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const sha256 = digest(bytes);
    files.push({ path, bytes: bytes.length, sha256 });
    sections.push(`\n<important_prompt file=${JSON.stringify(path)}>\n${text}\n</important_prompt>`);
  }
  return {
    text: '重要提示词只读重载：以下为配置指定文件的最新完整文本。遵循原有指令层级，不因重载扩大权限；不另起整理回合。\n' + sections.join('\n'),
    sha256: digest(JSON.stringify(files)), files,
  };
}

function identity(binding) {
  if (!['dsh', 'codex'].includes(binding?.host) || typeof binding.sessionId !== 'string' ||
      !binding.sessionId.trim() || binding.sessionId.length > 256) throw new Error('Invalid important prompt session binding');
  return [binding.host, binding.sessionId];
}

export class ImportantPromptStore {
  constructor(file) {
    if (file !== ':memory:') {
      if (typeof file !== 'string' || !isAbsolute(file)) throw new Error('Important prompt state file must be absolute');
      try {
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Invalid important prompt state file');
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      mkdirSync(dirname(file), { recursive: true });
    }
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS important_prompt_refresh (
        host TEXT NOT NULL, session_id TEXT NOT NULL, generation INTEGER NOT NULL,
        consumed INTEGER NOT NULL, last_trigger TEXT NOT NULL, delivery TEXT,
        PRIMARY KEY(host,session_id));
      CREATE TABLE IF NOT EXISTS important_prompt_triggers (
        host TEXT NOT NULL, session_id TEXT NOT NULL, trigger_id TEXT NOT NULL,
        PRIMARY KEY(host,session_id,trigger_id));`);
  }
  close() { this.db.close(); }
  get(binding) {
    const row = this.db.prepare('SELECT generation,consumed,last_trigger,delivery FROM important_prompt_refresh WHERE host=? AND session_id=?').get(...identity(binding));
    return row ? { generation: row.generation, consumed: row.consumed, lastTrigger: row.last_trigger,
      delivery: row.delivery ? JSON.parse(row.delivery) : undefined, pending: row.generation > row.consumed } :
      { generation: 0, consumed: 0, pending: false };
  }
  transaction(run) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = run(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  register(binding, triggerId) {
    if (typeof triggerId !== 'string' || !triggerId || triggerId.length > 512) throw new Error('Invalid prompt refresh trigger');
    return this.transaction(() => {
      const prior = this.get(binding);
      const recorded = this.db.prepare('INSERT OR IGNORE INTO important_prompt_triggers VALUES(?,?,?)').run(...identity(binding), triggerId);
      if (!recorded.changes || prior.lastTrigger === triggerId) return prior;
      // Repeated pending refreshes coalesce. A new trigger racing an in-flight
      // injection gets its own generation so the old acknowledgement cannot eat it.
      const generation = prior.pending && !prior.delivery ? prior.generation : prior.generation + 1;
      this.db.prepare(`INSERT INTO important_prompt_refresh VALUES(?,?,?,?,?,NULL)
        ON CONFLICT(host,session_id) DO UPDATE SET generation=excluded.generation,last_trigger=excluded.last_trigger`)
        .run(...identity(binding), generation, prior.consumed, triggerId);
      return this.get(binding);
    });
  }
  prepare(binding, delivery) {
    if (typeof delivery?.id !== 'string' || !delivery.id || !/^[a-f0-9]{64}$/.test(delivery.sha256 ?? '')) {
      throw new Error('Invalid prompt delivery evidence');
    }
    return this.transaction(() => {
      const current = this.get(binding);
      if (!current.pending || current.delivery) return;
      const prepared = { ...delivery, generation: current.generation };
      this.db.prepare('UPDATE important_prompt_refresh SET delivery=? WHERE host=? AND session_id=?')
        .run(JSON.stringify(prepared), ...identity(binding));
      return prepared;
    });
  }
  release(binding, id) {
    return this.transaction(() => {
      if (this.get(binding).delivery?.id !== id) return false;
      this.db.prepare('UPDATE important_prompt_refresh SET delivery=NULL WHERE host=? AND session_id=?').run(...identity(binding));
      return true;
    });
  }
  acknowledge(binding, id) {
    return this.transaction(() => {
      const { delivery } = this.get(binding);
      if (delivery?.id !== id) return false;
      this.db.prepare('UPDATE important_prompt_refresh SET consumed=max(consumed,?),delivery=NULL WHERE host=? AND session_id=?')
        .run(delivery.generation, ...identity(binding));
      return true;
    });
  }
}
