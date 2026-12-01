// The desktop app's background part makes way for a new one after an update. An open window keeps its socket,
// so stopping must not wait for the window to leave: it used to, and the update never came back.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { startUIServer, closeUIServer, uiToken } from '../lib/ui-server.mjs';

const uiDir = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'ui');
const fakeGateway = () => ({ pages: new Set(), attach(p) { this.pages.add(p); p.on('close', () => this.pages.delete(p)); } });
const listening = (server) => new Promise((ok) => (server.listening ? ok() : server.once('listening', ok)));

/** A window: the page's socket, opened as the browser does (cookie, origin) and left open. */
function openWindow(port, token) {
  return new Promise((ok, fail) => {
    const req = http.request({
      host: '127.0.0.1', port, path: '/ws',
      headers: {
        Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, Cookie: `relevo_ui=${token}`,
        Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'),
      },
    });
    req.on('upgrade', (_res, socket) => { socket.on('error', () => {}); socket.resume(); ok(socket); });
    req.on('response', (res) => fail(new Error(`no upgrade: ${res.statusCode}`)));
    req.on('error', fail);
    req.end();
  });
}

test('the background part stops for an update with a window open, once, and frees the port', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-desktop-'));
  const port = 42000 + Math.floor(Math.random() * 8000);
  const gateway = fakeGateway();
  const server = startUIServer({ port, dataDir, uiDir, gateway });
  await listening(server);
  const socket = await openWindow(port, uiToken(dataDir));
  const windowClosed = new Promise((ok) => socket.once('close', ok));
  for (let i = 0; i < 50 && !gateway.pages.size; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(gateway.pages.size, 1, 'the window is attached');

  let calls = 0;
  const startedAt = Date.now();
  await new Promise((ok) => closeUIServer(server, gateway, () => { calls++; ok(); }, 3000));
  assert.ok(Date.now() - startedAt < 1500, `it doesn't wait for the window (took ${Date.now() - startedAt} ms)`);
  await windowClosed;
  assert.equal(gateway.pages.size, 0, 'the window was told to go');

  // The one that takes over can listen on the same port straight away.
  const next = net.createServer();
  await new Promise((ok, fail) => { next.once('error', fail); next.listen(port, '127.0.0.1', ok); });
  await new Promise((ok) => next.close(ok));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(calls, 1, 'the restart happens once');
});

test('a connection that will not close does not hold the restart past its limit', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-desktop-'));
  const port = 42000 + Math.floor(Math.random() * 8000);
  const server = startUIServer({ port, dataDir, uiDir, gateway: fakeGateway() });
  await listening(server);
  // A raw connection the server knows nothing about (no request yet): only the limit ends the wait.
  const stuck = net.connect(port, '127.0.0.1');
  await new Promise((ok) => stuck.once('connect', ok));
  let calls = 0;
  const startedAt = Date.now();
  await new Promise((ok) => closeUIServer(server, null, () => { calls++; ok(); }, 300));
  assert.ok(Date.now() - startedAt < 1500);
  stuck.destroy();
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(calls, 1);
});
