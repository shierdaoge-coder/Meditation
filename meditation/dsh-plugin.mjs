import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runAutomaticMeditation, wakeDecision } from './automatic-meditation.mjs';
import { installImportantPromptDsh } from './important-prompt-dsh.mjs';
import { protectMeditationTurn, requireMeditationBridge } from './bridge-meditation.mjs';
import { backupMemory, loadDailySettings, missing, readJson, today } from './daily-settings.mjs';
import { createDshTarget, seedDshTarget } from './dsh-target.mjs';
import { networkRecoveryEnabled } from './network-recovery.mjs';
import { createDshRecoveryObserver } from './network-recovery-evidence.mjs';
import { runDshNetworkRecovery } from './dsh-network-recovery.mjs';

export const name = 'meditation';
export const inject = ['agents', 'sessions', 'tools'];

export async function loadDshMessageFactory(sdkEntry) {
  if (!isAbsolute(sdkEntry)) throw new Error('DSH sdkEntry must be absolute');
  const requireFromDsh = createRequire(pathToFileURL(sdkEntry));
  const { createUserMessage } = await import(pathToFileURL(requireFromDsh.resolve('@deepseek-ai/dsh-llm')).href);
  if (typeof createUserMessage !== 'function') throw new Error('DSH message factory is unavailable');
  return createUserMessage;
}

