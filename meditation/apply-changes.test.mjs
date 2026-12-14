import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  applyChanges, beginWakeDispatch, claimReviewDelivery, readArchiveCursor, readPendingReview, recoverMemoryWrites,
  registerPendingReview, reserveWake, submitReviewPlan,
} from './apply-changes.mjs';
import { runAutomaticMeditation } from './automatic-meditation.mjs';
import { prepareMaterials, readMaterialDocuments } from './prepare-materials.mjs';

const date = '2026-11-17';
const anchor = `anchor-backups/anchor-${date}.md`;
const oldMemory = '\uFEFF# 重要记忆\r\n\r\n- 卡片用长句\r\n- 演示待验收\r\n- 保留的记忆\r\n';
const plan = { changes: [
  { path: anchor, op: 'append', text: '# 2026-11-17 记忆锚点\n\n- 演示已验收。' },
  { path: 'importantMemory.md', op: 'replace', old: '\n- 卡片用长句', text: '\n- 卡片用短句' },
  { path: 'importantMemory.md', op: 'remove', old: '- 演示待验收\n', reason: '作者确认演示已通过' },
  { path: 'trait.md', op: 'append', text: '- 优先保留清晰的验证证据。' },
  { path: 'skill-memory.md', op: 'replace', old: '- 旧操作说明', text: '- 新操作说明' },
] };

