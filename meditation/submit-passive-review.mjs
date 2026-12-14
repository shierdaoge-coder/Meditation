import { resolve } from 'node:path';
import { readPendingReview, submitReviewPlan } from './apply-changes.mjs';
import { loadDailySettings } from './daily-settings.mjs';
import { readCodexPromptEvidence } from './important-prompt-codex.mjs';
import { passiveReviewPlan, passiveReviewReceipt, passiveReviewSource } from './maintenance-origin.mjs';

export async function submitCodexPassiveReview(config, request) {
  if (config?.enabled !== true || config.codex?.enabled !== true || config.codex.reviewMode !== 'next-turn') {
    return { kind: passiveReviewReceipt, state: 'disabled' };
  }
  const { kind = passiveReviewPlan, batchId, changes } = request ?? {};
  if (kind !== passiveReviewPlan || typeof batchId !== 'string' || !Array.isArray(changes) ||
      Object.keys(request).some(key => !['kind', 'batchId', 'changes'].includes(key))) {
    throw new Error('Expected a passive review plan with batchId and changes');
  }
  const { memoryRoot, codex: binding } = config.bindings;
  const scope = { memoryRoot, host: binding.host, sessionId: binding.sessionId };
  const pending = await readPendingReview(scope);
  const delivery = pending?.delivery;
  let confirmedDelivery;
  if (delivery?.id === batchId && Array.isArray(delivery.documents)) {
    const evidence = await readCodexPromptEvidence(binding, delivery, undefined, { markerSource: passiveReviewSource, recover: true });
    if (evidence.delivered && !evidence.aborted.has(delivery.turn)) confirmedDelivery = delivery;
  }
  return { kind: passiveReviewReceipt, ...await submitReviewPlan({ ...scope, batchId, plan: { changes }, confirmedDelivery }) };
}

async function readRequest() {
  const parts = [];
  let bytes = 0;
  for await (const part of process.stdin) {
    bytes += part.length;
    if (bytes > 1024 * 1024) throw new Error('Review plan exceeds its input limit');
    parts.push(part);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)));
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: node submit-passive-review.mjs <settings-file> (UTF-8 JSON on stdin)');
    const config = await loadDailySettings(resolve(process.argv[2]), { host: 'codex' });
    const result = await submitCodexPassiveReview(config, await readRequest());
    const { kind, state, message, receipt } = result;
    console.log(JSON.stringify({ kind, state, message, receipt }));
  } catch (error) {
    console.log(JSON.stringify({ kind: passiveReviewReceipt, state: 'invalid-submission', message: error.message }));
    process.exitCode = 1;
  }
}
