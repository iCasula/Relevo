// Gemini CLI (`gemini --experimental-acp`): your own Google sign-in in ~/.gemini, untouched, or an account added
// with a Gemini API key that pays per use, in a folder of its own (GEMINI_CLI_HOME) and authenticated with the key's
// method before its session. Fake keys only.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Host } from '../lib/host.mjs';
import { buildAccount, isSubscription } from '../lib/accounts.mjs';
import { ACPSession, acpProbe } from '../lib/acp.mjs';
import { classify } from '../lib/claude.mjs';
import { GEMINI_KEY_METHOD, geminiAuthMethod, geminiKeyEnv, geminiKeyProbe, geminiModels } from '../lib/gemini.mjs';

const FAKE_KEY = 'AIza-fake-key-for-tests-only';
const hostEnv = { PATH: '/bin', GEMINI_API_KEY: 'from-the-host', GOOGLE_API_KEY: 'vertex-from-the-host', GEMINI_FORCE_ENCRYPTED_FILE_STORAGE: 'true' };
const ctx = { bins: { gemini: '/bin/gemini' }, agentEnv: hostEnv, dataDir: '/tmp/relevo-gemini' };
const METHODS = { authMethods: [{ id: 'oauth-personal' }, { id: 'gemini-api-key' }, { id: 'vertex-ai' }, { id: 'gateway' }] };

test('the Gemini CLI account without a key runs as before: your own ~/.gemini, no authenticate call', () => {
  const a = buildAccount({ id: 'G', type: 'acp', preset: 'gemini', name: 'Gemini CLI' }, ctx);
  assert.equal(a.kind, 'acp:gemini');
  assert.equal(a.bin, '/bin/gemini');
  assert.deepEqual(a.args, ['--experimental-acp']);
  assert.deepEqual(a.env, hostEnv, 'the same environment as the host, nothing added or taken away');
  assert.equal(a.env.GEMINI_CLI_HOME, undefined);
  assert.equal(a.authenticate, undefined);
  assert.equal(a.usesAPIKey, undefined);
  assert.equal(a.probe, acpProbe);
  assert.equal(isSubscription(a), false);
});

test('a Gemini CLI account with an API key runs in its own folder with the key, and pays per use', () => {
  const a = buildAccount({ id: 'K', type: 'acp', preset: 'gemini', name: 'Gemini API', keyLogin: true, apiKey: FAKE_KEY }, ctx);
  const home = path.join('/tmp/relevo-gemini', 'accounts', 'K');
  assert.equal(a.home, home);
  assert.equal(a.env.GEMINI_CLI_HOME, home, "its .gemini is the account's, never your own");
  assert.equal(a.env.GEMINI_API_KEY, FAKE_KEY, "the account's key, not the host's");
  assert.equal(a.env.GOOGLE_API_KEY, undefined, "never billed to the host's Vertex AI key");
  assert.equal(a.env.GEMINI_FORCE_ENCRYPTED_FILE_STORAGE, undefined, "the system keychain, shared by every folder, stays out of it");
  assert.equal(a.env.PATH, '/bin');
  assert.equal(a.usesAPIKey, true);
  assert.equal(a.loginArgs, null);
  assert.equal(a.loginHint, 'Falta la API key o no es válida: Ajustes › Suscripciones');
  assert.equal(a.authenticate(METHODS), 'gemini-api-key');
  assert.equal(isSubscription(a), false);
  assert.equal(hostEnv.GEMINI_API_KEY, 'from-the-host', "the host's environment is not changed");
});

test('the key environment and method on their own', () => {
  const env = geminiKeyEnv({ A: '1', GOOGLE_API_KEY: 'x' }, '/h', undefined);
  assert.deepEqual(env, { A: '1', GEMINI_CLI_HOME: '/h', GEMINI_API_KEY: '' });
  assert.equal(GEMINI_KEY_METHOD, 'gemini-api-key');
  assert.equal(geminiAuthMethod({ authMethods: [{ id: 'oauth-personal' }] }), null, 'a Gemini CLI that takes no key');
  assert.equal(geminiAuthMethod(null), null);
});

