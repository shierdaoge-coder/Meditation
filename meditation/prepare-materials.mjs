import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { isMemoryDate, isSkillFile, sha256 } from './memory-files.mjs';
import { readDialogue } from './read-dialogue.mjs';

const defaultMaxBytes = 64 * 1024;

function validateRequest(request) {
  const { source, memoryRoot, date, skills = ['skill-memory.md'], maxBytes = defaultMaxBytes } = request ?? {};
  if (source?.host !== 'dsh' && source?.host !== 'codex') throw new Error('source.host must be dsh or codex');
  for (const [name, value] of Object.entries({ sessionId: source.sessionId, archive: source.archive, memoryRoot })) {
    if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} must be a nonempty path or ID`);
  }
  if (!Number.isSafeInteger(source.after) || source.after < -1) throw new Error('source.after must be an integer of -1 or greater');
  if (!isMemoryDate(date)) throw new Error('date must be a valid YYYY-MM-DD calendar date');
  if (!Array.isArray(skills) || skills.some((skill) => !isSkillFile(skill))) {
    throw new Error('skills must contain skill-*.md filenames from memoryRoot');
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) throw new Error('maxBytes must be a positive integer');
  return { source, memoryRoot, date, skills: [...new Set(skills)], maxBytes };
}

async function readDocument(root, path, kind, optional = false) {
  try {
    const bytes = await readFile(resolve(root, path));
    return {
      path, kind, sha256: sha256(bytes),
      text: bytes.toString('utf8').replace(/^\uFEFF/, ''),
    };
  } catch (error) {
    if (optional && error.code === 'ENOENT') return { path, kind, sha256: null, text: '' };
    throw error;
  }
}

function outputBytes(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8') + 1;
}

export function readMaterialDocuments(root, date, skills = ['skill-memory.md'], memory) {
  return Promise.all([
    readDocument(root, `anchor-backups/anchor-${date}.md`, 'anchor', true),
    memory ?? readDocument(root, 'importantMemory.md', 'memory'),
    readDocument(root, 'trait.md', 'trait'),
    readDocument(root, 'memoryCheck-list.md', 'reference'),
    ...skills.map((file) => readDocument(root, file, 'skill')),
  ]);
}

export async function prepareMaterials(request, relativeTo = process.cwd()) {
  const { source, memoryRoot, date, skills, maxBytes } = validateRequest(request);
  const documentsRoot = resolve(relativeTo, memoryRoot);
  const [{ turns, completeThrough, incompleteTail }, documents] = await Promise.all([
    readDialogue({ ...source, archive: resolve(relativeTo, source.archive) }),
    readMaterialDocuments(documentsRoot, date, skills),
  ]);

  const base = {
    version: 1, date,
    source: { host: source.host, sessionId: source.sessionId, cursorUnit: source.host === 'dsh' ? 'sequence' : 'line' },
    documents,
  };
  const range = { after: source.after, through: completeThrough, completeThrough, hasMore: false, incompleteTail };
  let materials = { ...base, range, messages: [] };
  if (outputBytes(materials) > maxBytes) throw new Error(`Memory documents exceed the ${maxBytes}-byte material budget`);

  for (const [index, turn] of turns.entries()) {
    const hasMore = index + 1 < turns.length;
    const candidate = {
      ...base,
      range: { ...range, through: hasMore ? turn.through : completeThrough, hasMore },
      messages: [...materials.messages, ...turn.messages],
    };
    const candidateBytes = outputBytes(candidate);
    if (candidateBytes > maxBytes) {
      if (materials.messages.length === 0) {
        throw new Error(`First unarchived turn needs ${candidateBytes} bytes including the memory documents (budget ${maxBytes})`);
      }
      break;
    }
    materials = candidate;
  }
  return materials;
}

if (import.meta.main) {
  try {
    const [file] = process.argv.slice(2);
    if (process.argv.length !== 3) throw new Error('Usage: node prepare-materials.mjs <request.json>');
    const requestPath = resolve(file);
    const request = JSON.parse((await readFile(requestPath, 'utf8')).replace(/^\uFEFF/, ''));
    const material = await prepareMaterials(request, dirname(requestPath));
    process.stdout.write(`${JSON.stringify(material)}\n`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