async function fixture(t) {
  const temporary = await fs.realpath(tmpdir());
  const memoryRoot = await fs.mkdtemp(join(temporary, 'meditation-writes-'));
  assert.equal(dirname(await fs.realpath(memoryRoot)), temporary);
  t.after(() => fs.rm(memoryRoot, { recursive: true, force: true }));
  const archive = join(memoryRoot, 'archive.jsonl');
  const sessionId = 'session-fixture';
  const rows = [
    { type: 'session', version: 4, id: sessionId },
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: '卡片改用短句，演示也验收通过了。' }] } },
    { seq: 2, type: 'turn/end', data: { turn: 1 } },
  ];
  await Promise.all([
    fs.writeFile(archive, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`),
    fs.writeFile(join(memoryRoot, 'importantMemory.md'), oldMemory),
    fs.writeFile(join(memoryRoot, 'trait.md'), '# Trait\n'),
    fs.writeFile(join(memoryRoot, 'skill-memory.md'), '# Skill\n- 旧操作说明\n'),
    fs.writeFile(join(memoryRoot, 'memoryCheck-list.md'), '# 检查单\n'),
  ]);
  const source = { host: 'dsh', sessionId, archive, after: -1 };
  const materials = await prepareMaterials({ memoryRoot, date, source });
  return { memoryRoot, materials, plan, source };
}

function ledger(root) {
  const db = new DatabaseSync(join(root, '.meditation', 'ledger.sqlite'), { readOnly: true });
  try {
    return {
      cursor: db.prepare('SELECT position FROM cursors').get()?.position,
      pending: db.prepare('SELECT count(*) AS count FROM pending').get().count,
      receipts: db.prepare('SELECT count(*) AS count FROM receipts').get().count,
    };
  } finally { db.close(); }
}

function asCodex(materials, sessionId) {
  return { ...materials, source: { host: 'codex', sessionId, cursorUnit: 'line' } };
}

test('applies fixed edits with exact writing order, preserves BOM and CRLF, and replays once', async (t) => {
  const input = await fixture(t);
  const { memoryRoot } = input;
  const source = { memoryRoot, ...input.materials.source };
  assert.equal(await readArchiveCursor(source), null);
  const receipt = await applyChanges(input);
  assert.equal(receipt.through, 2);
  assert.equal(receipt.removals, 1);
  assert.deepEqual(receipt.files, [anchor, 'importantMemory.md', 'trait.md', 'skill-memory.md', 'memoryDeletionLog.md']);
  assert.deepEqual(ledger(memoryRoot), { cursor: 2, pending: 0, receipts: 1 });
  assert.equal(await readArchiveCursor(source), 2);
  assert.equal(await fs.readFile(join(memoryRoot, 'importantMemory.md'), 'utf8'), '\uFEFF# 重要记忆\r\n\r\n- 卡片用短句\r\n- 保留的记忆\r\n');
  assert.equal(await fs.readFile(join(memoryRoot, anchor), 'utf8'), '# 2026-11-17 记忆锚点\n\n- 演示已验收。\n');
  assert.match(await fs.readFile(join(memoryRoot, 'trait.md'), 'utf8'), /验证证据/);
  assert.equal(await fs.readFile(join(memoryRoot, 'skill-memory.md'), 'utf8'), '# Skill\n- 新操作说明\n');
  const deletionLog = await fs.readFile(join(memoryRoot, 'memoryDeletionLog.md'), 'utf8');
  assert.match(deletionLog, /演示待验收.*作者确认演示已通过/);
  assert.deepEqual(await applyChanges(input), { ...receipt, replayed: true });
  assert.equal(await fs.readFile(join(memoryRoot, 'memoryDeletionLog.md'), 'utf8'), deletionLog);
  await assert.rejects(applyChanges({ ...input, plan: { changes: [] } }), /Cursor conflict/);
});

test('version conflicts and ambiguous old fragments are rejected before writing notes', async (t) => {
  const input = await fixture(t);
  const { memoryRoot } = input;
  await fs.appendFile(join(memoryRoot, 'trait.md'), '- 人工改动\n');
  await assert.rejects(applyChanges(input), /Material version conflict in trait.md/);
  assert.deepEqual(ledger(memoryRoot), { cursor: undefined, pending: 0, receipts: 0 });
  await assert.rejects(fs.stat(join(memoryRoot, anchor)), { code: 'ENOENT' });
  await fs.writeFile(join(memoryRoot, 'trait.md'), '# Trait\n');
  await assert.rejects(applyChanges({ ...input, plan: { changes: [
    ...plan.changes.slice(0, 1), { path: 'importantMemory.md', op: 'remove', old: ' ', reason: 'fixture' },
  ] } }), /Invalid change/);
  await assert.rejects(applyChanges({ ...input, plan: { changes: [
    ...plan.changes.slice(0, 1), { path: 'importantMemory.md', op: 'remove', old: '\n- ', reason: 'fixture' },
  ] } }), /Ambiguous old text/);
  assert.equal(await fs.readFile(join(memoryRoot, 'importantMemory.md'), 'utf8'), oldMemory);
  await assert.rejects(fs.stat(join(memoryRoot, anchor)), { code: 'ENOENT' });
});

test('two Codex windows with the same missing anchor can both write, and retries append once', async t => {
  const { memoryRoot, materials } = await fixture(t);
  const firstWindow = {
    memoryRoot, materials: asCodex(materials, 'firstWindow'),
    plan: { changes: [{ path: anchor, op: 'append', text: '# 2026-11-17（窗口甲）\n\n- 窗口甲 的记录。\n' }] },
  };
  const secondWindow = {
    memoryRoot, materials: asCodex(materials, 'secondWindow'),
    plan: { changes: [
      { path: anchor, op: 'append', text: '# 2026-11-17（窗口乙）\n\n- 窗口乙 的记录。\n' },
      { path: 'importantMemory.md', op: 'replace', old: '卡片用长句', text: '卡片用短句' },
    ] },
  };
  await applyChanges(firstWindow);
  const existing = await fs.readFile(join(memoryRoot, anchor), 'utf8');
  const receipt = await applyChanges(secondWindow);
  const merged = await fs.readFile(join(memoryRoot, anchor), 'utf8');
  assert.ok(merged.startsWith(existing));
  assert.match(merged, /^## 2026-11-17（窗口乙）$/m);
  assert.equal(merged.match(/^# /gm)?.length, 1);
  assert.match(await fs.readFile(join(memoryRoot, 'importantMemory.md'), 'utf8'), /卡片用短句/);
  assert.equal(await readArchiveCursor({ memoryRoot, ...firstWindow.materials.source }), 2);
  assert.equal(await readArchiveCursor({ memoryRoot, ...secondWindow.materials.source }), 2);
  assert.deepEqual(await applyChanges(secondWindow), { ...receipt, replayed: true });
  assert.equal(await fs.readFile(join(memoryRoot, anchor), 'utf8'), merged);
  assert.equal(ledger(memoryRoot).receipts, 2);
});

test('a newer anchor must preserve the original UTF-8 bytes up to its previous last line', async t => {
  const { memoryRoot, materials } = await fixture(t);
  const path = join(memoryRoot, anchor);
  await fs.mkdir(dirname(path));
  const start = '\uFEFF# 2026-11-17 记忆锚点\r\n\r\n- 原始内容，无末尾换行。';
  await fs.writeFile(path, start);
  const documents = (await readMaterialDocuments(memoryRoot, date)).map(({ path, kind, sha256 }) => ({ path, kind, sha256 }));
  const base = { ...materials, documents };
  const firstWindow = { memoryRoot, materials: asCodex(base, 'firstWindow'),
    plan: { changes: [{ path: anchor, op: 'append', text: '\n- 窗口甲 补记。' }] } };
  const secondWindow = { memoryRoot, materials: asCodex(base, 'secondWindow'),
    plan: { changes: [{ path: anchor, op: 'append', text: '\n- 窗口乙 补记。' }] } };
  await applyChanges(firstWindow);
  const first = await fs.readFile(path, 'utf8');
  assert.equal(first, start + '\r\n\r\n- 窗口甲 补记。\r\n');
  await applyChanges(secondWindow);
  assert.equal(await fs.readFile(path, 'utf8'), first + '\r\n- 窗口乙 补记。\r\n');

  const edited = (await fs.readFile(path, 'utf8')).replace('原始内容', '人工改过内容');
  await fs.writeFile(path, edited);
  const third = { ...secondWindow, materials: asCodex(base, 'third') };
  await assert.rejects(applyChanges(third), /Material version conflict in anchor-backups/);
  assert.equal(await readArchiveCursor({ memoryRoot, ...third.materials.source }), null);
  assert.equal(await fs.readFile(path, 'utf8'), edited);
});

test('resumes a saved passive review after the peer creates its anchor and the other document matches again', async t => {
  const { memoryRoot, materials } = await fixture(t);
  const scope = { memoryRoot, host: 'codex', sessionId: 'secondWindow' };
  const snapshot = { through: 2, lastVisible: 1, missing: [] };
  await registerPendingReview({ ...scope, date, after: -1, through: 2, snapshot });
  const pending = await readPendingReview(scope);
  const delivery = {
    id: '10000000-1000-4000-8000-100000000002', turn: 'fixture-turn', contextSha256: 'b'.repeat(64),
    through: 2, date, lastVisible: 1,
    documents: materials.documents.map(({ path, kind, sha256 }) => ({ path, kind, sha256 })),
  };
  assert.equal(await claimReviewDelivery({ ...scope, pending, delivery }), true);
  const request = { ...scope, batchId: delivery.id, confirmedDelivery: delivery,
    plan: { changes: [{ path: anchor, op: 'append', text: '\n\n## 窗口乙\n\n- 保存待续的复核。' }] } };
  const checklist = join(memoryRoot, 'memoryCheck-list.md');
  const originalChecklist = await fs.readFile(checklist);
  await fs.writeFile(checklist, '# 检查单的新版本\n', 'utf8');
  const blocked = await submitReviewPlan(request);
  assert.equal(blocked.state, 'write-pending');
  assert.match(blocked.message, /Material version conflict in memoryCheck-list.md/);
  assert.equal(await readArchiveCursor(scope), null);
  assert.equal(ledger(memoryRoot).pending, 0);
  await fs.writeFile(checklist, originalChecklist);

  await applyChanges({
    memoryRoot, materials: asCodex(materials, 'firstWindow'),
    plan: { changes: [{ path: anchor, op: 'append', text: '# 2026-11-17（窗口甲）\n\n- 先写入的记录。' }] },
  });
  const recovered = await recoverMemoryWrites(memoryRoot, scope, { passiveReview: true });
  assert.equal(recovered.state, 'completed');
  assert.equal(recovered.receipt.through, 2);
  assert.equal(await readArchiveCursor(scope), 2);
  assert.equal(await readPendingReview(scope), undefined);
  const merged = await fs.readFile(join(memoryRoot, anchor), 'utf8');
  assert.match(merged, /先写入的记录。[\s\S]+保存待续的复核。/);
  const replay = await submitReviewPlan(request);
  assert.equal(replay.state, 'completed');
  assert.equal(replay.receipt.replayed, true);
  assert.equal(await fs.readFile(join(memoryRoot, anchor), 'utf8'), merged);
});

test('logs an exact removal already covered by an earlier replacement', async (t) => {
  const input = await fixture(t);
  const path = 'importantMemory.md';
  const replace = { path, op: 'replace', old: '- 卡片用长句\n- 演示待验收', text: '- 卡片用短句' };
  const remove = { path, op: 'remove', old: '- 演示待验收', reason: '演示通过' };
  await assert.rejects(applyChanges({ ...input, plan: { changes: [replace, { ...remove, old: '- 另一条待验收' }] } }), /Old text not found/);
  await assert.rejects(applyChanges({ ...input, plan: { changes: [replace, remove, remove] } }), /Old text not found/);
  const receipt = await applyChanges({ ...input, plan: { changes: [replace, remove] } });
  assert.equal(receipt.removals, 1);
  assert.equal(await fs.readFile(join(input.memoryRoot, path), 'utf8'), '\uFEFF# 重要记忆\r\n\r\n- 卡片用短句\r\n- 保留的记忆\r\n');
  assert.match(await fs.readFile(join(input.memoryRoot, 'memoryDeletionLog.md'), 'utf8'), /演示待验收.*演示通过/);
});

test('shares an operating-system writer lock across callers and commits a no-change cursor', async (t) => {
  const input = await fixture(t);
  const { memoryRoot } = input;
  const stateDir = join(memoryRoot, '.meditation');
  await fs.mkdir(stateDir);
  const lock = new DatabaseSync(join(stateDir, 'writer.sqlite'));
  try {
    lock.exec('BEGIN IMMEDIATE');
    await assert.rejects(applyChanges(input), /Memory writer is busy/);
    await assert.rejects(fs.stat(join(memoryRoot, anchor)), { code: 'ENOENT' });
  } finally { lock.close(); }
  const receipt = await applyChanges({ ...input, plan: { changes: [] } });
  assert.equal(receipt.through, 2);
  assert.deepEqual(receipt.files, []);
  assert.deepEqual(ledger(memoryRoot), { cursor: 2, pending: 0, receipts: 1 });
  await assert.rejects(fs.stat(join(memoryRoot, 'memoryDeletionLog.md')), { code: 'ENOENT' });
});

test('recovers a real process exit mid-write, preserves a manual conflict, then resumes once', async (t) => {
  const input = await fixture(t);
  const { memoryRoot, materials } = input;
  const materialFile = join(memoryRoot, 'material.json');
  const planFile = join(memoryRoot, 'changes.json');
  const interrupt = join(memoryRoot, 'interrupt.mjs');
  await Promise.all([
    fs.writeFile(materialFile, JSON.stringify(materials)),
    fs.writeFile(planFile, JSON.stringify(plan)),
    fs.writeFile(interrupt, `import fs from 'node:fs/promises';
import { basename } from 'node:path';
const rename = fs.rename;
fs.rename = async (from, to) => {
  if (basename(to) === 'importantMemory.md') process.exit(81);
  return rename(from, to);
};\n`),
  ]);
  const cli = fileURLToPath(new URL('./apply-changes.mjs', import.meta.url));
  const processResult = spawnSync(process.execPath, ['--import', pathToFileURL(interrupt).href, cli, materialFile, planFile, memoryRoot], { encoding: 'utf8' });
  assert.equal(processResult.status, 81, processResult.stderr);
  assert.deepEqual(ledger(memoryRoot), { cursor: undefined, pending: 1, receipts: 0 });
  const alreadyWritten = await fs.readFile(join(memoryRoot, anchor), 'utf8');
  assert.match(alreadyWritten, /演示已验收/);
  assert.equal(await fs.readFile(join(memoryRoot, 'importantMemory.md'), 'utf8'), oldMemory);

  const manual = '# 人工编辑\n';
  await fs.writeFile(join(memoryRoot, 'importantMemory.md'), manual);
  await assert.rejects(applyChanges(input), /Recovery version conflict in importantMemory.md/);
  assert.equal(await fs.readFile(join(memoryRoot, 'importantMemory.md'), 'utf8'), manual);
  assert.deepEqual(ledger(memoryRoot), { cursor: undefined, pending: 1, receipts: 0 });

  await fs.writeFile(join(memoryRoot, 'importantMemory.md'), oldMemory);
  const recovered = await runAutomaticMeditation({
    memoryRoot, source: input.source, date, parked: true, readState: () => ({ status: 'idle' }),
    generate: () => assert.fail('Recovering a pending write must not wake the model'),
  });
  assert.equal(recovered.state, 'recovered');
  assert.equal(recovered.receipt.through, 2);
  assert.deepEqual(await applyChanges(input), { ...recovered.receipt, replayed: true });
  assert.equal(await fs.readFile(join(memoryRoot, anchor), 'utf8'), alreadyWritten);
  assert.equal((await fs.readFile(join(memoryRoot, 'memoryDeletionLog.md'), 'utf8')).match(/演示待验收/g)?.length, 1);
  assert.deepEqual(ledger(memoryRoot), { cursor: 2, pending: 0, receipts: 1 });
  const stage = await fs.readdir(join(memoryRoot, '.meditation'));
  assert.equal(stage.some((name) => name.startsWith('stage-')), false);
});

test('preserves legacy attempts and only reclaims expired reservations that never dispatched', async (t) => {
  const { memoryRoot, materials } = await fixture(t);
  const stateDir = join(memoryRoot, '.meditation');
  await fs.mkdir(stateDir);
  const ledgerPath = join(stateDir, 'ledger.sqlite');
  const legacy = new DatabaseSync(ledgerPath);
  try {
    legacy.exec(`CREATE TABLE wake_attempts(
      id TEXT PRIMARY KEY, host TEXT NOT NULL, session_id TEXT NOT NULL,
      after_position INTEGER NOT NULL, last_visible INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, status TEXT NOT NULL
    );`);
    legacy.prepare('INSERT INTO wake_attempts VALUES (?, ?, ?, ?, ?, ?, ?)').run('legacy', 'dsh', 'old-session', -1, 1, 90, 'failed');
  } finally { legacy.close(); }

  const reserve = (now, expiresAt, bundle = materials) => reserveWake({ memoryRoot, materials: bundle, now, expiresAt });
  const first = await reserve(100, 110);
  assert.equal(first.state, 'reserved');
  const second = await reserve(110, 120);
  assert.equal(second.state, 'reserved');
  assert.notEqual(first.id, second.id);
  assert.equal(await beginWakeDispatch({ memoryRoot, id: first.id, now: 110 }), false);
  assert.equal(await beginWakeDispatch({ memoryRoot, id: second.id, now: 110 }), true);
  const more = {
    ...materials, range: { ...materials.range, through: 5, completeThrough: 5 },
    messages: [...materials.messages, { ...materials.messages[0], at: 4, turn: 2 }],
  };
  assert.deepEqual(await reserve(120, 130, more), { state: 'uncertain', wakeId: second.id });
  const migrated = new DatabaseSync(ledgerPath, { readOnly: true });
  try {
    const row = migrated.prepare('SELECT status, result FROM wake_attempts WHERE id = ?').get('legacy');
    assert.equal(row.status, 'failed');
    assert.equal(row.result, null);
  } finally { migrated.close(); }
});

test('restricts plan edits to the material files and accepts append-only daily entries', async (t) => {
  const input = await fixture(t);
  for (const path of ['importantPrompt.md', '../importantMemory.md', 'memoryCheck-list.md', 'memoryDeletionLog.md']) {
    await assert.rejects(applyChanges({ ...input, plan: { changes: [{ path, op: 'append', text: 'unexpected' }] } }), /outside the writable material/);
  }
  await assert.rejects(applyChanges({ ...input, plan: { changes: [{ path: anchor, op: 'replace', old: 'old', text: 'new' }] } }), /Daily anchors accept append/);
});
