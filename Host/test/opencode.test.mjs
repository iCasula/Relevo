// OpenCode, driven only over `opencode acp`: a subscription signed in with `opencode acp --login` in a terminal on
// the host, in its own data, state and config folders. The account's check is an ACP session without a prompt, whose
// model option lists its models and their efforts, and its modes (build and plan) and effort are config options.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Host } from '../lib/host.mjs';
import { Teams } from '../lib/team.mjs';
import { buildAccount, isSubscription } from '../lib/accounts.mjs';
import { ACPSession, effortValue } from '../lib/acp.mjs';
import { OPENCODE_ARGS, OPENCODE_LOGIN, effortsOf, opencodeProbe, readCatalog, usePrivateServer } from '../lib/opencode.mjs';

const ctx = { bins: { opencode: '/bin/opencode' }, agentEnv: { PATH: '/bin', OPENCODE_API_KEY: 'key-from-the-host', XDG_CONFIG_HOME: '/home/someone/.config' }, dataDir: '/tmp/relevo-opencode' };

test('an OpenCode subscription runs `opencode acp` with its own folders and signs in only in a terminal', () => {
  const a = buildAccount({ id: 'O', type: 'opencode', name: 'OpenCode' }, ctx);
  const home = path.join('/tmp/relevo-opencode', 'accounts', 'O');
  assert.equal(a.kind, 'opencode');
  assert.equal(a.Session, ACPSession);
  assert.deepEqual(a.args, ['acp']);
  assert.deepEqual(OPENCODE_ARGS, ['acp']);
  assert.equal(a.env.XDG_DATA_HOME, path.join(home, 'data'));
  assert.equal(a.env.XDG_STATE_HOME, path.join(home, 'state'));
  assert.equal(a.env.OPENCODE_CONFIG_DIR, path.join(home, 'config'));
  assert.equal(a.env.XDG_CONFIG_HOME, '/home/someone/.config', "the agent's commands keep the user's own settings");
  assert.equal(a.env.OPENCODE_API_KEY, undefined, "a subscription never bills the host's API key instead");
  assert.deepEqual(a.loginArgs, OPENCODE_LOGIN);
  assert.deepEqual(OPENCODE_LOGIN, ['acp', '--login'], "OpenCode's ACP sign-in, which runs its own auth login");
  assert.equal(typeof a.prepare, 'function', 'before the sign-in: its setting for a private server');
  assert.equal(a.loginInTerminal, true);
  assert.match(a.loginHint, /relevo-host login opencode/);
  assert.equal(a.listsModels, true);
  assert.equal(a.authenticate, undefined, 'OpenCode uses the sign-in it already has: no authenticate call');
  assert.equal(isSubscription(a), true);
});

test('one OpenCode subscription per host', () => {
  const P = Host.prototype;
  const sub = { id: 'O1', provider: 'opencode', name: 'OpenCode', def: { id: 'O1', type: 'opencode' }, status: { loggedIn: true } };
  const h = { accounts: [sub], accountsById: new Map([['O1', sub]]), state: { accountList: [sub.def] }, _accountsChanged() {}, _refreshAccount() {} };
  for (const k of ['_subscriptionOf', '_defFrom', 'addAccount']) h[k] = P[k];
  assert.throws(() => h.addAccount({ type: 'opencode' }), /una sola suscripción por proveedor, y ya tienes «OpenCode»/);
});

test("the check reads the plans and the models from a session's model option", () => {
  const options = [
    { id: 'model', category: 'model', currentValue: 'opencode/big-pickle', options: [
      { value: 'opencode/big-pickle', name: 'OpenCode Zen / Big Pickle' },
      { value: 'opencode-go/gpt-6-luna', name: 'OpenCode Go / GPT-6 Luna' },
      { value: 'opencode-go/kimi-k3', name: 'OpenCode Go / Kimi K3' },
    ] },
    { id: 'effort', category: 'thought_level', currentValue: 'default', options: [{ value: 'none' }, { value: 'low' }, { value: 'high' }, { value: 'default' }] },
  ];
  assert.deepEqual(readCatalog(options), {
    models: [{ id: 'opencode/big-pickle', name: 'OpenCode Zen / Big Pickle' }, { id: 'opencode-go/gpt-6-luna', name: 'OpenCode Go / GPT-6 Luna' }, { id: 'opencode-go/kimi-k3', name: 'OpenCode Go / Kimi K3' }],
    current: 'opencode/big-pickle',
    plans: ['OpenCode Go'],
  });
  assert.deepEqual(readCatalog([options[0]].map((o) => ({ ...o, options: o.options.slice(0, 1) }))).plans, [], 'signed out: only the free models of OpenCode Zen');
  assert.deepEqual(effortsOf(options), ['low', 'high']);
  assert.deepEqual(effortsOf([]), []);
});

