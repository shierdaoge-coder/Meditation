import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { prepareMaterials } from './prepare-materials.mjs';

const date = '2026-11-17';
const note = '\uFEFF# 重要记忆\n- 测试偏好\n';
const blocks = (line) => [{ type: 'text', text: line }];
const dsh = (seq, type, data) => ({ seq, type, data });
const codex = (type, fields = {}) => ({ type: 'event_msg', payload: { type, ...fields } });

function jsonl(rows) {
  return `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`;
}

async function fixture(t, host, rows, { compressed = false, tail = '' } = {}) {
  const tempRoot = await realpath(tmpdir());
  const directory = await mkdtemp(join(tempRoot, 'meditation-materials-'));
  assert.equal(dirname(await realpath(directory)), tempRoot);
  t.after(() => rm(directory, { recursive: true, force: true }));
  const sessionId = `${host}-fixture`;
  const archive = join(directory, compressed ? 'sample.jsonl.zstd' : 'sample.jsonl');
  const header = host === 'dsh' ? { type: 'session', version: 4, id: sessionId } : { type: 'session_meta', payload: { id: sessionId } };
  const text = jsonl([header, ...rows]) + tail;
  const journal = compressed
    ? Buffer.concat([zstdCompressSync(Buffer.from(jsonl([header]))), zstdCompressSync(Buffer.from(jsonl(rows) + tail))])
    : text;
  const memoryRoot = join(directory, 'memory');
  await mkdir(join(memoryRoot, 'anchor-backups'), { recursive: true });
  await Promise.all([
    writeFile(archive, journal),
    writeFile(join(memoryRoot, 'importantMemory.md'), note),
    writeFile(join(memoryRoot, 'trait.md'), '# Trait\n'),
    writeFile(join(memoryRoot, 'memoryCheck-list.md'), '# 检查单\n'),
    writeFile(join(memoryRoot, 'skill-memory.md'), '# Skill\n'),
  ]);
  return { directory, request: { source: { host, sessionId, archive, after: -1 }, memoryRoot, date } };
}

test('DSH uses native sequence positions and ignores injected user text and reasoning', async (t) => {
  const { request } = await fixture(t, 'dsh', [
    dsh(0, 'turn/start', { turn: 1 }),
    dsh(1, 'user/message', { source: { kind: 'user' }, content: blocks('我喜欢下雨。') }),
    dsh(2, 'user/message', { source: { kind: 'time-context' }, content: blocks('injected time') }),
    dsh(3, 'user/message', { source: { kind: 'bridge-history' }, content: blocks('synced copy') }),
    dsh(4, 'assistant/message', { turn: 1, message: {
      role: 'assistant', source: { kind: 'model' }, content: [{ type: 'reasoning', text: 'hidden' }, ...blocks('我记下了。')],
    } }),
    dsh(5, 'turn/end', { turn: 1 }),
    dsh(6, 'turn/start', { turn: 2 }),
    dsh(7, 'user/message', { source: { kind: 'schedule' }, content: blocks('scheduled prompt') }),
    dsh(8, 'assistant/message', { turn: 2, message: { role: 'assistant', source: { kind: 'model' }, content: blocks('定时任务完成。') } }),
    dsh(9, 'turn/end', { turn: 2 }),
    dsh(10, 'turn/start', { turn: 3 }),
    dsh(11, 'user/message', { source: { kind: 'user' }, content: blocks('active turn') }),
  ], { compressed: true });

  const material = await prepareMaterials(request);
  assert.equal(material.source.cursorUnit, 'sequence');
  assert.deepEqual(material.range, { after: -1, through: 9, completeThrough: 9, hasMore: false, incompleteTail: true });
  assert.deepEqual(material.messages.map(({ at, role, text }) => [at, role, text]), [
    [1, 'user', '我喜欢下雨。'], [4, 'assistant', '我记下了。'], [8, 'assistant', '定时任务完成。'],
  ]);
  assert.deepEqual(material.documents[0], { path: `anchor-backups/anchor-${date}.md`, kind: 'anchor', sha256: null, text: '' });
  assert.equal(material.documents[1].sha256, createHash('sha256').update(note).digest('hex'));
  assert.equal(material.documents[1].text, note.slice(1));
  assert.equal(await readFile(join(request.memoryRoot, 'importantMemory.md'), 'utf8'), note);

  await writeFile(join(request.memoryRoot, material.documents[0].path), '# 已有日记\n');
  await writeFile(join(request.memoryRoot, 'skill-写作.md'), '# 相关 skill\n');
  const withAnchor = await prepareMaterials({ ...request, skills: ['skill-memory.md', 'skill-写作.md', 'skill-写作.md'] });
  assert.equal(withAnchor.documents[0].text, '# 已有日记\n');
  assert.deepEqual(withAnchor.documents.filter(({ kind }) => kind === 'skill').map(({ path }) => path), ['skill-memory.md', 'skill-写作.md']);
});

