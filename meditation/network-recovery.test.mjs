import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { codexTick } from './codex-daily.mjs';
import { today } from './daily-settings.mjs';
import { apply as runDsh } from './dsh-plugin.mjs';
import { checkNetworkRecovery, networkRecoveryBinding, NetworkRecoveryLedger } from './network-recovery.mjs';
import { createDshRecoveryObserver, networkRecoverySource, readCodexRecoveryEvidence } from './network-recovery-evidence.mjs';
import { runDshNetworkRecovery } from './dsh-network-recovery.mjs';

async function temporary(t) {
  const parent = await fs.realpath(tmpdir());
  const dir = await fs.realpath(await fs.mkdtemp(join(parent, 'meditation-network-test-')));
  assert.equal(dirname(dir), parent);
  t.after(async () => {
    assert.equal(await fs.realpath(dir), dir);
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

const dshScope = { host: 'dsh', sessionId: 'fixture-dsh' };
const pendingSnapshot = (turnId, authorPosition) => ({
  status: 'idle', authorPosition, failure: { turnId, authorPosition, reason: 'dsh-transport' },
});
const jsonl = rows => rows.map(row => JSON.stringify(row) + '\n').join('');
const codexRow = (type, fields) => ({ type: 'event_msg', payload: { type, ...fields } });
const codexStart = (id, origin = 'composer', fields = {}) => codexRow('task_started', {
  turn_id: id, turn_attribution: { turn_id: id, turn_trigger: origin }, ...fields,
});
const codexConnectionEnd = id => codexRow('task_complete', {
  turn_id: id, error: { codex_error_info: { response_stream_disconnected: { http_status_code: null } } },
});

test('recovery claims persist across restarts and accepted receipts consume the original turn once', async t => {
  const file = join(await temporary(t), 'recovery.sqlite');
  let store = new NetworkRecoveryLedger(file);
  store.observe(dshScope, pendingSnapshot(12, 18));
  const submissionId = store.beginSubmission(dshScope, 12);
  assert.ok(submissionId);
  store.close();

  const waiting = await checkNetworkRecovery(file, dshScope, (_checkpoint, id) => {
    assert.equal(id, submissionId);
    return pendingSnapshot(12, 18);
  });
  assert.deepEqual(waiting, { state: 'awaiting-receipt', turnId: '12' });
  store = new NetworkRecoveryLedger(file);
  try {
    assert.equal(store.beginSubmission(dshScope, 12), undefined);
    const accepted = { submissionId, outcome: 'accepted', turnId: 13 };
    assert.equal(store.reconcileSubmission({ ...dshScope, sessionId: 'foreign' }, accepted), false);
    assert.equal(store.reconcileSubmission({ ...dshScope, host: 'codex' }, accepted), false);
    assert.equal(store.reconcileSubmission(dshScope, { ...accepted, submissionId: 'different-id' }), false);
    assert.equal(store.reconcileSubmission(dshScope, accepted), true);
    assert.equal(store.reconcileSubmission(dshScope, { ...accepted, turnId: 14 }), false);
    assert.equal(store.get(dshScope, 12).recovery_turn, '13');
    assert.deepEqual(store.observe(dshScope, pendingSnapshot(12, 18)), { state: 'submitted', turnId: '12' });
    assert.equal(store.beginSubmission(dshScope, 12), undefined);
  } finally { store.close(); }
});

test('only explicit non-delivery evidence releases a claim and it reuses the original submission ID', async t => {
  const file = join(await temporary(t), 'recovery.sqlite');
  const store = new NetworkRecoveryLedger(file);
  try {
    store.observe(dshScope, pendingSnapshot(4, 8));
    const submissionId = store.beginSubmission(dshScope, 4);
    const concurrent = new NetworkRecoveryLedger(file);
    try { assert.equal(concurrent.beginSubmission(dshScope, 4), undefined); }
    finally { concurrent.close(); }
    assert.equal(store.reconcileSubmission(dshScope, { submissionId, outcome: 'uncertain' }), false);
    assert.equal(store.get(dshScope, 4).state, 'submitting');
    assert.equal(store.reconcileSubmission(dshScope, { submissionId, outcome: 'not-submitted' }), true);
    assert.equal(store.beginSubmission(dshScope, 4), submissionId);

    store.observe(dshScope, { status: 'busy', authorPosition: 26 });
    assert.equal(store.reconcileSubmission(dshScope, { submissionId, outcome: 'not-submitted' }), true);
    assert.equal(store.get(dshScope, 4).state, 'superseded');
    assert.equal(store.beginSubmission(dshScope, 4), undefined);
  } finally { store.close(); }
});

test('a later author turn supersedes the pending recovery even if an older poll returns late', async t => {
  const file = join(await temporary(t), 'recovery.sqlite');
  await checkNetworkRecovery(file, dshScope, () => pendingSnapshot(9, 16));
  await checkNetworkRecovery(file, dshScope, () => ({ status: 'busy', authorPosition: 21 }));
  assert.deepEqual(await checkNetworkRecovery(file, dshScope, () => pendingSnapshot(9, 16)), { state: 'no-interruption' });
  const store = new NetworkRecoveryLedger(file);
  try {
    assert.equal(store.get(dshScope, 9).state, 'superseded');
    assert.equal(store.get(dshScope, 'older'), undefined);
    store.observe(dshScope, pendingSnapshot('older', 7));
    assert.equal(store.get(dshScope, 'older'), undefined);
  } finally { store.close(); }
});

test('enabling recovery starts after the cutover watermark', async t => {
  const file = join(await temporary(t), 'recovery.sqlite');
  const store = new NetworkRecoveryLedger(file);
  const bound = networkRecoveryBinding(dshScope, { networkRecovery: { dshAfter: 16 } });
  try {
    assert.equal(store.observe(dshScope, pendingSnapshot(9, 16)).state, 'pending');
    assert.equal(store.observe(bound, pendingSnapshot(9, 16)).state, 'no-interruption');
    assert.equal(store.get(dshScope, 9).state, 'superseded');
    assert.equal(store.observe(bound, pendingSnapshot(10, 17)).state, 'pending');
    assert.equal(store.get(dshScope, 10).state, 'pending');
  } finally { store.close(); }
});

test('Codex starts reading at the cutover line boundary even if cutover falls inside a multibyte record', async t => {
  const archive = join(await temporary(t), 'rollout.jsonl');
  const scope = { host: 'codex', sessionId: 'codex-fixture', archive };
  const earlier = jsonl([{ type: 'session_meta', payload: { id: scope.sessionId } },
    codexStart('old'), codexConnectionEnd('old')]);
  const between = JSON.stringify({ type: 'response_item', payload: { text: '汉字' } }) + '\n';
  const floor = Buffer.byteLength(earlier + between.slice(0, between.indexOf('汉'))) + 1;
  await fs.writeFile(archive, earlier + between + jsonl([codexStart('new'), codexConnectionEnd('new')]));
  const result = await readCodexRecoveryEvidence({ ...scope, recoveryAfter: floor });
  assert.equal(result.failure?.turnId, 'new');
  assert.equal(result.status, 'idle');
});

function dshTurn(turn, startingSeq, reason, source = 'user', id = 'fixture-user') {
  return [
    { seq: startingSeq, type: 'turn/start', data: { turn } },
    { seq: startingSeq + 1, type: 'user/message', data: { source: { kind: source }, id } },
    ...(reason ? [{ seq: startingSeq + 2, type: 'turn/end', data: { turn, reason } }] : []),
  ];
}

const transportError = { kind: 'error', error: { code: 'TRANSPORT', message: 'fetch failed' } };

test('DSH qualifies only an author turn with a terminal transport error', () => {
  const observer = createDshRecoveryObserver();
  const observe = rows => rows.forEach(observer.observe);
  observe(dshTurn(1, 0, { kind: 'aborted', reason: 'user-stop' }));
  assert.equal(observer.snapshot('idle').failure, undefined);
  observe(dshTurn(2, 3, { kind: 'error', error: { code: 'INVALID_REQUEST', status: 400, message: 'fetch failed' } }));
  assert.equal(observer.snapshot('idle').failure, undefined);
  observe(dshTurn(3, 6, transportError, 'schedule'));
  assert.equal(observer.snapshot('idle').failure, undefined);
  observe(dshTurn(4, 9, null));
  observer.observe({ seq: 11, type: 'gateway/disconnected', data: { code: 1012 } });
  assert.equal(observer.snapshot('idle').status, 'unknown');
  assert.equal(observer.snapshot('idle').failure, undefined);
  observer.observe({ seq: 12, type: 'turn/end', data: { turn: 4, reason: transportError } });
  assert.equal(observer.snapshot('idle').failure.turnId, 4);
  observe(dshTurn(4, 9, null));
  assert.equal(observer.snapshot('idle').status, 'idle', 'replayed events must not reopen the turn');
  observe(dshTurn(5, 13, { kind: 'completed' }, 'meditation-memory'));
  assert.equal(observer.snapshot('idle').failure.turnId, 4, 'background maintenance does not replace the user task');
  observe(dshTurn(6, 16, null));
  assert.equal(observer.snapshot('running').failure, undefined);
});

test('DSH recovers an archived native receipt by its exact ID after a plugin restart', async t => {
  const file = join(await temporary(t), 'recovery.sqlite');
  let store = new NetworkRecoveryLedger(file);
  store.observe(dshScope, pendingSnapshot(11, 1));
  const submissionId = store.beginSubmission(dshScope, 11);
  store.close();

  const observer = createDshRecoveryObserver();
  dshTurn(11, 0, transportError).forEach(observer.observe);
  // This user message uses the same text ID on purpose. A normal user/source
  // cannot act as a recovery receipt.
  dshTurn(12, 3, { kind: 'completed' }, 'user', submissionId).forEach(observer.observe);
  assert.equal(observer.snapshot('idle', submissionId).receipt, undefined);
  dshTurn(13, 6, { kind: 'completed' }, networkRecoverySource, submissionId).forEach(observer.observe);
  await checkNetworkRecovery(file, dshScope, (_checkpoint, id) => observer.snapshot('idle', id));
  store = new NetworkRecoveryLedger(file);
  try {
    assert.equal(store.get(dshScope, 11).state, 'submitted');
    assert.equal(store.get(dshScope, 11).recovery_turn, '13');
  } finally { store.close(); }
});

test('DSH waits out an offline probe and submits once with the native request ID', async t => {
  const file = join(await temporary(t), 'recovery.sqlite');
  const observer = createDshRecoveryObserver();
  dshTurn(1, 0, transportError).forEach(observer.observe);
  const model = { provider: 'fixture', model: 'fixture' };
  const settings = { networkRecovery: { dsh: true, dshProbeUrls: { fixture: 'https://fixture.invalid/v1' } } };
  const delivered = [];
  let reachable = false;
  let flushed = false;
  let probes = 0;
  const input = {
    file, observer, source: dshScope, readState: () => ({ status: 'idle' }),
    readSettings: () => settings, flush: () => flushed,
    agent: { model: { current: () => model }, followup: message => delivered.push(message) },
    makeMessage: payload => ({ ...payload, id: 'host-generated-id' }),
    probe: (url, options) => {
      assert.equal(url, settings.networkRecovery.dshProbeUrls.fixture);
      assert.equal(options.method, 'HEAD');
      probes++;
      return { status: reachable ? 204 : 503 };
    },
  };
  assert.deepEqual(await runDshNetworkRecovery(input), { state: 'waiting-for-network', turnId: '1' });
  assert.deepEqual(delivered, []);
  reachable = true;
  assert.equal((await runDshNetworkRecovery(input)).state, 'awaiting-receipt');
  assert.equal((await runDshNetworkRecovery(input)).state, 'awaiting-receipt');
  assert.equal(delivered.length, 1);
  assert.equal(probes, 2);
  const [message] = delivered;
  assert.equal(message.source.kind, networkRecoverySource);
  assert.notEqual(message.source.requestId, message.id);
  assert.equal(message.source.originalTurn, '1');
  assert.match(message.content[0].text, /工具回执/);
  observer.observe({ seq: 3, type: 'turn/start', data: { turn: 2 } });
  observer.observe({ seq: 4, type: 'user/message', data: message });
  observer.observe({ seq: 5, type: 'turn/end', data: { turn: 2, reason: transportError } });
  assert.equal((await runDshNetworkRecovery(input)).state, 'awaiting-receipt');
  flushed = true;
  assert.deepEqual(await runDshNetworkRecovery(input), { state: 'submitted', turnId: '1' });
  assert.equal(delivered.length, 1, 'a failure inside the recovery must not schedule another recovery');
});

test('DSH revisits native queued user input and the switch after its network probe', async t => {
  const dir = await temporary(t);
  const provider = 'fixture';
  for (const operation of ['author-queued', 'disabled']) {
    const observer = createDshRecoveryObserver();
    dshTurn(1, 0, transportError).forEach(observer.observe);
    const settings = { networkRecovery: { dsh: true, dshProbeUrls: { [provider]: 'https://fixture.invalid/v1' } } };
    let sends = 0;
    const result = await runDshNetworkRecovery({
      file: join(dir, operation + '.sqlite'), source: dshScope, observer,
      agent: { model: { current: () => ({ provider, model: 'fixture' }) }, followup: () => { sends++; } },
      makeMessage: value => value, readState: () => ({ status: 'idle' }), readSettings: () => settings,
      probe: () => {
        if (operation === 'author-queued') observer.observe({
          seq: 3, type: 'agent/inbox/spliced', data: {
            target: 'next-turn', start: 0, inserted: [{ id: 'queued-author', source: { kind: 'user' } }],
          },
        });
        else settings.networkRecovery.dsh = false;
        return { status: 200 };
      },
    });
    assert.equal(sends, 0);
    assert.equal(result.state, operation === 'disabled' ? 'disabled' : 'busy');
  }
});

async function codexFixture(t) {
  const root = await temporary(t);
  const archive = join(root, 'archive.jsonl');
  const file = join(root, 'settings.json');
  const ledgerFile = join(root, 'network-recovery.sqlite');
  const source = { host: 'codex', sessionId: 'fixture-codex', archive, cwd: root, after: 1 };
  await fs.writeFile(archive, jsonl([{ type: 'session_meta', payload: { id: source.sessionId } }]));
  return {
    root, archive, file, ledgerFile, source,
    append: rows => fs.appendFile(archive, jsonl(rows)),
    check: () => checkNetworkRecovery(ledgerFile, source,
      (previous, id) => readCodexRecoveryEvidence(source, previous, id)),
  };
}

test('Codex processes only completed terminal evidence incrementally across a long turn and incomplete tail', async t => {
  const f = await codexFixture(t);
  await f.append([
    codexStart('original'),
    codexRow('error', { turn_id: 'original', will_retry: true, message: 'stream disconnected before completion' }),
  ]);
  assert.equal((await f.check()).state, 'busy');
  await f.append([{ type: 'response_item', payload: { type: 'function_call_output', output: '文本🎋'.repeat(560000) } }]);
  await fs.appendFile(f.archive, JSON.stringify(codexConnectionEnd('original')));
  assert.equal((await f.check()).state, 'busy');
  const store = new NetworkRecoveryLedger(f.ledgerFile);
  try {
    const checkpoint = JSON.parse(store.session(f.source).checkpoint);
    assert.equal(checkpoint.current.id, 'original');
    assert.equal(checkpoint.offset, (await fs.stat(f.archive)).size - Buffer.byteLength(JSON.stringify(codexConnectionEnd('original'))));
    assert.equal(store.get(f.source, 'original'), undefined);
  } finally { store.close(); }
  await fs.appendFile(f.archive, '\n');
  assert.deepEqual(await f.check(), { state: 'pending', turnId: 'original' });
  assert.deepEqual(await f.check(), { state: 'pending', turnId: 'original' });

  await f.append([codexStart('manual-continuation')]);
  assert.equal((await f.check()).state, 'busy');
  const reopened = new NetworkRecoveryLedger(f.ledgerFile);
  try { assert.equal(reopened.get(f.source, 'original').state, 'superseded'); }
  finally { reopened.close(); }
});

test('Codex ignores cancellations, quota errors, transient retries, and non-author recovery turns', async t => {
  const f = await codexFixture(t);
  await f.append([
    codexStart('auto-retried'),
    codexRow('error', { turn_id: 'auto-retried', will_retry: true, message: 'stream disconnected before completion' }),
    codexRow('task_complete', { turn_id: 'auto-retried' }),
    codexStart('manual-stop'), codexRow('turn_aborted', { turn_id: 'manual-stop', reason: 'interrupted' }),
    codexStart('quota'), codexRow('task_complete', { turn_id: 'quota', error: { codex_error_info: 'usage_limit_exceeded', message: 'stream disconnected before completion' } }),
    codexStart('background', 'automation'), codexConnectionEnd('background'),
  ]);
  assert.equal((await f.check()).state, 'no-interruption');
  const store = new NetworkRecoveryLedger(f.ledgerFile);
  try {
    for (const id of ['auto-retried', 'manual-stop', 'quota', 'background']) assert.equal(store.get(f.source, id), undefined);
  } finally { store.close(); }
});

test('Codex native receipt matches the reserved ID and stays consumed after restart', async t => {
  const f = await codexFixture(t);
  await f.append([codexStart('original'), codexConnectionEnd('original')]);
  assert.equal((await f.check()).state, 'pending');
  let store = new NetworkRecoveryLedger(f.ledgerFile);
  const submissionId = store.beginSubmission(f.source, 'original');
  store.close();
  await f.append([
    codexStart('automatic-continuation', 'queue'),
    codexRow('item_completed', { turn_id: 'automatic-continuation', item: {
      type: 'UserMessage', client_id: submissionId,
    } }),
    codexRow('task_complete', { turn_id: 'automatic-continuation' }),
  ]);
  assert.deepEqual(await f.check(), { state: 'submitted', turnId: 'original' });
  store = new NetworkRecoveryLedger(f.ledgerFile);
  try {
    assert.equal(store.get(f.source, 'original').recovery_turn, 'automatic-continuation');
    assert.equal(store.beginSubmission(f.source, 'original'), undefined);
  } finally { store.close(); }
});

test('the actual Codex polling entry still registers recovery after the daily memory limit', async t => {
  const f = await codexFixture(t);
  const memoryRoot = join(f.root, 'memory');
  const memoryState = join(memoryRoot, '.meditation');
  await fs.mkdir(memoryState, { recursive: true });
  const db = new DatabaseSync(join(memoryState, 'ledger.sqlite'));
  try {
    db.exec('CREATE TABLE wake_attempts(host TEXT, session_id TEXT, run_day TEXT, status TEXT)');
    db.prepare('INSERT INTO wake_attempts VALUES (?, ?, ?, ?)').run('codex', f.source.sessionId, today(), 'completed');
  } finally { db.close(); }
  await f.append([codexStart('failed-work'), codexConnectionEnd('failed-work')]);

  const config = { enabled: true, codex: { enabled: true }, bindings: { codex: f.source, memoryRoot } };
  assert.deepEqual(await codexTick(config, f.file, { checkOnly: false }), { state: 'daily-limit', attemptStatus: 'completed' });
  await assert.rejects(fs.stat(f.ledgerFile), { code: 'ENOENT' });
  assert.deepEqual(await codexTick({ ...config, networkRecovery: { codex: true } }, f.file, { checkOnly: false }), {
    state: 'daily-limit', attemptStatus: 'completed', recovery: { state: 'host-unconfigured', turnId: 'failed-work' },
  });
  const unavailableConnection = join(f.root, 'unavailable-host.json');
  await fs.writeFile(unavailableConnection, JSON.stringify({ url: 'wss://fixture.invalid/', token: 'unused' }));
  const rejected = await codexTick({ ...config, networkRecovery: {
    codex: true, codexConnectionFile: unavailableConnection,
  } }, f.file, { checkOnly: false });
  assert.equal(rejected.state, 'daily-limit');
  assert.equal(rejected.recovery.state, 'error');
  const store = new NetworkRecoveryLedger(f.ledgerFile);
  try {
    assert.equal(store.get(f.source, 'failed-work').state, 'pending');
    assert.equal(store.submitting(f.source), undefined);
  } finally { store.close(); }
});

test('the actual DSH polling entry replays archive evidence and observes later events without a model turn', async t => {
  const root = await temporary(t);
  const sdk = join(root, 'node_modules', '@deepseek-ai', 'dsh-llm');
  await fs.mkdir(sdk, { recursive: true });
  await fs.writeFile(join(sdk, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-llm', type: 'module', exports: './index.js' }));
  await fs.writeFile(join(sdk, 'index.js'), 'export const createUserMessage = input => input;');
  const { sessionId } = dshScope;
  await fs.mkdir(join(root, 'sessions'));
  const archive = join(root, 'sessions', sessionId + '.jsonl');
  const file = join(root, 'settings.json');
  const memoryRoot = join(root, 'memory');
  await fs.mkdir(memoryRoot);
  const rows = [{ type: 'session', version: 4, id: sessionId }, ...dshTurn(1, 0, transportError)];
  await fs.writeFile(archive, jsonl(rows));
  const settings = { enabled: true, memoryRoot,
    dsh: { home: root, enabled: true, sdkEntry: join(root, 'sdk.mjs'), pollMs: 1000 },
    bindings: { dsh: { host: 'dsh', sessionId, archive, after: -1 } },
    policy: { idleMs: 10000, capacityFraction: 0.15, reserveTokens: 1000, maxMaterialBytes: 64000, wakeTimeoutMs: 1000 },
    networkRecovery: { dsh: true, dshAfter: -1 } };
  await fs.writeFile(file, JSON.stringify(settings));

  const callbacks = new Map();
  const session = { id: sessionId, seq: 2, log: rows.slice(1) };
  let wakes = 0;
  let dispose;
  const agent = { session, status: 'idle', model: { current: () => null }, followup() { wakes++; } };
  const ctx = {
    effect(action) { dispose = action(); },
    on(name, callback) {
      if (!callbacks.has(name)) callbacks.set(name, []);
      callbacks.get(name).push(callback);
    },
    agents: { get: id => id === sessionId ? agent : undefined },
    sessions: { flush: async () => true },
    tools: { definitions: () => [] },
  };
  try {
    await runDsh(ctx, { settings_file: file });
    const statusPath = join(root, 'dsh-status.jsonl');
    async function findStatus(predicate) {
      for (let i = 0; i < 100; i++) {
        const raw = await fs.readFile(statusPath, 'utf8');
        const statuses = raw.trim().split('\n').map(line => JSON.parse(line));
        const status = statuses.findLast(predicate);
        if (status) return status;
        await delay(15);
      }
      throw new Error('Missing DSH recovery status');
    }
    const initial = await findStatus(row => row.recovery?.state === 'probe-unconfigured');
    assert.equal(initial.state, 'usage-unknown');
    assert.equal(initial.recovery.turnId, '1');
    for (const event of dshTurn(2, 3, { kind: 'completed' })) {
      session.seq = event.seq;
      session.log.push(event);
      for (const callback of callbacks.get('session/event')) callback(session, event);
    }
    await findStatus(row => row.recovery?.state === 'no-interruption');
    assert.equal(wakes, 0);
    const ledger = new NetworkRecoveryLedger(join(root, 'network-recovery.sqlite'));
    try { assert.equal(ledger.get(dshScope, 1).state, 'superseded'); }
    finally { ledger.close(); }
  } finally { dispose?.(); }
});
