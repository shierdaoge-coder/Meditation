import { statSync } from 'node:fs';
import fs from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readDailyAttempt, readPendingReview, recoverMemoryWrites, registerPendingReview } from './apply-changes.mjs';
import { runAutomaticMeditation, wakeDecision } from './automatic-meditation.mjs';
import { startCodexAppServer } from './codex-app-server.mjs';
import { isolatedCodexOptions, nativeTurnId, plainCodexItems, planSchema, readCodexSnapshot, requireCodexWorkerConfiguration } from './codex-target.mjs';
import { backupMemory, loadDailySettings, missing, project, readJson, sourceAtCursor, today } from './daily-settings.mjs';
import { recoverRecordedCodexReview } from './important-prompt-codex.mjs';
import { prepareMaterials } from './prepare-materials.mjs';
import { readDialogue } from './read-dialogue.mjs';
import { ImportantPromptStore } from './important-prompt.mjs';
import { networkRecoveryEnabled } from './network-recovery.mjs';
import { checkCodexRecoveryHost, runCodexNetworkRecovery } from './codex-network-recovery.mjs';
import { requireCodexExecutable } from './codex-executable.mjs';

function fileVersion(state) {
  return [state.dev, state.ino, state.size, state.mtimeNs, state.ctimeNs].join(':');
}

function failedTurnReason(error) {
  const text = String(error?.message ?? '');
  const status = text.match(/(?:status(?: code)?|HTTP)\s+([45]\d{2})\b/i)?.[1];
  if (status) return 'worker-provider-http-' + status;
  if (/stream disconnected|reconnect|transport|request timed out/i.test(text)) return 'worker-provider-connection';
  if (/unsupported|unavailable|not found/i.test(text) && /model/i.test(text)) return 'worker-model-unavailable';
  return 'worker-turn-failed';
}

export async function generateInCodexWorker({ home, executable, model, effort, cwd, timeoutMs, prompt }) {
  const args = [...await isolatedCodexOptions(home), '-c', 'model_reasoning_effort=' + JSON.stringify(effort),
    '-c', 'history.persistence="none"', 'app-server', '--listen', 'stdio://'];
  const env = { ...process.env, CODEX_HOME: home };
  for (const name of Object.keys(env)) {
    if (/^(?:OPENAI_|CHATGPT_|CODEX_(?:API|APP_SERVER|ELECTRON|THREAD|SESSION|TASK))/i.test(name)) delete env[name];
  }
  const client = startCodexAppServer(executable, args, cwd, env);
  let attempted = false;
  let unsubscribe;
  try {
    await client.request('initialize', { clientInfo: { name: 'meditation-daily-worker', version: '0.1.0' }, capabilities: { experimentalApi: true } });
    client.notify('initialized');
    const state = await client.request('config/read', { cwd, includeLayers: false });
    requireCodexWorkerConfiguration(state.config);
    const opened = await client.request('thread/start', { cwd, model, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'never' });
    if (opened.thread?.ephemeral !== true || opened.thread.path != null || opened.model !== model ||
        opened.approvalPolicy !== 'never' || opened.sandbox?.type !== 'readOnly') {
      throw new Error('The worker thread did not start with the isolated settings');
    }
    if (prompt === undefined) return { state: 'worker-ready', model: opened.model, ephemeral: true };
    const threadId = opened.thread.id;
    const frames = [];
    const completed = Promise.withResolvers();
    unsubscribe = client.subscribe((frame) => {
      if (frame.params?.threadId !== threadId) return;
      if (['turn/started', 'turn/completed', 'item/completed', 'thread/tokenUsage/updated'].includes(frame.method)) frames.push(frame);
      if (frame.method === 'turn/completed') completed.resolve(frame.params.turn);
    });
    attempted = true;
    const { turn } = await client.request('turn/start', {
      threadId, effort, input: [{ type: 'text', text: prompt }], outputSchema: planSchema, turnTrigger: 'meditation-memory',
    });
    const result = await Promise.race([completed.promise, client.ended, delay(timeoutMs, undefined, { ref: false })]);
    if (!result) return { state: 'uncertain', reason: 'worker-completion-not-observed' };
    if (result.id !== turn.id || result.status !== 'completed') {
      return { state: 'uncertain', reason: failedTurnReason(result.error) };
    }
    const matching = frames.filter((frame) => nativeTurnId(frame) === turn.id);
    const items = matching.filter(({ method }) => method === 'item/completed').map(({ params }) => params.item);
    const answers = items.filter(({ type, phase }) => type === 'agentMessage' && phase !== 'commentary');
    if (matching.filter(({ method }) => method === 'turn/started').length !== 1 ||
        items.some(({ type }) => !plainCodexItems.has(type)) || answers.length !== 1 || typeof answers[0].text !== 'string') {
      return { state: 'uncertain', reason: 'worker-did-not-return-an-isolated-plan' };
    }
    const usage = matching.findLast(({ method }) => method === 'thread/tokenUsage/updated')?.params.tokenUsage;
    return { text: answers[0].text, turn: turn.id, usage: usage && { ...usage.last, modelContextWindow: usage.modelContextWindow } };
  } catch (error) {
    return { state: attempted ? 'uncertain' : 'not-dispatched', reason: error.message };
  } finally {
    unsubscribe?.();
    await client.close();
  }
}