test('Codex uses authoritative dialogue events, keeps line positions, and accepts older dialogue events', async (t) => {
  const { request, directory } = await fixture(t, 'codex', [
    codex('task_started', { turn_id: 'a' }),
    { type: 'response_item', payload: { type: 'message', role: 'user', content: blocks('environment context') } },
    codex('user_message', { message: '真实问题' }),
    codex('item_completed', { turn_id: 'a', item: { type: 'UserMessage', content: blocks('真实问题') } }),
    codex('item_completed', { turn_id: 'a', item: { type: 'Reasoning', content: blocks('hidden') } }),
    codex('item_completed', { turn_id: 'a', item: { type: 'AgentMessage', phase: 'analysis', content: blocks('hidden') } }),
    codex('item_completed', { turn_id: 'a', item: { type: 'AgentMessage', phase: 'final_answer', content: [{ type: 'Text', text: '真实回答' }] } }),
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: blocks('真实回答') } },
    codex('task_complete', { turn_id: 'a' }),
    codex('task_started', { turn_id: 'b' }),
    codex('user_message', { message: '旧格式真实问题' }),
    codex('agent_message', { message: '旧格式真实回答' }),
    codex('turn_aborted', { turn_id: 'b' }),
  ], { tail: '{"timestamp":' });

  const material = await prepareMaterials(request);
  assert.deepEqual(material.range, { after: -1, through: 14, completeThrough: 14, hasMore: false, incompleteTail: true });
  assert.deepEqual(material.messages.map(({ at, text }) => [at, text]), [
    [5, '真实问题'], [8, '真实回答'], [12, '旧格式真实问题'], [13, '旧格式真实回答'],
  ]);
  const partialTurn = await prepareMaterials({ ...request, source: { ...request.source, after: 5 } });
  assert.deepEqual(partialTurn.messages.map(({ at }) => at), [8, 12, 13]);

  await writeFile(join(directory, 'request.json'), JSON.stringify({
    ...request, memoryRoot: 'memory', source: { ...request.source, archive: basename(request.source.archive) },
  }));
  const cli = fileURLToPath(new URL('./prepare-materials.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, join(directory, 'request.json')], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${JSON.stringify(material)}\n`);
});

test('Codex excludes a verified maintenance prompt and plan while preserving unrelated user input', async (t) => {
  const prompt = '合成的整理请求';
  const item = (turnId, type, text) => codex('item_completed', { turn_id: turnId, item: { type, content: blocks(text) } });
  const { request } = await fixture(t, 'codex', [
    codex('task_started', { turn_id: 'maintenance' }),
    codex('user_message', { message: prompt }),
    item('maintenance', 'UserMessage', prompt),
    item('maintenance', 'UserMessage', '作者补充的问题'),
    item('maintenance', 'AgentMessage', '合成的修改清单'),
    codex('task_complete', { turn_id: 'maintenance' }),
    codex('task_started', { turn_id: 'ordinary' }),
    item('ordinary', 'UserMessage', prompt),
    item('ordinary', 'AgentMessage', '普通回答'),
    codex('task_complete', { turn_id: 'ordinary' }),
  ]);
  const marker = { turnId: 'maintenance', promptSha256: createHash('sha256').update(prompt).digest('hex') };
  const source = { ...request.source, maintenanceTurns: [marker] };
  const material = await prepareMaterials({ ...request, source });
  const expected = [[5, '作者补充的问题'], [9, prompt], [10, '普通回答']];
  assert.deepEqual(material.messages.map(({ at, text }) => [at, text]), expected);
  assert.equal(material.range.through, 11);
  const partial = await prepareMaterials({ ...request, source: { ...source, after: 4 } });
  assert.deepEqual(partial.messages, material.messages);
  await assert.rejects(prepareMaterials({ ...request, source: { ...source, maintenanceTurns: [marker, marker] } }), /Invalid Codex maintenance turn marker/);
  const mismatched = [{ ...marker, promptSha256: '0'.repeat(64) }];
  await assert.rejects(prepareMaterials({ ...request, source: { ...source, maintenanceTurns: mismatched } }), /does not match archived turn/);
});

test('material byte limit preserves complete turns and a precise continuation cursor', async (t) => {
  const rows = [1, 2].flatMap((turn) => [
    dsh((turn - 1) * 3, 'turn/start', { turn }),
    dsh((turn - 1) * 3 + 1, 'user/message', { source: { kind: 'user' }, content: blocks(`第${turn}轮${'雨'.repeat(300)}`) }),
    dsh((turn - 1) * 3 + 2, 'turn/end', { turn }),
  ]);
  const { request } = await fixture(t, 'dsh', rows);
  const full = await prepareMaterials(request);
  const firstOnly = {
    ...full, range: { ...full.range, through: 2, hasMore: true }, messages: full.messages.slice(0, 1),
  };
  const maxBytes = Buffer.byteLength(JSON.stringify(firstOnly), 'utf8') + 1;
  const partial = await prepareMaterials({ ...request, maxBytes });
  assert.deepEqual(partial, firstOnly);
  const next = await prepareMaterials({ ...request, source: { ...request.source, after: partial.range.through } });
  assert.deepEqual([...partial.messages, ...next.messages], full.messages);
  assert.equal(next.range.through, 5);
  await assert.rejects(prepareMaterials({ ...request, maxBytes: maxBytes - 1 }), /First unarchived turn needs/);
});

