import { NetworkRecoveryLedger, networkRecoveryBinding, networkRecoveryEnabled, networkRecoveryProbeUrl, networkRecoveryReachable } from './network-recovery.mjs';
import { networkRecoverySource } from './network-recovery-evidence.mjs';

function resumeText(turnId) {
  return 'Meditation 断网续做（原回合 ' + turnId + '）。继续本会话刚才因连接故障中断的用户任务。' +
    '先核对原指令、已有工具回执和工作区现状，确认上轮已经完成的步骤以及结果未明的动作，再从核实的断点继续。' +
    '遵循用户最新安排及原有授权，需要审批的操作走当前会话的正常审批流程。';
}

export async function runDshNetworkRecovery({
  file, source, agent, observer, readState, readSettings, flush, makeMessage, probe = fetch,
}) {
  const settings = await readSettings();
  if (!networkRecoveryEnabled(settings, 'dsh')) return { state: 'disabled' };
  const binding = networkRecoveryBinding(source, settings);
  const ledger = new NetworkRecoveryLedger(file);
  try {
    const sending = ledger.submitting(source);
    let snapshot = observer.snapshot(readState().status, sending?.submission_id);
    if (snapshot.receipt) {
      const stored = await flush();
      snapshot = observer.snapshot(readState().status, stored ? sending.submission_id : undefined);
    }
    const result = ledger.observe(binding, snapshot);
    if (result.state !== 'pending') return result;

    const model = agent.model.current();
    const url = networkRecoveryProbeUrl(settings, 'dsh', model?.provider);
    if (!url) return { state: 'probe-unconfigured', turnId: result.turnId };
    if (!await networkRecoveryReachable(url, probe)) return { state: 'waiting-for-network', turnId: result.turnId };

    const latestSettings = await readSettings();
    const latestModel = agent.model.current();
    if (!networkRecoveryEnabled(latestSettings, 'dsh')) return { state: 'disabled' };
    if (latestModel?.provider !== model.provider || latestModel?.model !== model.model ||
        networkRecoveryProbeUrl(latestSettings, 'dsh', latestModel?.provider) !== url) return { state: 'selection-changed' };
    const latest = ledger.observe(networkRecoveryBinding(source, latestSettings), observer.snapshot(readState().status));
    if (latest.state !== 'pending' || latest.turnId !== result.turnId) return latest;

    const submissionId = ledger.beginSubmission(source, latest.turnId);
    if (!submissionId) return { state: 'source-advanced' };
    let message;
    try {
      message = makeMessage({
        content: [{ type: 'text', text: resumeText(latest.turnId) }],
        source: { kind: networkRecoverySource, requestId: submissionId, originalTurn: latest.turnId },
      });
    } catch (error) {
      // The host has not seen the message.
      ledger.reconcileSubmission(source, { submissionId, outcome: 'not-submitted' });
      throw error;
    }
    try {
      agent.followup(message);
    } catch {
      // Events may already be durable even if the call threw. Reconcile next tick.
    }
    return { state: 'awaiting-receipt', turnId: latest.turnId };
  } finally {
    ledger.close();
  }
}