/** A stand-in `opencode`: it logs how it was started and every ACP request; FAKE_SIGNED adds a plan's models. */
const FAKE_CLI = `
const fs = require('node:fs');
const readline = require('node:readline');
const log = (m) => fs.appendFileSync(process.env.FAKE_LOG, m + '\\n');
log('argv ' + process.argv.slice(2).join(' '));
if (process.env.FAKE_CRASH) process.exit(1);
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
const MODELS = { 'opencode/big-pickle': [], ...(process.env.FAKE_SIGNED ? { 'opencode-go/gpt-6-luna': ['none', 'low', 'medium', 'high', 'xhigh'], 'opencode-go/kimi-k3': [] } : {}) };
const NAMES = { 'opencode/big-pickle': 'OpenCode Zen / Big Pickle', 'opencode-go/gpt-6-luna': 'OpenCode Go / GPT-6 Luna', 'opencode-go/kimi-k3': 'OpenCode Go / Kimi K3' };
let model = 'opencode/big-pickle';
const options = () => [
  { id: 'model', category: 'model', currentValue: model, options: Object.keys(MODELS).map((value) => ({ value, name: NAMES[value] })) },
  ...(MODELS[model].length ? [{ id: 'effort', category: 'thought_level', currentValue: 'default', options: [...MODELS[model], 'default'].map((value) => ({ value, name: value })) }] : []),
  { id: 'mode', category: 'mode', currentValue: 'build', options: [{ value: 'build', name: 'build' }, { value: 'plan', name: 'plan' }] },
];
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  log(m.method === 'session/set_config_option' ? m.params.configId + '=' + m.params.value : m.method);
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [{ id: 'opencode-login', name: 'Login with opencode' }] } });
  else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 'ses_probe', configOptions: options() } });
  else if (m.method === 'session/set_config_option') { model = m.params.value; send({ id: m.id, result: { configOptions: options() } }); }
  else if (m.method === 'session/delete') send({ id: m.id, result: {} });
  else send({ id: m.id, error: { code: -32601, message: 'unknown' } });
});
`;

test('the check asks only `opencode acp`: a session without a prompt, its models and their efforts', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-opencode-'));
  const bin = path.join(dir, 'opencode');
  const logFile = path.join(dir, 'log.txt');
  fs.writeFileSync(bin, `#!${process.execPath}\n${FAKE_CLI}`);
  fs.chmodSync(bin, 0o755);
  const homes = { in: path.join(dir, 'in'), out: path.join(dir, 'out') };
  const probe = (home, extra = {}) => opencodeProbe({ bin, env: { ...process.env, FAKE_LOG: logFile, ...extra }, home });
  const log = () => fs.readFileSync(logFile, 'utf8').trim().split('\n');
  try {
    fs.writeFileSync(logFile, '');
    const signed = await probe(homes.in, { FAKE_SIGNED: '1' });
    assert.equal(signed.loggedIn, true);
    assert.equal(signed.plan, 'OpenCode Go');
    assert.equal(signed.note, 'OpenCode no informa de su cuota a otros programas');
    assert.deepEqual(signed.models, [
      { id: 'default', name: 'Predeterminado' },
      { id: 'opencode/big-pickle', name: 'OpenCode Zen / Big Pickle' },
      { id: 'opencode-go/gpt-6-luna', name: 'OpenCode Go / GPT-6 Luna', efforts: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'opencode-go/kimi-k3', name: 'OpenCode Go / Kimi K3' },
    ]);
    assert.deepEqual(log(), ['argv acp', 'initialize', 'session/new', 'model=opencode-go/gpt-6-luna', 'model=opencode-go/kimi-k3', 'model=opencode/big-pickle', 'session/delete'],
      'no prompt, so nothing is spent; back to its own model, and the session is deleted');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(homes.in, 'config', 'service.json'), 'utf8')), { disabled: true }, 'its sign-in runs on a private server');
    // The same models again: their efforts are known, so no model is chosen this time.
    fs.writeFileSync(logFile, '');
    assert.equal((await probe(homes.in, { FAKE_SIGNED: '1' })).models[2].efforts.length, 4);
    assert.deepEqual(log(), ['argv acp', 'initialize', 'session/new', 'session/delete']);
    // Signed out, OpenCode offers only its free models.
    fs.writeFileSync(logFile, '');
    const out = await probe(homes.out);
    assert.equal(out.loggedIn, false);
    assert.equal(out.error, 'OpenCode solo ofrece sus modelos gratuitos: para usar tu plan, ejecuta relevo-host login opencode en una terminal del host.');
    assert.ok(log().filter((l) => l.startsWith('argv')).every((l) => l === 'argv acp'), 'never any command but `opencode acp`');
    const crashed = await probe(homes.out, { FAKE_CRASH: '1' });
    assert.equal(crashed.loggedIn, null);
    assert.equal(crashed.error, 'No se ha podido preguntar a OpenCode si tiene la sesión iniciada');
    assert.equal((await opencodeProbe({ bin: path.join(dir, 'missing'), env: {}, home: homes.out })).loggedIn, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an existing service setting of the account is left as it is', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-opencode-svc-'));
  try {
    usePrivateServer(dir);
    const file = path.join(dir, 'config', 'service.json');
    fs.writeFileSync(file, '{"disabled": false}\n');
    usePrivateServer(dir);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"disabled": false}\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Relevo's effort is the agent's own level, the nearest below it, or its default", () => {
  const levels = ['low', 'medium', 'high', 'xhigh', 'default'];
  assert.equal(effortValue('high', levels), 'high');
  assert.equal(effortValue('max', levels), 'xhigh');
  assert.equal(effortValue('minimal', levels), 'low', 'below every level: its lowest');
  assert.equal(effortValue(null, levels), 'default');
  assert.equal(effortValue('high', []), null);
  assert.equal(effortValue(null, ['low', 'high']), null);
  assert.equal(effortValue('medium', ['max', 'high', 'default']), 'high');
});

