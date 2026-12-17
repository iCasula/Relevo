// A subscription's own models reach the apps with an id, whatever the saved state holds. One without it left the
// iPhone on «Connecting…»: the app couldn't read that model and dropped the whole snapshot.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Host } from '../lib/host.mjs';
import { modelList } from '../lib/accounts.mjs';

/** A host that has just read this state from disk. */
function loaded(accountList) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-models-'));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ serverId: 'relevo-test', secret: 'c2VjcmV0', accountList }));
  const host = Object.create(Host.prototype);
  Object.assign(host, { config: { dataDir: dir, threadsDir: dir, readOnly: true, bins: {}, agentEnv: {}, providers: [] }, threads: new Map(), interrupted: new Set(), log() {} });
  host._loadState();
  return host;
}
const own = (models) => ({ id: 'A1', type: 'api', preset: 'custom', name: 'Local', baseURL: 'http://127.0.0.1:8080', models });
const sent = (host) => JSON.parse(JSON.stringify(host._remoteAccount(host.accounts[0]))).models;

test('a model saved as a bare name is read as its id', () => {
  const host = loaded([own(['local-model'])]);
  assert.deepEqual(host.state.accountList[0].models, [{ id: 'local-model', name: 'local-model' }]);
  assert.deepEqual(sent(host).map((m) => m.id), ['default', 'local-model']);
  assert.match(sent(host)[0].name, /local-model/, 'the default says which model it is');
  assert.deepEqual(JSON.parse(JSON.stringify(host._accountDefs()))[0].models, ['local-model']);
});

test('a model without an id is never sent, and the others stay', () => {
  const host = loaded([own([{}, null, { name: 'no id' }, { id: 'good', name: 'Good' }])]);
  assert.deepEqual(sent(host).map((m) => m.id), ['default', 'good']);
});

test('with nothing readable left, the account has no models of its own', () => {
  const host = loaded([own([null])]);
  assert.equal('models' in host.state.accountList[0], false);
  assert.ok(sent(host).every((m) => m.id && m.name));
});

test('an agent that reports a model without an id does not reach the apps with it', () => {
  const host = loaded([own(['local-model'])]);
  host.accounts[0].models = [{ id: 'default', name: 'Default' }, { name: 'broken' }];
  assert.deepEqual(sent(host).map((m) => m.id), ['default']);
});

test('what is not a list is no models', () => {
  for (const x of [undefined, null, 'a', {}]) assert.deepEqual(modelList(x), []);
});
