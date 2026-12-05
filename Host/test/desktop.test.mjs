// The desktop app's background part makes way for a new one after an update. An open window keeps its socket,
// so stopping must not wait for the window to leave: it used to, and the update never came back.

import './spanish.mjs';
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

// MARK: - A host on another machine updates from a paired device

test('a paired device looks for a new version of a host and installs it; the snapshot carries where it stands', async () => {
  const { Host } = await import('../lib/host.mjs');
  let broadcasts = 0, checks = 0, applied = 0, restarted = 0;
  const h = { config: { version: '0.7.62' }, log() {}, _broadcastSnapshot() { broadcasts++; }, pendingRestart: null };
  for (const k of ['setUpdate', 'hostUpdate']) h[k] = Host.prototype[k];

  // Not running as a service (a development run, the Mac app): it says so instead of doing nothing.
  assert.throws(() => h.hostUpdate('check'), /no corre como servicio/);

  h.updater = {
    check: async () => { checks++; h.setUpdate({ latest: 'v0.7.65', available: true, checkedAt: 1, error: null }); },
    apply: async () => { applied++; h.setUpdate({ applying: false, available: false, pendingRestart: { version: '0.7.65', busy: 2 } }); h.pendingRestart = { version: '0.7.65' }; },
    restartNow: () => { restarted++; },
  };
  h.setUpdate({});
  assert.deepEqual(h.update, { current: '0.7.62' });

  // Nothing to install until a check found one.
  assert.throws(() => h.hostUpdate('apply'), /No hay una versión nueva/);
  const found = await h.hostUpdate('check');
  assert.equal(checks, 1);
  assert.deepEqual(found.update, { current: '0.7.62', latest: 'v0.7.65', available: true, checkedAt: 1, error: null });
  // Installing answers at once; the rest reaches every device with the snapshot.
  const before = broadcasts;
  assert.deepEqual(h.hostUpdate('apply'), { started: true, version: 'v0.7.65' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(applied, 1);
  assert.ok(broadcasts > before);
  assert.deepEqual(h.update.pendingRestart, { version: '0.7.65', busy: 2 });
  assert.throws(() => h.hostUpdate('apply'), /No hay una versión nueva/, 'already installed, waiting to restart');
  // Restart without waiting for the agents: only when an update is waiting.
  h.hostUpdate('restartNow');
  assert.equal(restarted, 1);
  h.pendingRestart = null;
  assert.throws(() => h.hostUpdate('restartNow'), /No hay ninguna actualización esperando/);
  assert.throws(() => h.hostUpdate('borrar'), /Acción desconocida/);
  // While it installs, a second request doesn't start another.
  h.setUpdate({ applying: true, available: true, pendingRestart: undefined });
  assert.throws(() => h.hostUpdate('apply'), /Ya se está instalando/);
});

// MARK: - A message for an agent mid-turn: steered where its CLI can, cut and restarted where it can't

test('«send now» steers a running Codex turn instead of cutting it, and falls back to cutting', async () => {
  const { Host } = await import('../lib/host.mjs');
  const { CodexSession } = await import('../lib/codex.mjs');
  const wait = () => new Promise((r) => setTimeout(r, 5));
  const stand = (agent) => {
    const items = [], started = [];
    const rt = { isRunning: true };
    const h = { agents: new Map([['T', agent]]), _rt: () => rt, _append: (t, it) => { items.push(it); return it; }, _changed() {}, _startTurn: (t, text) => started.push(text) };
    h.sendNow = Host.prototype.sendNow;
    return { h, rt, items, started, t: { id: 'T' } };
  };

  // It can: the message is delivered, the turn goes on, and the thread shows it as steered.
  let steered = [], interrupts = 0;
  let s = stand({ steer: async (text) => { steered.push(text); return true; }, interrupt: () => { interrupts++; } });
  s.h.sendNow(s.t, 'No toques el driver: solo el perfil', { from: { name: 'Orquestador' }, prompt: '[Orquestador · urgente]\nNo toques el driver: solo el perfil' });
  await wait();
  assert.deepEqual(steered, ['[Orquestador · urgente]\nNo toques el driver: solo el perfil'], 'the agent gets the full prompt');
  assert.equal(interrupts, 0);
  assert.equal(s.rt.sendNow ?? null, null);
  assert.deepEqual(s.items.map((i) => [i.kind, i.text, i.steered]), [['user', 'No toques el driver: solo el perfil', true]]);
  assert.match(s.rt.statusLine, /Orquestador le ha redirigido sin cortar el turno/);

  // It refuses (an older CLI, no turn to steer): cut and restart with the message, as before.
  interrupts = 0;
  s = stand({ steer: async () => false, interrupt: () => { interrupts++; } });
  s.h.sendNow(s.t, 'para');
  await wait();
  assert.equal(interrupts, 1);
  assert.equal(s.rt.sendNow, 'para');
  assert.deepEqual(s.items, []);
  // It can't at all (Claude, Antigravity today): cut at once.
  interrupts = 0;
  s = stand({ interrupt: () => { interrupts++; } });
  s.h.sendNow(s.t, 'para');
  assert.equal(interrupts, 1);
  // The turn ended while the request was on its way: an ordinary new turn.
  s = stand({ steer: async () => true, interrupt() {} });
  s.h.sendNow(s.t, 'sigue con esto');
  s.rt.isRunning = false;
  await wait();
  assert.deepEqual(s.started, ['sigue con esto']);
  assert.deepEqual(s.items, []);

  // The request Codex gets: the running turn as a precondition, the message as its input.
  const calls = [];
  const c = Object.create(CodexSession.prototype);
  Object.assign(c, { threadId: 'th1', turnId: 'tu1', turnActive: true, rpc: { request: async (method, params) => { calls.push({ method, params }); return { result: { turnId: 'tu1' } }; } } });
  assert.equal(await c.steer('hola'), true);
  assert.deepEqual(calls, [{ method: 'turn/steer', params: { threadId: 'th1', expectedTurnId: 'tu1', input: [{ type: 'text', text: 'hola', text_elements: [] }] } }]);
  c.rpc = { request: async () => ({ error: { message: 'Method not found' } }) };
  assert.equal(await c.steer('hola'), false);
  c.turnActive = false;
  assert.equal(await c.steer('hola'), false);
});
