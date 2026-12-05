// A Codex subscription signed in with an OpenAI API key: `codex login --with-api-key` in its own folder, the key
// through stdin (never in the arguments), and Relevo doesn't keep it.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Host } from '../lib/host.mjs';

test('a Codex subscription signs in with an API key through stdin, in its own folder', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-key-'));
  const home = path.join(dir, 'accounts', 'CX');
  const bin = path.join(dir, 'codex');
  // A stand-in codex: writes what it read and its arguments where the real one keeps its sign-in.
  fs.writeFileSync(bin, '#!/bin/sh\nread key\nprintf "%s|%s" "$*" "$key" > "$CODEX_HOME/auth.txt"\n');
  fs.chmodSync(bin, 0o755);
  const key = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123';
  const account = { id: 'CX', provider: 'codex', name: 'Codex API', bin, home, env: { ...process.env, CODEX_HOME: home } };
  const refreshed = [];
  const h = {
    state: { accountList: [{ id: 'CX', type: 'codex', name: 'Codex API' }] }, accountsById: new Map([['CX', account]]), config: { dataDir: dir, name: 'test' },
    _closeAgentsOf() {}, _accountsChanged() {}, _refreshAccount: async (a) => refreshed.push(a.id), _missingCLI: () => 'no',
  };
  await Host.prototype.loginWithKey.call(h, 'CX', key);
  assert.equal(fs.readFileSync(path.join(home, 'auth.txt'), 'utf8'), `login --with-api-key|${key}`);
  assert.equal(h.state.accountList[0].keyLogin, true);
  assert.equal(JSON.stringify(h.state).includes(key), false, 'Relevo keeps no copy');
  assert.deepEqual(refreshed, ['CX']);
  await assert.rejects(Host.prototype.loginWithKey.call(h, 'CX', 'hola'), /empieza por sk-/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a subscription changed while it was being checked gets its answer, and is checked again', async () => {
  const P = Host.prototype;
  let release;
  const probes = [];
  const mk = () => ({ id: 'CX', bin: 'codex', models: [], probe: () => { probes.push(1); return probes.length === 1 ? new Promise((r) => { release = r; }) : Promise.resolve({ loggedIn: true, plan: 'API de OpenAI · pago por uso', windows: [] }); } });
  const first = mk();
  const h = { config: {}, accountsById: new Map([['CX', first]]), _saveState() {}, _broadcastSnapshot() {}, _refreshAccount: P._refreshAccount };
  const running = h._refreshAccount(first);
  // Its sign-in changes meanwhile: the subscription is rebuilt (as _buildAccounts does) and asked again.
  const rebuilt = { ...mk(), refreshing: first.refreshing };
  h.accountsById.set('CX', rebuilt);
  await h._refreshAccount(rebuilt);
  release({ loggedIn: false, windows: [] });
  await running;
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(rebuilt.refreshing, false, 'not «comprobando» for good');
  assert.equal(rebuilt.status.loggedIn, true, 'the second look, after the new sign-in');
  assert.equal(probes.length, 2);
});
