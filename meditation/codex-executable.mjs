import fs from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';

const missing = error => { if (error.code !== 'ENOENT') throw error; };

export async function requireCodexExecutable(configured) {
  if ((await fs.stat(configured).catch(missing))?.isFile()) return configured;
  const cache = join(homedir(), 'AppData', 'Local', 'OpenAI', 'Codex', 'bin');
  // Only follow replacement builds in Codex's own versioned desktop cache.
  if (process.platform === 'win32' && basename(configured).toLowerCase() === 'codex.exe' &&
      /^[a-f0-9]{16}$/i.test(basename(dirname(configured))) && !relative(cache, dirname(dirname(configured)))) {
    const candidates = [];
    for (const entry of await fs.readdir(cache, { withFileTypes: true }).catch(missing) ?? []) {
      if (!entry.isDirectory() || !/^[a-f0-9]{16}$/i.test(entry.name)) continue;
      const path = join(cache, entry.name, 'codex.exe');
      const file = await fs.lstat(path).catch(missing);
      if (file?.isFile()) candidates.push({ path, updated: file.mtimeMs });
    }
    candidates.sort((first, second) => second.updated - first.updated || first.path.localeCompare(second.path));
    if (candidates.length) return candidates[0].path;
  }
  throw new Error('Configured Codex executable is unavailable: ' + configured);
}
