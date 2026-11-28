import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { basename, isAbsolute, join } from 'node:path';

// The Windows desktop accepts a WebSocket URL. Its private route keeps the
// native bearer token at the local relay instead of passing it in the client URL.
export async function startCodexDesktopRelay(connection) {
  const upstream = new URL(connection.url);
  assert.equal(upstream.protocol, 'ws:');
  assert.equal(upstream.hostname, '127.0.0.1');
  const route = '/desktop-' + randomBytes(32).toString('hex');
  const sockets = new Set();
  let connected = 0;
  const gateway = createServer((_req, res) => { res.writeHead(404).end(); });
  gateway.on('connection', (socket) => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  gateway.on('upgrade', (req, downstream, head) => {
    if (req.url !== route || req.method !== 'GET' || req.headers.upgrade?.toLowerCase() !== 'websocket' || req.headers.origin) {
      downstream.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    const headers = { authorization: 'Bearer ' + connection.token, connection: 'Upgrade', upgrade: 'websocket' };
    for (const name of ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions']) {
      if (req.headers[name] !== undefined) headers[name] = req.headers[name];
    }
    const forwarding = request({ hostname: upstream.hostname, port: upstream.port, path: '/', headers });
    downstream.on('error', () => forwarding.destroy());
    downstream.once('close', () => forwarding.destroy());
    forwarding.setTimeout(4500, () => forwarding.destroy());
    forwarding.once('error', () => downstream.destroy());
    forwarding.once('response', (res) => { res.resume(); downstream.destroy(); });
    forwarding.once('upgrade', (res, socket, buffered) => {
      socket.setTimeout(0);
      socket.on('error', () => downstream.destroy());
      socket.once('close', () => { connected--; downstream.destroy(); });
      downstream.once('close', () => socket.destroy());
      const reply = ['HTTP/1.1 101 Switching Protocols'];
      for (let index = 0; index < res.rawHeaders.length; index += 2) reply.push(`${res.rawHeaders[index]}: ${res.rawHeaders[index + 1]}`);
      downstream.write(reply.concat('', '').join('\r\n'));
      if (buffered.length) downstream.write(buffered);
      if (head.length) socket.write(head);
      downstream.pipe(socket).pipe(downstream);
      connected++;
    });
    forwarding.end();
  });
  gateway.listen(0, '127.0.0.1');
  async function close() {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => gateway.close(resolve));
  }
  await once(gateway, 'listening');
  return { url: `ws://127.0.0.1:${gateway.address().port}${route}`, close, connected: () => connected };
}

export async function launchCodexDesktop({ url, cwd, threadId, env }) {
  assert.ok(process.platform === 'win32' && isAbsolute(process.env.LOCALAPPDATA ?? ''), 'The Windows desktop launcher needs the local application directory');
  const alias = join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'chatgpt-desktop.exe');
  const registered = await fs.realpath(await fs.readlink(alias));
  assert.equal(basename(registered).toLowerCase(), 'chatgpt.exe');
  const desktop = spawn(alias, ['codex://threads/' + threadId], {
    cwd, stdio: 'ignore', windowsHide: true, env: {
      ...env,
      CODEX_APP_SERVER_WS_URL: url, CODEX_APP_SERVER_FORCE_CLI: '0',
    },
  });
  await once(desktop, 'spawn');
  desktop.unref();
}