test('only an agent that takes a key gets one: another ACP agent ignores `keyLogin`', () => {
  const a = buildAccount({ id: 'D', type: 'acp', preset: 'dsh', name: 'DeepSeek Harness', keyLogin: true, apiKey: FAKE_KEY }, ctx);
  assert.deepEqual(a.env, hostEnv);
  assert.equal(a.authenticate, undefined);
  assert.equal(a.usesAPIKey, undefined);
});

/** The part of the host that adds and lists accounts. */
function host() {
  const P = Host.prototype;
  const h = { accounts: [], accountsById: new Map(), state: { accountList: [] }, _accountsChanged() {}, _refreshAccount() {} };
  for (const k of ['_subscriptionOf', '_defFrom', 'addAccount', '_accountDefs']) h[k] = P[k];
  return h;
}

test('adding Gemini CLI with an API key needs the key, and its details never show it', () => {
  const h = host();
  assert.throws(() => h.addAccount({ type: 'acp', preset: 'gemini', keyLogin: true }), /Falta la API key/);
  const { accountId } = h.addAccount({ type: 'acp', preset: 'gemini', keyLogin: true, apiKey: ` ${FAKE_KEY} `, name: 'Gemini API' });
  const def = h.state.accountList.find((d) => d.id === accountId);
  assert.equal(def.keyLogin, true);
  assert.equal(def.apiKey, FAKE_KEY);
  assert.equal(def.preset, 'gemini');
  // The Gemini CLI account with your own sign-in can sit next to it.
  const plain = h.addAccount({ type: 'acp', preset: 'gemini' });
  assert.equal(h.state.accountList.find((d) => d.id === plain.accountId).keyLogin, undefined);
  // An agent that takes no key is added as it is.
  const dsh = h.addAccount({ type: 'acp', preset: 'dsh', keyLogin: true });
  assert.equal(h.state.accountList.find((d) => d.id === dsh.accountId).keyLogin, undefined);
  const defs = h._accountDefs();
  const shown = defs.find((d) => d.id === accountId);
  assert.equal(shown.hasKey, true);
  assert.equal(shown.keyLogin, true);
  assert.equal(JSON.stringify(defs).includes(FAKE_KEY), false, 'the key never leaves the host');
  assert.equal(defs.find((d) => d.id === plain.accountId).hasKey, undefined);
});

