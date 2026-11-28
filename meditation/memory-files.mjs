import { createHash } from 'node:crypto';

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function isMemoryDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(date)) return false;
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
}

export function isSkillFile(file) {
  return typeof file === 'string' && /^skill-[^/\\:\r\n\0]+\.md$/iu.test(file);
}

export function documentKind(path, date) {
  if (path === `anchor-backups/anchor-${date}.md`) return 'anchor';
  if (path === 'importantMemory.md') return 'memory';
  if (path === 'trait.md') return 'trait';
  if (path === 'memoryCheck-list.md') return 'reference';
  if (isSkillFile(path)) return 'skill';
}
