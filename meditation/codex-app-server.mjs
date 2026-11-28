import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

function codexRpc(write, { respondToServerRequests = true } = {}) {
  const pending = new Map();
  const listeners = new Set();
  const ended = Promise.withResolvers();
  let serial = 0;
  let failure;

  function fail(error) {
    if (failure) return;
    failure = error;
    for (const { reject } of pending.values()) reject(error);
  }

  function end(error) {
    fail(error);
    ended.resolve();
  }

  function send(frame) {
    if (failure) throw failure;
    write(JSON.stringify({ jsonrpc: '2.0', ...frame }));
  }

  function receive(line) {
    try {
      const frame = JSON.parse(line);
      if (frame.id !== undefined && frame.method) {
        if (respondToServerRequests) {
          send({ id: frame.id, error: { code: -32601, message: 'The meditation client does not authorize tool requests' } });
        }
      } else if (frame.id !== undefined) {
        const call = pending.get(frame.id);
        if (call && frame.error) {
          const error = new Error(`${call.method} rejected by Codex App Server (${frame.error.code})`);
          error.code = frame.error.code;
          call.reject(error);
        } else call?.resolve(frame.result);
      } else if (frame.method) {
        for (const listener of listeners) listener(frame);
      }
    } catch (error) { fail(error); }
  }

  const client = {
    ended: ended.promise,
    notify: (method, params) => send({ method, params }),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async request(method, params, timeoutMs = 10_000) {
      const id = ++serial;
      const call = Promise.withResolvers();
      pending.set(id, { ...call, method });
      const timer = setTimeout(() => call.reject(new Error(`${method} timed out`)), timeoutMs);
      try {
        send({ id, method, params });
        return await call.promise;
      } finally {
        clearTimeout(timer);
        pending.delete(id);
      }
    },
  };
  return { client, receive, fail, end };
}

export function startCodexAppServer(executable, args, cwd, env) {
  const child = spawn(executable, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout });
  const rpc = codexRpc((frame) => child.stdin.write(frame + '\n'));
  let exited = false;
  const end = (error) => { exited = true; rpc.end(error); };
  lines.on('line', rpc.receive);
  child.stderr.resume();
  child.stdin.on('error', rpc.fail);
  child.once('error', end);
  child.once('exit', (code, signal) => end(new Error(`Codex App Server exited (${code ?? signal})`)));
  return {
    ...rpc.client,
    async close() {
      child.stdin.end();
      await Promise.race([rpc.client.ended, delay(3000, undefined, { ref: false })]);
      if (!exited) {
        child.kill();
        await Promise.race([rpc.client.ended, delay(3000, undefined, { ref: false })]);
      }
      lines.close();
      if (!exited) throw new Error('The owned Codex App Server did not exit');
    },
  };
}

export async function connectCodexAppServer({ url, token }, options) {
  const endpoint = new URL(url);
  if (endpoint.protocol !== 'ws:' || endpoint.hostname !== '127.0.0.1' || !endpoint.port || endpoint.pathname !== '/' ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      typeof token !== 'string' || !/^[A-Za-z0-9_-]{32,512}$/.test(token)) throw new Error('Expected an authenticated Codex loopback endpoint');
  const socket = new WebSocket(endpoint, { headers: { Authorization: `Bearer ${token}` } });
  const rpc = codexRpc((frame) => socket.send(frame), options);
  socket.addEventListener('message', ({ data }) => rpc.receive(data));
  socket.addEventListener('error', () => rpc.end(new Error('Codex App Server connection failed')), { once: true });
  socket.addEventListener('close', () => rpc.end(new Error('Codex App Server connection closed')), { once: true });
  try {
    const joined = await Promise.race([
      once(socket, 'open', { signal: AbortSignal.timeout(5000) }).then(() => true), rpc.client.ended,
    ]);
    if (!joined) throw new Error('Could not connect to the authorized Codex App Server');
  } catch (error) { socket.close(); throw error; }
  return {
    ...rpc.client,
    async close() {
      socket.close();
      await Promise.race([rpc.client.ended, delay(1000, undefined, { ref: false })]);
    },
  };
}

export async function initializeCodexAppServer(connection, name, options) {
  const client = await connectCodexAppServer(connection, options);
  try {
    await client.request('initialize', { clientInfo: { name, version: '0.1.0' }, capabilities: { experimentalApi: true } });
    client.notify('initialized');
    return client;
  } catch (error) {
    await client.close();
    throw error;
  }
}

export async function startSharedCodexAppServer({ executable, options, cwd, env, onStderr = () => {} }) {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));

  const token = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(token).digest('hex');
  const url = `ws://127.0.0.1:${port}`;
  const args = [...options, 'app-server', '--listen', url, '--ws-auth', 'capability-token', '--ws-token-sha256', digest];
  const child = spawn(executable, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  child.stderr.on('data', onStderr);
  const stopped = Promise.withResolvers();
  child.once('error', stopped.resolve);
  child.once('exit', stopped.resolve);
  async function close() {
    if (child.pid && child.exitCode == null && child.signalCode == null) {
      child.kill();
      await Promise.race([stopped.promise, delay(3000, undefined, { ref: false })]);
      if (child.exitCode == null && child.signalCode == null) throw new Error('The owned shared Codex App Server did not exit');
    }
  }

  try {
    const deadline = Date.now() + 12_000;
    do {
      if (!child.pid || child.exitCode != null || child.signalCode != null) throw new Error('The shared Codex App Server exited during startup');
      if ((await fetch(`http://127.0.0.1:${port}/readyz`, { signal: AbortSignal.timeout(400) }).catch(() => null))?.ok) {
        return { connection: { url, token }, close, stopped: stopped.promise };
      }
      await delay(70);
    } while (Date.now() < deadline);
    throw new Error('The shared Codex App Server did not become ready');
  } catch (error) {
    await close();
    throw error;
  }
}