test("the check asks the Gemini API whether the key works, with the key in a header, never in the address", async () => {
  const calls = [];
  const answer = (status, body) => async (url, init) => { calls.push({ url, init }); return { status, ok: status < 300, json: async () => body }; };
  const ok = await geminiKeyProbe({ apiKey: FAKE_KEY, fetch: answer(200, { models: [] }) });
  assert.equal(ok.loggedIn, true);
  assert.equal(ok.payPerUse, true);
  assert.equal(ok.note, 'Pago por uso');
  assert.equal(ok.error, null);
  assert.match(calls[0].url, /^https:\/\/generativelanguage\.googleapis\.com\//);
  assert.equal(calls[0].url.includes(FAKE_KEY), false);
  assert.equal(calls[0].init.headers['x-goog-api-key'], FAKE_KEY);
  const bad = await geminiKeyProbe({ apiKey: FAKE_KEY, fetch: answer(400, { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }) });
  assert.equal(bad.loggedIn, false);
  assert.equal(bad.error, 'Google no ha aceptado la API key: API key not valid. Please pass a valid API key.');
  const down = await geminiKeyProbe({ apiKey: FAKE_KEY, fetch: async () => { throw new Error('offline'); } });
  assert.equal(down.loggedIn, true, "a check that couldn't be made doesn't sign it out");
  assert.equal(down.error, 'No he podido comprobar la API key: offline');
  const missing = await geminiKeyProbe({ apiKey: '', fetch: answer(200, {}) });
  assert.equal(missing.loggedIn, false);
  assert.equal(missing.error, 'Falta la API key: Ajustes › Suscripciones');
});

test("the check takes Gemini CLI's own models, and none when the key isn't accepted", async () => {
  const asked = [];
  const models = async (...a) => { asked.push(a); return [{ id: 'auto', name: 'Auto', detail: 'Let Gemini CLI decide' }, { id: 'gemini-2.5-pro', name: 'gemini-2.5-pro', detail: null }]; };
  const ok = await geminiKeyProbe({ apiKey: FAKE_KEY, bin: '/bin/gemini', args: ['--experimental-acp'], env: { E: '1' }, home: '/h', models, fetch: async () => ({ status: 200, ok: true, json: async () => ({}) }) });
  assert.deepEqual(ok.models.map((m) => m.id), ['default', 'auto', 'gemini-2.5-pro']);
  assert.equal(ok.models[0].name, 'Predeterminado');
  assert.deepEqual(asked, [['/bin/gemini', ['--experimental-acp'], { E: '1' }, '/h']]);
  const bad = await geminiKeyProbe({ apiKey: FAKE_KEY, bin: '/bin/gemini', models, fetch: async () => ({ status: 400, ok: false, json: async () => ({}) }) });
  assert.equal(bad.models, undefined);
  assert.equal(asked.length, 1, "Gemini CLI isn't started for a key Google refused");
  const silent = await geminiKeyProbe({ apiKey: FAKE_KEY, bin: '/bin/gemini', models: async () => null, fetch: async () => ({ status: 200, ok: true, json: async () => ({}) }) });
  assert.equal(silent.loggedIn, true);
  assert.equal(silent.models, undefined, 'the list it had stays');
});

test("Google's answer to a key that isn't valid is a sign-in problem", () => {
  assert.equal(classify('{"error":{"code":400,"message":"API key not valid. Please pass a valid API key.","status":"INVALID_ARGUMENT"}}'), 'auth');
  assert.equal(classify('reason: API_KEY_INVALID'), 'auth');
});

/**
 * A stand-in for Gemini CLI over ACP, as 0.66.0 behaves: its `.gemini` is under GEMINI_CLI_HOME, else under HOME;
 * `authenticate` deletes the cached Google sign-in when the method changes and saves the new one in its settings;
 * a session without a saved method is refused («Authentication required»).
 */
const FAKE_GEMINI = `
import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
const dir = path.join(process.env.GEMINI_CLI_HOME || process.env.HOME, '.gemini');
const settingsFile = path.join(dir, 'settings.json');
const read = () => { try { return JSON.parse(fs.readFileSync(settingsFile, 'utf8')); } catch { return {}; } };
const log = (m) => fs.appendFileSync(process.env.FAKE_LOG, m + '\\n');
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
log('env ' + JSON.stringify({ home: process.env.GEMINI_CLI_HOME ?? null, key: process.env.GEMINI_API_KEY ?? null }));
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  log(m.method + (m.params?.methodId ? ' ' + m.params.methodId : ''));
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, authMethods: ['oauth-personal', 'gemini-api-key', 'vertex-ai', 'gateway'].map((id) => ({ id })), agentCapabilities: { loadSession: true } } });
  else if (m.method === 'authenticate') {
    const s = read();
    if (s.security?.auth?.selectedType && s.security.auth.selectedType !== m.params.methodId) fs.rmSync(path.join(dir, 'oauth_creds.json'), { force: true });
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(settingsFile, JSON.stringify({ ...s, security: { auth: { selectedType: m.params.methodId } } }));
    send({ id: m.id, result: {} });
  } else if (m.method === 'session/new') {
    if (!read().security?.auth?.selectedType) send({ id: m.id, error: { code: -32000, message: 'Authentication required' } });
    else send({ id: m.id, result: { sessionId: 'S1', models: { currentModelId: 'auto', availableModels: [{ modelId: 'auto', name: 'Auto', description: 'Let Gemini CLI decide' }, { modelId: 'gemini-2.5-pro', name: 'gemini-2.5-pro' }] } } });
  } else if (m.method === 'session/prompt') {
    send({ method: 'session/update', params: { sessionId: 'S1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' } } } });
    setTimeout(() => send({ id: m.id, result: { stopReason: 'end_turn' } }), 50);
  }
});`;

async function turn(def) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-gemini-'));
  const userHome = path.join(dir, 'user');
  const own = path.join(userHome, '.gemini');
  fs.mkdirSync(own, { recursive: true });
  const ownSettings = JSON.stringify({ security: { auth: { selectedType: 'oauth-personal' } } });
  fs.writeFileSync(path.join(own, 'settings.json'), ownSettings);
  fs.writeFileSync(path.join(own, 'oauth_creds.json'), '{"refresh_token":"fake"}');
  const script = path.join(dir, 'gemini.mjs');
  const logFile = path.join(dir, 'log.txt');
  fs.writeFileSync(script, FAKE_GEMINI);
  fs.writeFileSync(logFile, '');
  const a = buildAccount(def, { bins: {}, agentEnv: { ...process.env, HOME: userHome, FAKE_LOG: logFile, GEMINI_API_KEY: 'from-the-host' }, dataDir: dir });
  const s = new ACPSession({ bin: process.execPath, args: [script], cwd: dir, env: a.env, agentName: a.agentName, loginHint: a.loginHint, authenticate: a.authenticate });
  const events = { text: '', failures: [] };
  s.on('textDelta', (_, d) => { events.text += d; });
  s.on('failure', (f) => events.failures.push(f));
  await new Promise((resolve) => { s.on('turnFinished', resolve); s.send('hi'); });
  s.close();
  const log = fs.readFileSync(logFile, 'utf8').trim().split('\n');
  const result = {
    ...events, log, home: a.home,
    ownSettings: fs.readFileSync(path.join(own, 'settings.json'), 'utf8'), ownSettingsBefore: ownSettings,
    ownCreds: fs.existsSync(path.join(own, 'oauth_creds.json')),
    accountSettings: (() => { try { return JSON.parse(fs.readFileSync(path.join(a.home, '.gemini', 'settings.json'), 'utf8')); } catch { return null; } })(),
  };
  fs.rmSync(dir, { recursive: true, force: true });
  return result;
}

