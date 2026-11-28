import fs from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { readArchiveLines } from './read-dialogue.mjs';

export async function inspectBinding(host, file) {
  if (!isAbsolute(file ?? '') || !['codex', 'dsh'].includes(host)) throw new Error('Expected a host and an absolute session archive path');
  const archive = await fs.realpath(file);
  const before = await fs.stat(archive, { bigint: true });
  if (!before.isFile()) throw new Error('Expected a native session archive file');
  let binding;
  for await (const { text, line, terminated } of readArchiveLines(archive)) {
    if (!terminated) break;
    if (!text.trim()) continue;
    if (!binding) {
      const header = JSON.parse(text);
      if (host === 'codex' && header.type === 'session_meta' && header.payload?.id && isAbsolute(header.payload.cwd ?? '')) {
        binding = { host, sessionId: header.payload.id, archive, cwd: header.payload.cwd, after: line };
      } else if (host === 'dsh' && header.type === 'session' && header.version === 4 && header.id) {
        binding = { host, sessionId: header.id, archive, after: -1 };
      } else {
        throw new Error('The archive does not match the selected host');
      }
      continue;
    }
    if (host === 'dsh') {
      const row = JSON.parse(text);
      const seq = row.seq ?? row.event?.seq;
      if (!Number.isSafeInteger(seq) || seq <= binding.after) throw new Error('Invalid DSH sequence');
      binding.after = seq;
    } else if (/"type"\s*:\s*"(?:task_complete|turn_aborted)"/.test(text)) {
      const { type, payload } = JSON.parse(text);
      if (type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(payload?.type) &&
          typeof payload.turn_id === 'string' && (payload.thread_id == null || payload.thread_id === binding.sessionId) &&
          (payload.root_turn_id == null || payload.root_turn_id === payload.turn_id)) {
        binding.after = line;
        binding.checkpoint = { line, turn: payload.turn_id };
      }
    }
  }
  const after = await fs.stat(archive, { bigint: true });
  if (!binding || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs) {
    throw new Error('The native archive changed during inspection. Let the conversation settle and retry.');
  }
  const position = host === 'codex' ? Number(after.size) : binding.after;
  if (!Number.isSafeInteger(position)) throw new Error('The archive position is out of range');
  return { binding, networkRecovery: { [host + 'After']: position } };
}

if (import.meta.main) {
  try {
    const [host, archive] = process.argv.slice(2);
    if (process.argv.length !== 4) throw new Error('Usage: node inspect-binding.mjs codex|dsh <absolute-session-archive>');
    console.log(JSON.stringify(await inspectBinding(host, archive), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