async function workerOptions(config, directory) {
  const executable = await requireCodexExecutable(config.codex.executable);
  const cwd = join(directory, 'codex-worker');
  await fs.mkdir(cwd, { recursive: true });
  return { ...config.codex, executable, home: config.bindings.home, cwd, timeoutMs: config.policy.wakeTimeoutMs };
}

async function observeCodexSource(source) {
  const stateOnDisk = () => statSync(source.archive, { bigint: true });
  const original = stateOnDisk();
  const version = fileVersion(original);
  const changed = () => version !== fileVersion(stateOnDisk());
  let snapshot;
  try { snapshot = await readCodexSnapshot(source); }
  catch (error) {
    if (changed()) return;
    throw error;
  }
  return () => ({
    status: snapshot.inTurn || !Number.isFinite(snapshot.idleSince) || changed() ? 'busy' : 'idle',
    idleSince: snapshot.idleSince, usage: snapshot.usage,
    model: snapshot.model, compactedAt: snapshot.compactedAt,
    archiveIdentity: [original.dev, original.ino].join(':'), archiveSize: Number(original.size),
  });
}

function snapshotReviewRange(turns, after, last, state, budget) {
  let through = after;
  let lastVisible = after;
  let bytes = 2;
  const missing = [];
  for (const turn of turns) {
    if (turn.through > last.through) break;
    const supplemental = turn.messages.filter(({ at, interrupted }) => interrupted === true || at <= state.compactedAt);
    const added = supplemental.length ? Buffer.byteLength(JSON.stringify(supplemental)) - 2 + Number(missing.length > 0) : 0;
    if (added && bytes + added > budget) break;
    bytes += added;
    missing.push(...supplemental);
    through = turn.through;
    lastVisible = turn.messages.at(-1).at;
  }
  return {
    through, lastVisible, missing, model: state.model, usage: state.usage,
    archiveIdentity: state.archiveIdentity, archiveSize: state.archiveSize,
  };
}

async function pollForReview({ source, memoryRoot, date, policy, readState, checkOnly }) {
  const observed = readState();
  const readiness = wakeDecision(observed, Date.now(), policy);
  // The next natural turn can have more room after compaction.
  if (!checkOnly && readiness.state !== 'ready' && readiness.state !== 'insufficient-context') {
    if (readiness.state !== 'idle-countdown') return readiness;
    const pending = await readPendingReview({ ...source, memoryRoot });
    if (pending?.after !== source.after) return readiness;
  }
  let archive;
  try { archive = await readDialogue(source); }
  catch (error) {
    if (readState().status === 'busy') return { state: 'busy' };
    throw error;
  }
  if (readState().status === 'busy') return { state: 'busy' };
  const last = archive.turns.findLast(({ messages }) => messages.some(({ role }) => role === 'user'));
  if (checkOnly) return { state: 'checked', date, cursor: source.after, through: last?.through, readiness };
  if (!last) return { state: 'no-increment', through: archive.completeThrough };
  const memoryFile = await fs.stat(join(memoryRoot, 'importantMemory.md')).catch(missing);
  if (readState().status === 'busy') return { state: 'busy' };
  const budget = policy.maxMaterialBytes - (memoryFile?.size ?? 0) - policy.reserveTokens;
  const snapshot = snapshotReviewRange(archive.turns, source.after, last, observed, budget);
  return registerPendingReview({ ...source, memoryRoot, date, through: last.through, snapshot });
}