/** A stand-in for `opencode acp`: modes and effort as config options, logging every request. */
const FAKE_AGENT = `
import readline from 'node:readline';
import fs from 'node:fs';
const log = (m) => fs.appendFileSync(process.env.FAKE_LOG, m + '\\n');
const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
const VARIANTS = { 'opencode-go/kimi-k3': [], 'opencode-go/gpt-6-luna': ['low', 'medium', 'high', 'xhigh'] };
let model = 'opencode-go/kimi-k3', effort = 'default', mode = 'build';
const options = () => [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: Object.keys(VARIANTS).map((value) => ({ value, name: 'OpenCode Go / ' + value })) },
  ...(VARIANTS[model].length ? [{ id: 'effort', name: 'Effort', category: 'thought_level', type: 'select', currentValue: effort, options: [...VARIANTS[model], 'default'].map((value) => ({ value, name: value })) }] : []),
  { id: 'mode', name: 'Session Mode', category: 'mode', type: 'select', currentValue: mode, options: [{ value: 'build', name: 'build', description: 'The default agent' }, { value: 'plan', name: 'plan', description: 'Reads and plans, edits nothing' }] },
];
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  log(m.method === 'session/set_config_option' ? m.params.configId + '=' + m.params.value : m.method);
  if (m.method === 'initialize') send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, authMethods: [{ id: 'opencode-login', name: 'Login with opencode' }] } });
  else if (m.method === 'session/new') send({ id: m.id, result: { sessionId: 'ses_1', configOptions: options() } });
  else if (m.method === 'session/set_config_option') {
    const { configId, value } = m.params;
    if (configId === 'model') { model = value; effort = 'default'; }
    if (configId === 'effort') effort = value;
    if (configId === 'mode') mode = value;
    send({ id: m.id, result: { configOptions: options() } });
  } else if (m.method === 'session/prompt') send({ id: m.id, result: { stopReason: 'end_turn' } });
});`;

test('a new session gets its mode, model and effort before its first prompt, and changes them later', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-opencode-acp-'));
  const script = path.join(dir, 'agent.mjs');
  const logFile = path.join(dir, 'log.txt');
  fs.writeFileSync(script, FAKE_AGENT);
  fs.writeFileSync(logFile, '');
  const s = new ACPSession({ bin: process.execPath, args: [script], cwd: dir, env: { ...process.env, FAKE_LOG: logFile }, model: 'opencode-go/gpt-6-luna', effort: 'high', mode: 'plan', agentName: 'OpenCode' });
  const models = [];
  s.on('models', (m) => models.push(m));
  const turn = () => new Promise((resolve) => { s.once('turnFinished', resolve); s.send('hola'); });
  const log = () => fs.readFileSync(logFile, 'utf8').trim().split('\n');
  try {
    await turn();
    assert.deepEqual(log(), ['initialize', 'session/new', 'mode=plan', 'model=opencode-go/gpt-6-luna', 'effort=high', 'session/prompt'], 'no authenticate: OpenCode uses its own sign-in');
    assert.deepEqual(models[0].map((m) => m.id), ['default', 'opencode-go/kimi-k3', 'opencode-go/gpt-6-luna']);
    assert.equal(models[0][2].name, 'OpenCode Go / opencode-go/gpt-6-luna');
    // Out of plan, back to the agent it opened with; an effort it lacks is its nearest level below.
    s.setMode('full');
    s.setEffort('max');
    await turn();
    assert.deepEqual(log().slice(6), ['mode=build', 'effort=xhigh', 'session/prompt']);
    s.setEffort(null);
    await turn();
    assert.deepEqual(log().slice(9), ['effort=default', 'session/prompt']);
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the auditor reads with an ACP agent's read tools and is refused what changes things", () => {
  const audit = (toolName, input = null) => {
    let chose = null;
    const req = {
      toolName, input, options: [{ id: 'once', label: 'Allow once', isAllow: true }, { id: 'always', label: 'Always allow', isAllow: true }, { id: 'reject', label: 'Reject', isAllow: false }],
      respond: (choice) => { chose = choice; },
    };
    Teams.prototype.auditApproval.call({}, {}, req);
    return chose;
  };
  assert.equal(audit('search', { pattern: 'TODO' }), 'once');
  assert.equal(audit('fetch', { url: 'https://example.com' }), 'once');
  assert.equal(audit('read', { filePath: 'README.md' }), 'once');
  assert.equal(audit('execute', { command: 'git log --oneline -5' }), 'once');
  assert.equal(audit('execute', { command: 'rm -rf build' }), 'reject');
  assert.equal(audit('edit', { filePath: 'README.md' }), 'reject');
});
