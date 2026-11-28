import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { initializeCodexAppServer } from './codex-app-server.mjs';
import { requireCodexThread } from './codex-target.mjs';
import { readCodexRecoveryEvidence } from './network-recovery-evidence.mjs';
import { NetworkRecoveryLedger, networkRecoveryBinding, networkRecoveryEnabled, networkRecoveryProbeUrl, networkRecoveryReachable } from './network-recovery.mjs';

async function configuredConnection(settings) {
  const path = settings?.networkRecovery?.codexConnectionFile;
  if (!path) return;
  if (typeof path !== 'string' || !isAbsolute(path)) throw new Error('Codex recovery needs an absolute connection file path');
  try {
    const { url, token, ownerPid } = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
    if (ownerPid !== undefined) {
      if (!Number.isSafeInteger(ownerPid) || ownerPid <= 0) throw new Error('Invalid Codex recovery host owner');
      try { process.kill(ownerPid, 0); }
      catch (error) {
        if (error.code === 'ESRCH') return;
        throw error;
      }
    }
    return { url, token };
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
}

function connectRecoveryHost(connection) {
  return initializeCodexAppServer(connection, 'meditation-network-recovery', { respondToServerRequests: false });
}

async function readThread(client, source) {
  const { thread } = await client.request('thread/read', { threadId: source.sessionId, includeTurns: false }, 3500);
  if (!['active', 'idle', 'systemError'].includes(thread?.status?.type)) return;
  await requireCodexThread(thread, source);
  return thread;
}

const canQueue = thread => ['idle', 'systemError'].includes(thread?.status?.type);

export async function checkCodexRecoveryHost(settings, source) {
  const connection = await configuredConnection(settings);
  if (!connection) return { state: 'host-unconfigured' };
  const client = await connectRecoveryHost(connection);
  try {
    const thread = await readThread(client, source);
    return thread ? { state: 'host-ready', threadStatus: thread.status.type } : { state: 'waiting-for-open-session' };
  } finally { await client.close(); }
}

function continuationText(turnId) {
  return 'Meditation 断网续做（原回合 ' + turnId + '）。从本会话上次已核实的断点继续。' +
    '先检查用户的最新指令、已完成的动作和结果未明的回执。后续操作沿用本会话的授权与审批流程。';
}

export async function runCodexNetworkRecovery({
  file, source, settings, readSettings, connect = connectRecoveryHost, probe = fetch,
}) {
  const ledger = new NetworkRecoveryLedger(file);
  let client;
  try {
    async function inspect(currentSettings) {
      const binding = networkRecoveryBinding(source, currentSettings);
      const saved = ledger.session(source)?.checkpoint;
      const snapshot = await readCodexRecoveryEvidence(binding, saved ? JSON.parse(saved) : undefined,
        ledger.submitting(source)?.submission_id);
      return ledger.observe(binding, snapshot);
    }

    const pending = await inspect(settings);
    if (pending.state !== 'pending') return pending;

    const connection = await configuredConnection(settings);
    if (!connection) return { state: 'host-unconfigured', turnId: pending.turnId };
    client = await connect(connection);
    const thread = await readThread(client, source);
    if (!thread) return { state: 'waiting-for-open-session', turnId: pending.turnId };
    if (!canQueue(thread)) return { state: 'waiting-for-idle', turnId: pending.turnId };
    const probeUrl = networkRecoveryProbeUrl(settings, 'codex', thread.modelProvider);
    if (!probeUrl) return { state: 'probe-unconfigured', turnId: pending.turnId };
    if (!await networkRecoveryReachable(probeUrl, probe)) return { state: 'waiting-for-network', turnId: pending.turnId };

    const currentSettings = await readSettings();
    if (!networkRecoveryEnabled(currentSettings, 'codex')) return { state: 'disabled' };
    const currentConnection = await configuredConnection(currentSettings);
    if (currentConnection?.url !== connection.url || currentConnection?.token !== connection.token ||
        networkRecoveryProbeUrl(currentSettings, 'codex', thread.modelProvider) !== probeUrl) {
      return { state: 'selection-changed', turnId: pending.turnId };
    }
    const latestThread = await readThread(client, source);
    if (!canQueue(latestThread) || latestThread.modelProvider !== thread.modelProvider) {
      return { state: 'waiting-for-idle', turnId: pending.turnId };
    }
    const queue = await client.request('thread/queue/list', { threadId: source.sessionId, limit: 1 }, 3500);
    if (!Array.isArray(queue?.data) || queue.data.length > 0 || queue.nextCursor != null) {
      return { state: 'waiting-for-queued-input', turnId: pending.turnId };
    }
    const latest = await inspect(currentSettings);
    if (latest.state !== 'pending' || latest.turnId !== pending.turnId) return latest;
    const submissionId = ledger.beginSubmission(source, latest.turnId);
    if (!submissionId) return { state: 'source-advanced' };

    try {
      // Native queue ordering preserves concurrent user input and the thread policy.
      await client.request('thread/queue/add', {
        threadId: source.sessionId, clientUserMessageId: submissionId,
        input: [{ type: 'text', text: continuationText(latest.turnId) }],
      }, 3500);
    } catch (error) {
      if ([-32601, -32602].includes(error.code)) {
        ledger.reconcileSubmission(source, { submissionId, outcome: 'not-submitted' });
        return { state: 'host-rejected-submission', turnId: latest.turnId };
      }
      return { state: 'awaiting-receipt', turnId: latest.turnId, reason: 'submission-unconfirmed' };
    }
    return { state: 'awaiting-receipt', turnId: latest.turnId };
  } finally {
    ledger.close();
    await client?.close();
  }
}
