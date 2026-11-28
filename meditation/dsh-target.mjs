import { maintenanceSource } from './maintenance-origin.mjs';
import { readArchiveText } from './read-dialogue.mjs';

function usedTokens(usage) {
  if (!usage) return;
  const keys = ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'];
  const counts = keys.map((name) => usage[name] ?? 0);
  if (counts.some((value) => !Number.isSafeInteger(value) || value < 0)) return;
  const reported = Number.isSafeInteger(usage.totalTokens) ? usage.totalTokens : 0;
  if (usage.totalTokens == null && usage.inputTokens == null) return;
  return Math.max(reported, counts.reduce((sum, value) => sum + value, 0));
}

export async function seedDshTarget(target, source) {
  const lines = (await readArchiveText(source.archive)).trimEnd().split('\n');
  const header = JSON.parse(lines[0]);
  if (header.type !== 'session' || header.version !== 4 || header.id !== source.sessionId) throw new Error('DSH archive identity mismatch');
  for (const line of lines.slice(1)) {
    if (line.trim()) target.observe(JSON.parse(line));
  }
}

export function createDshTarget({ makeMessage, definitions, timeoutMs, now = Date.now }) {
  let context;
  let usage;
  let latestSeq = -1;
  let idleSince = now();
  let turn;
  let compacting = false;
  let currentJob;

  function settle(job, result) {
    if (currentJob !== job) return;
    currentJob = undefined;
    clearTimeout(job.timeout);
    try { job.releaseTools(); }
    finally { job.resolve(result); }
  }

  function stopWaiting(job, reason) {
    if (currentJob !== job || job.uncertain) return;
    clearTimeout(job.timeout);
    job.uncertain = { state: 'uncertain', reason, turn: job.turn };
    job.resolve(job.uncertain);
    // The waiter has finished. Keep this agent's tools scoped until its driver settles.
    if (typeof job.agent.whenIdle === 'function') {
      void Promise.resolve().then(() => job.agent.whenIdle()).then(() => settle(job, job.uncertain)).catch(() => {});
    }
  }

  function trackJob(event) {
    const job = currentJob;
    if (!job) return;
    const { type, data = {} } = event;
    if (type === 'user/message') {
      if (data.id === job.messageId && data.source?.kind === maintenanceSource) job.turn = turn;
      if (data.source?.kind === 'user') job.userTurns.add(turn);
    }
    if (job.turn === undefined || job.turn !== data.turn) return;
    if (type === 'tool/call') job.toolCall = true;
    if (type === 'assistant/message' && data.message?.source?.kind === 'model') {
      const blocks = data.message.content ?? [];
      if (blocks.some(({ type }) => type === 'tool-call' || type === 'tool_call')) job.toolCall = true;
      job.answers.push({ text: blocks.filter(({ type }) => type === 'text').map(({ text }) => text).join('\n'), usage: data.usage });
    }
    if (type === 'turn/end') {
      if (job.uncertain) return settle(job, job.uncertain);
      if (data.reason?.kind !== 'completed') {
        return settle(job, { state: 'interrupted', reason: data.reason?.kind ?? 'unknown', turn: job.turn });
      }
      if (job.toolCall || job.userTurns.has(job.turn) || job.answers.length !== 1) {
        return settle(job, { state: 'interrupted', reason: 'non-isolated-answer', turn: job.turn });
      }
      settle(job, { ...job.answers[0], turn: job.turn });
    }
  }

  function observe(record) {
    const event = record.event ?? record;
    const seq = record.seq ?? event.seq;
    if (Number.isSafeInteger(seq)) {
      if (seq <= latestSeq) return;
      latestSeq = seq;
    }
    const { type, data = {} } = event;
    if (type === 'turn/start') turn = data.turn;
    if (type === 'turn/end') {
      const time = record.time ?? event.time;
      const endedAt = typeof time === 'number' ? time : Date.parse(time);
      idleSince = Number.isFinite(endedAt) ? endedAt : now();
    }
    if (type === 'compaction/start') compacting = true;
    if (type === 'compaction/end') compacting = false;
    if (type === 'compaction/start' || type === 'compaction/summary' || type === 'compaction/end') usage = undefined;
    if (type === 'request/context') {
      if (context?.provider !== data.provider || context?.model !== data.model || context?.contextWindow !== data.contextWindow) usage = undefined;
      context = data;
    }
    if (type === 'assistant/message' && !compacting && context?.contextWindow > 0) {
      const source = data.message?.source;
      const used = usedTokens(data.usage);
      if (source?.provider === context.provider && source?.model === context.model && used !== undefined) {
        usage = { window: context.contextWindow, used };
      }
    }
    trackJob(event);
    if (type === 'turn/end') turn = undefined;
  }

  function state(agent) {
    const selection = agent?.model?.current();
    const current = selection && selection.provider === context?.provider && selection.model === context?.model;
    if (selection && !current) usage = undefined;
    return { status: compacting ? 'compacting' : agent?.status ?? 'unavailable', idleSince, usage: current && !compacting ? usage : undefined };
  }

  async function generate(agent, prompt) {
    if (agent?.status !== 'idle' || currentJob) return { state: 'not-dispatched' };
    let releaseTools;
    let message;
    try {
      releaseTools = agent.ctx.tools.restrict({ allow: [] });
      if (definitions(agent).length) throw new Error('DSH test agent still has scoped tools available');
      message = makeMessage({ content: [{ type: 'text', text: prompt }], source: { kind: maintenanceSource } });
    } catch (error) {
      releaseTools?.();
      return { state: 'not-dispatched', reason: error.message };
    }
    const { promise, resolve } = Promise.withResolvers();
    const job = { agent, messageId: message.id, releaseTools, resolve, answers: [], userTurns: new Set() };
    currentJob = job;
    job.timeout = setTimeout(() => stopWaiting(job, 'completion-timeout'), timeoutMs);
    try { agent.followup(message); }
    catch (error) { stopWaiting(job, error.message); }
    return promise;
  }

  return { observe, state, generate, dispose: () => {
    if (currentJob) stopWaiting(currentJob, 'plugin-unloaded');
  } };
}
