import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { get } from 'node:http';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { maintenanceSource } from './maintenance-origin.mjs';
import { sha256 } from './memory-files.mjs';
import { readArchiveText } from './read-dialogue.mjs';

const frameLimit = 16 * 1024 * 1024;
const codexStart = 'task_started';
const codeEnd = new Set(['task_complete', 'turn_aborted']);

export async function readLocalBridgeHealth(port) {
  return new Promise((resolve, reject) => {
    const request = get({ hostname: '127.0.0.1', port, path: '/api/health', agent: false, signal: AbortSignal.timeout(3500) }, async response => {
      try {
        if (response.statusCode !== 200) throw new Error('The local bridge health request failed');
        const chunks = [];
        let length = 0;
        for await (const chunk of response) {
          length += chunk.length;
          if (length > 16 * 1024) throw new Error('Unexpected local bridge health response');
          chunks.push(chunk);
        }
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) { reject(error); }
    });
    request.once('error', reject);
  });
}

export async function requireMeditationBridge(directory, port) {
  const state = await readLocalBridgeHealth(port);
  if (state.features?.meditation_filter !== sha256(await fs.realpath(directory))) {
    throw new Error('The live bridge has not enabled the meditation filter for this archive journal');
  }
}

async function replaceReceipt(path, content) {
  const temp = join(dirname(path), randomUUID() + '.tmp');
  const file = await fs.open(temp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(content) + '\n');
      await file.sync();
    } finally { await file.close(); }
    await fs.rename(temp, path);
  } finally {
    await fs.unlink(temp).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  }
}

function promptText(content) {
  return (content ?? []).filter(({ type }) => ['text', 'Text', 'input_text'].includes(type))
    .map(({ text }) => text).join('\n');
}

function codexRecord(row) {
  const payload = row.payload;
  if (row.type === 'event_msg') {
    if (payload.type === codexStart) return { start: payload.turn_id };
    if (codeEnd.has(payload.type)) return { end: payload.turn_id };
    if (payload.type === 'item_completed' && payload.item?.type === 'UserMessage' && (payload.item.client_id ?? payload.item.clientId)) {
      return { proof: payload.turn_id, prompt: promptText(payload.item.content) };
    }
  }
  if (row.type === 'response_item' && payload?.type === 'message') {
    return { role: payload.role, prompt: payload.role === 'user' ? promptText(payload.content) : undefined };
  }
  return {};
}

function dshRecord(row) {
  const { type, data } = row.event ?? row;
  if (type === 'turn/start') return { start: data.turn };
  if (type === 'turn/end') return { end: data.turn };
  if (type === 'user/message' && data.source?.kind === maintenanceSource) {
    return { role: 'user', proof: true, prompt: promptText(data.content) };
  }
  if (type === 'assistant/message' && data.message?.role === 'assistant') return { role: 'assistant', turn: data.turn };
  return {};
}

function matchingRecords(text, { host, promptSha }, expectedTurn) {
  const classify = host === 'codex' ? codexRecord : dshRecord;
  let turn;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const item = classify(JSON.parse(line));
    if (item.start != null) turn = { id: item.start, proof: false, input: false, records: [] };
    if (turn == null) continue;
    if (item.prompt !== undefined && sha256(item.prompt) === promptSha) {
      if (item.proof === true || item.proof === turn.id) turn.proof = true;
      if (item.role === 'user') {
        turn.input = true;
        turn.records.push(sha256(line));
      }
    }
    if (item.role === 'assistant' && (item.turn == null || item.turn === turn.id)) turn.records.push(sha256(line));
    if (item.end === turn.id) {
      if (turn.proof && turn.input && (expectedTurn == null || turn.id === expectedTurn)) return turn.records;
      turn = undefined;
    }
  }
}

export async function settleMeditationReceipt(path, expectedTurn) {
  const receipt = JSON.parse(await fs.readFile(path, 'utf8'));
  if (receipt.state === 'complete') return true;
  const end = (await fs.stat(receipt.archive)).size;
  if (end <= receipt.begin || end - receipt.begin > frameLimit) return false;
  const text = await readArchiveText(receipt.archive, { start: receipt.begin, end });
  if (!text.endsWith('\n')) return false;
  const records = matchingRecords(text, receipt, expectedTurn);
  if (!records) return false;
  await replaceReceipt(path, { ...receipt, state: 'complete', end, records });
  return true;
}

export async function protectMeditationTurn({ source, directory, port, prompt, wakeId, generate, flushAfter }) {
  if (!/^[a-f0-9]{64}$/.test(wakeId)) throw new Error('Expected a reserved meditation wake ID');
  try { await requireMeditationBridge(directory, port); }
  catch { return { state: 'not-dispatched', reason: 'bridge-filter-unavailable' }; }
  const archive = await fs.realpath(source.archive);
  const tail = await fs.open(archive, 'r');
  let begin;
  try {
    begin = (await tail.stat()).size;
    if (!begin) return { state: 'not-dispatched', reason: 'archive-empty' };
    if (source.host === 'codex') {
      const finalByte = Buffer.alloc(1);
      const { bytesRead } = await tail.read(finalByte, 0, 1, begin - 1);
      if (bytesRead !== 1 || finalByte[0] !== 10) return { state: 'not-dispatched', reason: 'archive-tail-incomplete' };
    }
  } finally { await tail.close(); }
  const path = join(directory, wakeId + '.json');
  await replaceReceipt(path, { version: 1, archive, host: source.host, state: 'pending', begin, promptSha: sha256(prompt) });
  const result = await generate();
  if (result.state === 'not-dispatched') {
    await fs.unlink(path);
    return result;
  }
  await flushAfter?.().catch(() => {});
  const deadline = Date.now() + 5000;
  do {
    if (await settleMeditationReceipt(path, result.turn).catch(() => false)) return result;
    await delay(125);
  } while (Date.now() < deadline);
  return { ...result, bridgeReceiptPending: path };
}