export async function apply(ctx, { settings_file: file }) {
  const settings = await loadDailySettings(file, { host: 'dsh' });
  if (!settings) return;
  const { dsh = {}, importantPrompt, policy, bindings } = settings;
  const { memoryRoot, dsh: source } = bindings;
  const { sessionId } = source;
  const { sdkEntry, pollMs = 30_000, bridge } = dsh;
  if (!Number.isSafeInteger(pollMs) || pollMs < 1000 || typeof sdkEntry !== 'string') {
    throw new Error('Configure DSH sdkEntry and pollMs');
  }
  if (bridge != null && (typeof bridge.directory !== 'string' || !isAbsolute(bridge.directory) ||
      !Number.isSafeInteger(bridge.port) || bridge.port < 1 || bridge.port > 65535)) {
    throw new Error('Expected a local bridge port and an absolute receipt directory');
  }
  const directory = dirname(file);
  const reportFile = join(directory, 'dsh-status.jsonl');
  const recoveryFile = join(directory, 'network-recovery.sqlite');
  const recoveryConfigured = networkRecoveryEnabled(settings, 'dsh');
  const readSettings = () => readJson(file).catch(missing);
  const memoryEnabledNow = config => config?.enabled === true && config.dsh?.enabled === true;
  const promptEnabledNow = async () => (await readSettings())?.importantPrompt?.enabled === true;
  let stopped = false, running = false, timer, lastReport, parkedAt;
  let target, promptRefresh;
  let buffered = [];
  ctx.effect(() => () => {
    stopped = true;
    clearInterval(timer);
    try { promptRefresh?.dispose(); }
    finally { target?.dispose(); }
  });
  const [rules, makeMessage] = await Promise.all([
    settings.meditationEnabled ? fs.readFile(new URL('./CHANGE-PLAN.md', import.meta.url), 'utf8') : undefined,
    loadDshMessageFactory(sdkEntry),
  ]);
  if (stopped) return;
  target = createDshTarget({ makeMessage, definitions: agent => ctx.tools.definitions(agent), timeoutMs: policy.wakeTimeoutMs });
  const recoveryObserver = recoveryConfigured ? createDshRecoveryObserver() : undefined;

  async function report(details) {
    const serialized = JSON.stringify(details);
    if (serialized === lastReport) return;
    await fs.appendFile(reportFile, JSON.stringify({ at: new Date().toISOString(), sessionId, ...details }) + '\n');
    lastReport = serialized;
  }

  promptRefresh = installImportantPromptDsh({ ctx, config: importantPrompt, binding: source, makeMessage, report,
    isEnabled: promptEnabledNow });
  function observe(event) {
    target.observe(event);
    recoveryObserver?.observe(event);
  }
  ctx.on('session/event', (session, event) => {
    if (session?.id !== sessionId) return;
    if (buffered) buffered.push(event);
    else observe(event);
  });
  await seedDshTarget({ observe }, source);
  if (stopped) return;
  for (const event of buffered) observe(event);
  buffered = undefined;

  async function pulse() {
    if (running || stopped) return;
    running = true;
    try {
      const current = await readSettings();
      const memoryEnabled = settings.meditationEnabled && memoryEnabledNow(current);
      const refreshEnabled = importantPrompt.enabled && current?.importantPrompt?.enabled === true;
      const recoveryEnabled = recoveryConfigured && networkRecoveryEnabled(current, 'dsh');
      if (!memoryEnabled && !refreshEnabled && !recoveryEnabled) return await report({ state: 'disabled' });
      const agent = ctx.agents.get(sessionId);
      if (!agent || agent.session?.id !== sessionId) return await report({ state: 'waiting-for-session' });
      promptRefresh.attach(agent);
      const archiveSeq = agent.session.seq;
      const readState = () => stopped || ctx.agents.get(sessionId) !== agent
        ? { status: 'unavailable' } : target.state(agent);
      const date = today(settings.timeZone);
      if (refreshEnabled && wakeDecision(readState(), Date.now(), policy).state === 'ready') {
        promptRefresh.register('meditation-trigger:' + date);
      }
      const result = memoryEnabled ? await runAutomaticMeditation({
        source, memoryRoot, date, rules, policy, readState, parked: parkedAt === archiveSeq,
        beforeRead: async () => {
          if (!await ctx.sessions.flush(agent.session)) throw new Error('DSH did not flush its session archive');
        },
        generate: async ({ prompt, wakeId }) => {
          if (stopped || !memoryEnabledNow(await readSettings())) return { state: 'not-dispatched' };
          try {
            if (bridge) await requireMeditationBridge(bridge.directory, bridge.port);
            const backup = await fs.mkdtemp(join(directory, 'dsh-' + date + '-'));
            await backupMemory(memoryRoot, backup, date);
          } catch (error) { return { state: 'not-dispatched', reason: error.message }; }
          const generate = () => stopped || ctx.agents.get(sessionId) !== agent
            ? { state: 'not-dispatched' } : target.generate(agent, prompt);
          if (!bridge) return generate();
          const outcome = await protectMeditationTurn({ source, directory: bridge.directory, port: bridge.port, prompt, wakeId, generate,
            flushAfter: () => ctx.sessions.flush(agent.session) });
          if (outcome.bridgeReceiptPending) await report({ state: 'bridge-filter-committing', file: outcome.bridgeReceiptPending });
          return outcome;
        },
      }) : refreshEnabled
        ? { state: 'important-prompt-only', pending: promptRefresh.state().pending }
        : { state: 'recovery-only' };
      if (result.state === 'no-increment') parkedAt = archiveSeq;
      if (recoveryEnabled && !stopped) {
        try {
          result.recovery = await runDshNetworkRecovery({
            file: recoveryFile, source, agent, observer: recoveryObserver, makeMessage,
            readState: () => result.state === 'uncertain' ? { status: 'busy' } : readState(),
            readSettings: () => stopped ? undefined : readSettings(),
            flush: () => ctx.sessions.flush(agent.session),
          });
        } catch (error) {
          result.recovery = { state: 'error', message: error.message };
        }
      }
      if (result.state !== 'parked' || result.recovery) await report(result);
    } catch (error) {
      if (stopped) return;
      const message = error instanceof Error ? error.message : String(error);
      await report({ state: 'error', message }).catch(() => {});
      if (!stopped) ctx.logger?.warn?.('meditation: ' + message);
    } finally { running = false; }
  }

  await report({ state: 'loaded', initialAfter: source.after, networkRecovery: recoveryConfigured });
  if (stopped) return;
  timer = setInterval(() => { void pulse(); }, pollMs);
  timer.unref();
  void pulse();
}
