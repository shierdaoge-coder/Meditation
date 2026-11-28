import { beginWakeDispatch, finishWake, readArchiveCursor, readDailyAttempt, recoverMemoryWrites, reserveWake, saveWakeResult } from './apply-changes.mjs';
import { prepareMaterials } from './prepare-materials.mjs';

export function wakeDecision({ status, idleSince, usage }, now, { idleMs, capacityFraction, reserveTokens }) {
  if (status !== 'idle') return { state: 'busy' };
  if (!usage || !Number.isSafeInteger(usage.window) || !Number.isSafeInteger(usage.used) || usage.window <= 0 || usage.used < 0) {
    return { state: 'usage-unknown' };
  }
  const remaining = usage.window - usage.used;
  const reason = remaining <= usage.window * capacityFraction ? 'capacity' : 'idle';
  if (reason === 'idle' && (!Number.isFinite(idleSince) || now - idleSince < idleMs)) return { state: 'idle-countdown', remaining };
  if (remaining <= reserveTokens) return { state: 'insufficient-context', remaining };
  return { state: 'ready', reason, remaining };
}

function bytes(text) {
  return Buffer.byteLength(text, 'utf8');
}

export async function runAutomaticMeditation({
  source, memoryRoot, date, skills, rules, policy, readState, now = Date.now, generate, beforeRead, acceptMaterials, parked = false,
}) {
  if (readState().status === 'idle') {
    const recovery = await recoverMemoryWrites(memoryRoot, source);
    if (recovery) return recovery;
  }
  if (parked) return { state: 'parked' };
  const first = wakeDecision(readState(), now(), policy);
  if (first.state !== 'ready') return first;
  const today = policy.oncePerDate && await readDailyAttempt({ memoryRoot, ...source, date });
  if (today) return { state: 'daily-limit', attemptStatus: today.status };
  const prefix = `${rules.trim()}\n\n下方 JSON 是本轮材料。请直接回复修改清单。\n\n`;
  const maxBytes = Math.min(policy.maxMaterialBytes, first.remaining - policy.reserveTokens - bytes(prefix));
  if (maxBytes <= 0) return { state: 'insufficient-context', remaining: first.remaining };

  await beforeRead?.();
  const after = await readArchiveCursor({ ...source, memoryRoot }) ?? source.after;
  const materials = await prepareMaterials({ source: { ...source, after }, date, memoryRoot, skills, maxBytes });
  if (!materials.messages.length) return { state: 'no-increment', through: materials.range.through };
  if (acceptMaterials && !acceptMaterials(materials)) return { state: 'waiting-for-test-input' };
  const prompt = prefix + JSON.stringify(materials);
  const gate = wakeDecision(readState(), now(), policy);
  if (gate.state !== 'ready') return gate;
  if (bytes(prompt) + policy.reserveTokens > gate.remaining) return { state: 'insufficient-context', remaining: gate.remaining };
  const claimedAt = now();
  const claim = await reserveWake({ memoryRoot, materials, now: claimedAt, expiresAt: claimedAt + policy.wakeTimeoutMs,
    once: policy.once, oncePerDate: policy.oncePerDate });
  if (claim.state !== 'reserved') return claim;

  let status = 'not-dispatched';
  try {
    if (!await beginWakeDispatch({ memoryRoot, id: claim.id, now: now() })) return { state: 'reservation-expired' };
    const finalGate = wakeDecision(readState(), now(), policy);
    if (finalGate.state !== 'ready') return finalGate;
    if (bytes(prompt) + policy.reserveTokens > finalGate.remaining) return { state: 'insufficient-context', remaining: finalGate.remaining };
    status = 'uncertain';
    const result = await generate({ prompt, materials, reason: finalGate.reason, wakeId: claim.id });
    if (['not-dispatched', 'uncertain', 'interrupted'].includes(result.state)) {
      status = result.state;
      return { ...result, wakeId: claim.id };
    }
    await saveWakeResult({ memoryRoot, id: claim.id, materials, result, reason: finalGate.reason, inputBytes: bytes(prompt) });
    status = undefined;
    return (await recoverMemoryWrites(memoryRoot, source)) ?? { state: 'result-saved', wakeId: claim.id };
  } finally {
    if (status) await finishWake({ memoryRoot, id: claim.id, status });
  }
}