test('a key account authenticates with its key in its own folder, and your own ~/.gemini stays as it was', async () => {
  const r = await turn({ id: 'K', type: 'acp', preset: 'gemini', name: 'Gemini API', keyLogin: true, apiKey: FAKE_KEY });
  assert.deepEqual(r.failures, []);
  assert.equal(r.text, 'hello');
  assert.deepEqual(r.log.slice(1), ['initialize', 'authenticate gemini-api-key', 'session/new', 'session/prompt']);
  assert.deepEqual(JSON.parse(r.log[0].slice(4)), { home: r.home, key: FAKE_KEY });
  assert.equal(r.accountSettings?.security?.auth?.selectedType, 'gemini-api-key', "the method is saved in the account's folder");
  assert.equal(r.ownSettings, r.ownSettingsBefore, 'your own settings are untouched');
  assert.equal(r.ownCreds, true, 'your own Google sign-in is still there');
});

test('the account without a key drives Gemini CLI with your own sign-in, as before', async () => {
  const r = await turn({ id: 'G', type: 'acp', preset: 'gemini', name: 'Gemini CLI' });
  assert.deepEqual(r.failures, []);
  assert.equal(r.text, 'hello');
  assert.deepEqual(r.log.slice(1), ['initialize', 'session/new', 'session/prompt'], 'no authenticate call');
  assert.deepEqual(JSON.parse(r.log[0].slice(4)), { home: null, key: 'from-the-host' });
  assert.equal(r.ownSettings, r.ownSettingsBefore);
  assert.equal(r.ownCreds, true);
});

test("a key account's models come from Gemini CLI itself, without a prompt, in the account's folder", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-gemini-'));
  const script = path.join(dir, 'gemini.mjs');
  const logFile = path.join(dir, 'log.txt');
  fs.writeFileSync(script, FAKE_GEMINI);
  fs.writeFileSync(logFile, '');
  const a = buildAccount({ id: 'K', type: 'acp', preset: 'gemini', name: 'Gemini API', keyLogin: true, apiKey: FAKE_KEY }, { bins: {}, agentEnv: { ...process.env, HOME: path.join(dir, 'user'), FAKE_LOG: logFile }, dataDir: dir });
  const models = await geminiModels(process.execPath, [script], a.env, a.home);
  assert.deepEqual(models, [{ id: 'auto', name: 'Auto', detail: 'Let Gemini CLI decide' }, { id: 'gemini-2.5-pro', name: 'gemini-2.5-pro', detail: null }]);
  assert.deepEqual(fs.readFileSync(logFile, 'utf8').trim().split('\n').slice(1), ['initialize', 'authenticate gemini-api-key', 'session/new'], 'no prompt');
  assert.equal(fs.existsSync(path.join(dir, 'user', '.gemini')), false, 'nothing written to your own ~/.gemini');
  assert.equal(await geminiModels('/nonexistent/gemini', [], {}, path.join(dir, 'x'), { timeout: 2_000 }), null);
  fs.rmSync(dir, { recursive: true, force: true });
});
