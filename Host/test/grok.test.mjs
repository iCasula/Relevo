// Grok Build (`grok agent stdio`): a subscription signed in with `grok login` in its own GROK_HOME, or an account
// added with an API key that pays per use, both driven over ACP with an `authenticate` call before the session.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Host } from '../lib/host.mjs';
import { buildAccount, isSubscription } from '../lib/accounts.mjs';
import { ACPSession } from '../lib/acp.mjs';
import { GROK_ARGS, grokAuthMethod, grokProbe } from '../lib/grok.mjs';

const ctx = { bins: { grok: '/bin/grok' }, agentEnv: { PATH: '/bin', XAI_API_KEY: 'xai-from-the-host' }, dataDir: '/tmp/relevo-grok' };

test('a Grok Build subscription runs `grok agent stdio` in its own GROK_HOME and signs in only in a terminal', () => {
  const a = buildAccount({ id: 'G', type: 'grok', name: 'Grok Build' }, ctx);
  assert.equal(a.kind, 'grok');
  assert.deepEqual(a.args, GROK_ARGS);
  assert.deepEqual(GROK_ARGS.slice(-2), ['agent', 'stdio']);
  assert.equal(a.env.GROK_HOME, path.join('/tmp/relevo-grok', 'accounts', 'G'));
  assert.equal(a.env.XAI_API_KEY, undefined, "a subscription never bills the host's API key instead");
  assert.equal(a.loginInTerminal, true);
  assert.deepEqual(a.loginArgs, ['login', '--device-auth']);
  assert.equal(isSubscription(a), true);
  assert.equal(a.authenticate({ authMethods: [{ id: 'xai.api_key' }, { id: 'cached_token' }] }), 'cached_token');
});

test('a Grok Build account with an API key pays per use and has no sign-in', () => {
  const a = buildAccount({ id: 'K', type: 'grok', name: 'Grok API', keyLogin: true, apiKey: 'xai-abc' }, ctx);
  assert.equal(a.env.XAI_API_KEY, 'xai-abc');
  assert.equal(a.usesAPIKey, true);
  assert.equal(a.loginArgs, null);
  assert.equal(isSubscription(a), false);
  assert.equal(a.authenticate({ authMethods: [{ id: 'cached_token' }, { id: 'xai.api_key' }] }), 'xai.api_key');
});

test('the authentication method is the one the account needs, or none', () => {
  assert.equal(grokAuthMethod({ authMethods: [{ id: 'xai.api_key' }] }), null, 'not signed in: no cached sign-in offered');
  assert.equal(grokAuthMethod({ authMethods: [{ id: 'cached_token' }] }, { apiKey: true }), null);
  assert.equal(grokAuthMethod(null), null);
});

test('one Grok subscription per host; an API key next to it is fine', () => {
  const P = Host.prototype;
  const sub = { id: 'G1', provider: 'grok', name: 'Grok Build', def: { id: 'G1', type: 'grok' }, status: { loggedIn: true } };
  const h = { accounts: [sub], accountsById: new Map([['G1', sub]]), state: { accountList: [sub.def] }, _accountsChanged() {}, _refreshAccount() {} };
  for (const k of ['_subscriptionOf', '_defFrom', 'addAccount']) h[k] = P[k];
  assert.throws(() => h.addAccount({ type: 'grok' }), /una sola suscripción por proveedor, y ya tienes «Grok Build»/);
  assert.throws(() => h.addAccount({ type: 'grok', keyLogin: true }), /Falta la API key/);
  const { accountId } = h.addAccount({ type: 'grok', keyLogin: true, apiKey: ' xai-k ', name: 'Grok API' });
  const def = h.state.accountList.find((d) => d.id === accountId);
  assert.equal(def.keyLogin, true);
  assert.equal(def.apiKey, 'xai-k');
});

test('the check reads the sign-in file, and an API key account needs its key', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-grok-'));
  fs.writeFileSync(path.join(dir, 'auth.json'), '{"token":"x"}');
  assert.equal((await grokProbe({ bin: '/nonexistent/grok', env: {}, cwd: dir, home: dir })).loggedIn, true);
  assert.equal((await grokProbe({ keyLogin: true, apiKey: 'xai-k', home: dir })).payPerUse, true);
  assert.equal((await grokProbe({ keyLogin: true, apiKey: null, home: dir })).loggedIn, false);
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A stand-in ACP agent: offers the methods in FAKE_METHODS and logs every request it gets. */
const FAKE_AGENT = `
import readline from 'node:readline';
import fs from 'node:fs';
const log = (m) => fs.appendFileSync(process.env.FAKE_LOG, m + '\\n');
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  log(m.method + (m.params?.methodId ? ' ' + m.params.methodId : ''));
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, authMethods: process.env.FAKE_METHODS.split(',').filter(Boolean).map((id) => ({ id })) } });
  else if (m.method === 'authenticate') send({ id: m.id, result: {} });
  else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 'S1' } });
  else if (m.method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: 'S1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } } } });
    setTimeout(() => send({ id: m.id, result: { stopReason: 'end_turn' } }), 50);
  }
});`;

async function run(methods) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-acp-'));
  const script = path.join(dir, 'agent.mjs');
  const logFile = path.join(dir, 'log.txt');
  fs.writeFileSync(script, FAKE_AGENT);
  fs.writeFileSync(logFile, '');
  const s = new ACPSession({ bin: process.execPath, args: [script], cwd: dir, env: { ...process.env, FAKE_LOG: logFile, FAKE_METHODS: methods }, agentName: 'Grok Build', loginHint: 'sign in', authenticate: (init) => grokAuthMethod(init) });
  const events = { text: '', failures: [] };
  s.on('textDelta', (_, d) => { events.text += d; });
  s.on('failure', (f) => events.failures.push(f));
  await new Promise((resolve) => { s.on('turnFinished', resolve); s.send('hi'); });
  s.close();
  const log = fs.readFileSync(logFile, 'utf8').trim().split('\n');
  fs.rmSync(dir, { recursive: true, force: true });
  return { ...events, log };
}

test('the ACP session authenticates before opening a session', async () => {
  const r = await run('xai.api_key,cached_token');
  assert.deepEqual(r.log, ['initialize', 'authenticate cached_token', 'session/new', 'session/prompt']);
  assert.equal(r.text, 'hello');
  assert.deepEqual(r.failures, []);
});

test('without the sign-in it needs, the turn fails as a sign-in problem and no session is opened', async () => {
  const r = await run('xai.api_key');
  assert.deepEqual(r.log, ['initialize']);
  assert.equal(r.failures[0]?.kind, 'auth');
  assert.equal(r.failures[0]?.message, 'sign in');
});