test('Codex preserves interrupted user text until the next actual turn ending', async (t) => {
  const { request } = await fixture(t, 'codex', [
    codex('task_started', { turn_id: 'prior' }),
    codex('user_message', { message: '已完成回合' }),
    codex('task_complete', { turn_id: 'prior' }),
    codex('task_started', { turn_id: 'interrupted' }),
    codex('user_message', { message: '中断前的用户正文' }),
    codex('item_completed', { turn_id: 'interrupted', item: { type: 'UserMessage', content: blocks('中断前的用户正文') } }),
    codex('agent_message', { message: '中断前的未完成回复' }),
    codex('task_started', { turn_id: 'startup' }),
    { type: 'response_item', payload: { type: 'message', role: 'developer', content: blocks('internal') } },
    codex('task_started', { turn_id: 'resumed' }),
    codex('user_message', { message: '恢复后的用户正文' }),
    codex('agent_message', { message: '恢复后的回复' }),
  ]);
  const stillOpen = await prepareMaterials(request);
  assert.equal(stillOpen.range.through, 4);
  assert.equal(stillOpen.range.incompleteTail, true);
  assert.deepEqual(stillOpen.messages.map(({ at }) => at), [3]);

  await writeFile(request.source.archive, await readFile(request.source.archive, 'utf8') + jsonl([
    codex('task_complete', { turn_id: 'resumed' }),
    codex('task_started', { turn_id: 'active' }),
    codex('user_message', { message: '正在写入的回合' }),
  ]));
  const full = await prepareMaterials(request);
  assert.deepEqual(full.range, { after: -1, through: 14, completeThrough: 14, hasMore: false, incompleteTail: true });
  assert.deepEqual(full.messages.map(({ at, turn, role, interrupted }) => [at, turn, role, interrupted]), [
    [3, 'prior', 'user', undefined],
    [7, 'interrupted', 'user', true],
    [12, 'resumed', 'user', undefined],
    [13, 'resumed', 'assistant', undefined],
  ]);

  const firstPage = {
    ...full, range: { ...full.range, through: 4, hasMore: true }, messages: full.messages.slice(0, 1),
  };
  const maxBytes = Buffer.byteLength(JSON.stringify(firstPage)) + 1;
  assert.deepEqual(await prepareMaterials({ ...request, maxBytes }), firstPage);
  const rest = await prepareMaterials({ ...request, source: {
    ...request.source, after: firstPage.range.through, checkpoint: { line: 4, turn: 'prior' },
  } });
  assert.deepEqual(rest.messages, full.messages.slice(1));
});

test('Codex can start after an identified completed turn in a long-lived archive', async (t) => {
  const { request } = await fixture(t, 'codex', [
    codex('task_started', { turn_id: 'checkpoint' }),
    codex('task_started', { turn_id: 'checkpoint' }),
    codex('task_complete', { turn_id: 'checkpoint' }),
    codex('task_started', { turn_id: 'next' }),
    codex('user_message', { message: 'increment' }),
    codex('task_complete', { turn_id: 'next' }),
  ]);
  await assert.rejects(prepareMaterials(request), /Invalid turn start/);

  const checkpoint = { line: 4, turn: 'checkpoint' };
  const source = { ...request.source, after: checkpoint.line, checkpoint };
  const material = await prepareMaterials({ ...request, source });
  assert.equal(material.range.through, 7);
  assert.deepEqual(material.messages.map(({ at, text }) => [at, text]), [[6, 'increment']]);

  await assert.rejects(prepareMaterials({ ...request, source: { ...source, checkpoint: { ...checkpoint, turn: 'other' } } }), /checkpoint does not match/);
  await writeFile(source.archive, `${await readFile(source.archive, 'utf8')}{\n`);
  await assert.rejects(prepareMaterials({ ...request, source }), /Invalid codex archive record at line 8/);
});

test('rejects mismatched sessions, invalid cursors, and corrupt complete records', async (t) => {
  const { request } = await fixture(t, 'dsh', [dsh(0, 'turn/start', { turn: 1 }), dsh(1, 'turn/end', { turn: 1 })]);
  await assert.rejects(prepareMaterials({ ...request, source: { ...request.source, sessionId: 'other' } }), /Archive does not match/);
  await assert.rejects(prepareMaterials({ ...request, source: { ...request.source, after: 2 } }), /Cursor 2 exceeds/);
  await assert.rejects(prepareMaterials({ ...request, skills: ['../trait.md'] }), /skills must contain/);
  await writeFile(request.source.archive, `${await readFile(request.source.archive, 'utf8')}{\n`);
  await assert.rejects(prepareMaterials(request), /Invalid dsh archive record/);
});
