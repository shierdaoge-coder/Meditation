import { ImportantPromptStore, importantPromptSource, readImportantPrompt } from './important-prompt.mjs';

function loggedDelivery(session, id) {
  return Array.isArray(session?.log) && session.log.some(row => {
    const event = row.event ?? row;
    return event.type === 'user/message' && event.data?.id === id && event.data.source?.kind === importantPromptSource;
  });
}

export function installImportantPromptDsh({ ctx, config, binding, makeMessage, report = async () => {},
  isEnabled = async () => config?.enabled === true }) {
  if (config?.enabled !== true) return { register() {}, attach() {}, dispose() {}, state: () => ({ pending: false }) };
  if (binding.host !== 'dsh') throw new Error('DSH prompt refresh requires a DSH binding');
  const store = new ImportantPromptStore(config.stateFile);
  const attempts = new WeakMap();
  let disposed = false;
  const safeReport = async details => { try { await report(details); } catch { /* Do not break a normal user turn. */ } };
  const flush = async session => ctx.sessions?.flush && await ctx.sessions.flush(session);
  const enabledNow = async () => {
    try { return await isEnabled() === true; }
    catch (error) { await safeReport({ state: 'important-prompt-config-unavailable', message: error.message }); return false; }
  };

  async function prepare(payload) {
    const { agent, signal, turn } = payload;
    let state = store.get(binding);
    if (state.delivery) {
      if (loggedDelivery(agent.session, state.delivery.id)) {
        if (await flush(agent.session) && !disposed) store.acknowledge(binding, state.delivery.id);
        else return;
      } else if (state.delivery.turn !== turn) {
        // A previous, uncommitted pre-step never reached the transcript.
        store.release(binding, state.delivery.id);
      } else return;
    }
    state = store.get(binding);
    if (!state.pending || disposed || signal?.aborted) return;
    const snapshot = await readImportantPrompt(config);
    if (disposed || signal?.aborted || !await enabledNow()) return;
    const message = makeMessage({ source: { kind: importantPromptSource }, content: [{ type: 'text', text: snapshot.text }] });
    const delivery = store.prepare(binding, { id: message.id, turn, sha256: snapshot.sha256 });
    if (!delivery) return;
    if (disposed || signal?.aborted) {
      if (!disposed) store.release(binding, message.id);
      return;
    }
    return message;
  }

  async function preStep(payload, next) {
    const decision = await next();
    const { agent, signal } = payload;
    if (disposed || decision?.kind !== 'enter' || payload.step !== 1 || signal?.aborted ||
        agent?.session?.id !== binding.sessionId || ctx.agents.get(binding.sessionId) !== agent ||
        !payload.messages?.some(message => message.role === 'user' && message.source?.kind === 'user') ||
        !decision.messages?.some(message => message.role === 'user' && message.source?.kind === 'user')) return decision;
    if (!await enabledNow()) return decision;
    const key = signal ?? payload;
    if (!attempts.has(key)) {
      attempts.set(key, prepare(payload).catch(async error => {
        await safeReport({ state: 'important-prompt-refresh-failed', message: error.message });
      }));
    }
    const message = await attempts.get(key);
    if (!message || disposed || signal?.aborted || decision.messages.some(item => item.id === message.id)) return decision;
    // Preserve the complete waterfall decision, including request-series flags.
    return { ...decision, messages: [...decision.messages, message] };
  }

  async function observe(session, row) {
    if (disposed || session?.id !== binding.sessionId) return;
    const event = row.event ?? row;
    if (event.type !== 'user/message' || event.data?.source?.kind !== importantPromptSource) return;
    const current = store.get(binding);
    if (current.delivery?.id !== event.data.id) return;
    if (!await flush(session) || disposed) return;
    if (store.acknowledge(binding, event.data.id)) {
      await safeReport({ state: 'important-prompt-refreshed', generation: current.delivery.generation, sha256: current.delivery.sha256 });
    }
  }

  let attachedAgent, detachAgent;
  function attach(agent = ctx.agents.get(binding.sessionId)) {
    if (disposed || agent?.session?.id !== binding.sessionId || ctx.agents.get(binding.sessionId) !== agent ||
        typeof agent.ctx?.on !== 'function') return false;
    if (attachedAgent === agent) return true;
    if (typeof detachAgent === 'function') detachAgent();
    attachedAgent = agent;
    detachAgent = agent.ctx.on('agent/pre-step', preStep);
    return true;
  }
  const disposers = [
    ctx.on('agent/created', ({ agent }) => { attach(agent); }),
    ctx.on('session/event', (session, event) => {
      if (session?.id === binding.sessionId) attach();
      void observe(session, event).catch(error => safeReport({ state: 'important-prompt-confirmation-pending', message: error.message }));
    }),
  ];
  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const stop of disposers) if (typeof stop === 'function') stop();
    if (typeof detachAgent === 'function') detachAgent();
    store.close();
  }
  ctx.on('dispose', dispose);
  attach();
  return { register: triggerId => !disposed && store.register(binding, triggerId), state: () => store.get(binding),
    attach, preStep, observe, dispose };
}