async function codexMeditationTick(config, file, { checkOnly }) {
  const memoryRoot = config.bindings?.memoryRoot;
  const bound = config.bindings?.codex;
  const date = today(config.timeZone);
  const memoryEnabled = config.meditationEnabled !== false && config.enabled === true && config.codex?.enabled === true;
  const passiveReview = config.codex?.reviewMode === 'next-turn';
  const refreshEnabled = config.importantPrompt?.enabled === true;
  if (!memoryEnabled && !refreshEnabled) return { state: 'disabled' };
  if (memoryEnabled && !passiveReview && checkOnly) await requireCodexExecutable(config.codex.executable);
  const prior = memoryEnabled && await readDailyAttempt({ memoryRoot, ...bound, date });
  if (prior && !checkOnly && !refreshEnabled) return { state: 'daily-limit', attemptStatus: prior.status };

  const promptBound = config.promptBinding ?? bound;
  let promptState;
  let refresh;
  if (refreshEnabled) {
    promptState = await observeCodexSource(promptBound);
    if (!promptState) return { state: 'busy' };
    const readiness = wakeDecision(promptState(), Date.now(), config.policy);
    if (!checkOnly && readiness.state === 'ready') {
      const store = new ImportantPromptStore(config.importantPrompt.stateFile);
      try { refresh = store.register(promptBound, 'meditation-trigger:' + date); }
      finally { store.close(); }
    }
    if (!memoryEnabled) return { state: checkOnly ? 'checked-prompt-only' : 'important-prompt-only', date,
      readiness, pending: refresh?.pending };
  }
  if (prior && !checkOnly) return { state: 'daily-limit', attemptStatus: prior.status, promptRefreshPending: refresh?.pending };
  const source = await sourceAtCursor(bound, memoryRoot);
  const sameSource = promptState && promptBound.sessionId === source.sessionId && promptBound.archive === source.archive;
  const receiveState = sameSource ? promptState : await observeCodexSource(source);
  if (!receiveState) return { state: 'busy' };
  if (passiveReview) {
    if (!checkOnly && receiveState().status === 'idle') {
      const recovery = await recoverMemoryWrites(memoryRoot, source, { passiveReview: true }) ??
        await recoverRecordedCodexReview(source, memoryRoot);
      if (recovery) return recovery;
    }
    return pollForReview({ source, memoryRoot, date, policy: config.policy, readState: receiveState, checkOnly });
  }
  if (checkOnly) {
    const materials = await prepareMaterials({ source, memoryRoot, date, maxBytes: config.policy.maxMaterialBytes });
    return { state: 'checked', date, cursor: source.after, messages: materials.messages.length, range: materials.range,
      readiness: wakeDecision(receiveState(), Date.now(), config.policy) };
  }
  const rules = await fs.readFile(join(project, 'CHANGE-PLAN.md'), 'utf8');
  const directory = dirname(file);
  return runAutomaticMeditation({ source, memoryRoot, date, rules, policy: config.policy, readState: receiveState,
    generate: async ({ prompt }) => {
      let options;
      try {
        const current = await readJson(file).catch(missing);
        if (current?.enabled !== true || current.codex?.enabled !== true || current.codex.reviewMode === 'next-turn') {
          return { state: 'not-dispatched' };
        }
        options = await workerOptions(config, directory);
        const backup = await fs.mkdtemp(join(directory, 'codex-' + date + '-'));
        await backupMemory(memoryRoot, backup, date);
      } catch (error) { return { state: 'not-dispatched', reason: error.message }; }
      if (receiveState().status !== 'idle') return { state: 'not-dispatched', reason: 'source-resumed' };
      return generateInCodexWorker({ ...options, prompt });
    },
  });
}

export async function codexTick(config, file, options) {
  const result = await codexMeditationTick(config, file, options);
  if (!networkRecoveryEnabled(config, 'codex')) return result;
  let recovery;
  try {
    const source = config.bindings.codex;
    recovery = options.checkOnly ? await checkCodexRecoveryHost(config, source) : await runCodexNetworkRecovery({
      source, settings: config, file: join(dirname(file), 'network-recovery.sqlite'),
      readSettings: async () => {
        const current = await readJson(file).catch(missing);
        if (!networkRecoveryEnabled(current, 'codex')) return current;
        return { ...current, networkRecovery: { ...current.networkRecovery,
          codexConnectionFile: current.networkRecovery.codexConnectionFile ?? config.networkRecovery.codexConnectionFile } };
      },
    });
  } catch (error) {
    recovery = { state: 'error', message: error.message };
  }
  return { ...result, recovery };
}

if (import.meta.main) {
  const [mode, settingsFile] = process.argv.slice(2);
  const file = settingsFile && resolve(settingsFile);
  try {
    if (!file || !['--check', '--tick', '--check-worker'].includes(mode)) throw new Error('Usage: node codex-daily.mjs --check|--tick|--check-worker <settings-file>');
    const config = await loadDailySettings(file, { host: 'codex' });
    let result;
    const memoryEnabled = config?.meditationEnabled === true && config.codex?.enabled === true;
    if (!memoryEnabled && !config?.importantPrompt?.enabled && !networkRecoveryEnabled(config, 'codex')) result = { state: 'disabled' };
    else if ((!memoryEnabled || config.codex?.reviewMode === 'next-turn') && mode === '--check-worker') result = { state: 'memory-worker-disabled' };
    else if (mode === '--check-worker') {
      const options = await workerOptions(config, dirname(file));
      const probe = await generateInCodexWorker(options);
      if (probe.state !== 'worker-ready') throw new Error(probe.reason);
      result = probe;
    } else result = await codexTick(config, file, { checkOnly: mode === '--check' });
    const record = JSON.stringify({ at: new Date().toISOString(), host: 'codex', ...result });
    if (mode === '--tick') await fs.appendFile(join(dirname(file), 'codex-status.jsonl'), record + '\n');
    console.log(record);
  } catch (error) {
    const record = JSON.stringify({ at: new Date().toISOString(), host: 'codex', state: 'error', message: error.message });
    if (mode === '--tick' && file) await fs.appendFile(join(dirname(file), 'codex-status.jsonl'), record + '\n').catch(() => {});
    console.error(record);
    process.exitCode = 1;
  }
}
