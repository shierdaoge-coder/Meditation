import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { recordCodexMaintenanceTurn } from './apply-changes.mjs';
import { sha256 } from './memory-files.mjs';
import { readArchiveLines } from './read-dialogue.mjs';

const isolatedFeatures = ['apps', 'goals', 'hooks', 'image_generation', 'memories', 'multi_agent', 'multi_agent_v2', 'plugins', 'shell_tool', 'skill_mcp_dependency_install'];

export async function isolatedCodexOptions(home) {
  const config = await readFile(join(home, 'config.toml'), 'utf8');
  const servers = [...new Set([...config.matchAll(/^\s*\[mcp_servers\.([a-zA-Z0-9_-]+)(?:\.|\])/gm)].map((match) => match[1]))];
  return ['--sandbox', 'read-only', '--ask-for-approval', 'never', '-c', 'web_search="disabled"',
    ...isolatedFeatures.flatMap((feature) => ['--disable', feature]),
    ...servers.flatMap((server) => ['-c', 'mcp_servers.' + server + '.enabled=false'])];
}

export const planSchema = {
  type: 'object', required: ['changes'], additionalProperties: false,
  properties: {
    changes: {
      type: 'array', items: {
        anyOf: [
          { op: 'append', fields: ['text'] },
          { op: 'replace', fields: ['old', 'text'] },
          { op: 'remove', fields: ['old', 'reason'] },
        ].map(({ op, fields }) => ({
          type: 'object', additionalProperties: false, required: ['path', 'op', ...fields],
          properties: {
            path: { type: 'string' }, op: { type: 'string', enum: [op] },
            ...Object.fromEntries(fields.map((field) => [field, { type: 'string' }])),
          },
        })),
      },
    },
  },
};

function position(raw) {
  return Number.isSafeInteger(raw) && raw >= 0;
}

function windowUsage(window, last) {
  if (!position(window) || window === 0 || !position(last?.inputTokens) || !position(last?.outputTokens)) return;
  const used = Math.max(last.inputTokens + last.outputTokens, position(last.totalTokens) ? last.totalTokens : 0);
  return { window, used };
}

export function archiveUsage(info) {
  const last = info?.last_token_usage;
  return windowUsage(info?.model_context_window, {
    inputTokens: last?.input_tokens, outputTokens: last?.output_tokens, totalTokens: last?.total_tokens,
  });
}

export async function readCodexSnapshot({ sessionId, archive }) {
  let identified = false;
  let model;
  let effort;
  let usage;
  let idleSince;
  let inTurn = false;
  let compactedAt = -1;
  for await (const { text, line } of readArchiveLines(archive)) {
    if (!text.trim()) continue;
    const { type, payload, timestamp } = JSON.parse(text);
    if (!identified) {
      if (line !== 1 || type !== 'session_meta' || payload?.id !== sessionId) throw new Error('Codex archive identity mismatch');
      identified = true;
      continue;
    }
    if (type === 'turn_context') {
      if (model !== payload.model) usage = undefined;
      model = payload.model;
      effort = payload.effort;
    } else if (type === 'compacted') {
      compactedAt = line;
      usage = undefined;
    } else if (type === 'event_msg') {
      if (payload.type === 'task_started') inTurn = true;
      if (payload.type === 'token_count' && payload.info) usage = archiveUsage(payload.info);
      if (payload.type === 'task_complete' || payload.type === 'turn_aborted') {
        inTurn = false;
        idleSince = Date.parse(timestamp);
      }
    }
  }
  if (!identified) throw new Error('Codex archive identity mismatch');
  return { model, effort, usage: inTurn ? undefined : usage, idleSince, inTurn, compactedAt };
}

async function canonical(path) {
  if (typeof path !== 'string') throw new Error('Codex did not return a local path');
  if (process.platform !== 'win32') return realpath(path);
  const result = await realpath(path.startsWith('\\\\?\\') ? path.slice(4) : path);
  return result.toLowerCase();
}

export async function requireCodexThread(thread, { sessionId, archive, cwd }, status) {
  if (thread?.id !== sessionId || await canonical(thread.path) !== await canonical(archive) ||
      await canonical(thread.cwd) !== await canonical(cwd)) throw new Error('Codex returned a different target thread');
  if (status && thread.status?.type !== status) throw new Error(`The selected Codex thread must be ${status}`);
}

export function nativeTurnId(frame) {
  return frame.params?.turn?.id ?? frame.params?.turnId;
}

export const plainCodexItems = new Set(['userMessage', 'agentMessage', 'reasoning', 'plan', 'contextCompaction']);

export function requireCodexWorkerConfiguration(config) {
  if (Object.values(config.mcp_servers ?? {}).some((server) => server.enabled !== false) ||
      isolatedFeatures.some((feature) => config.features?.[feature] !== false) || config.web_search !== 'disabled') {
    throw new Error('Codex memory worker still has tools enabled');
  }
}
