// The guard inside Antigravity: every action of a turn is judged before it runs, live, and none runs twice. A real
// host and the real hook script, with a stand-in agy that runs hooks and denies as a headless one does.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Host } from '../lib/host.mjs';
import { AntigravitySession } from '../lib/antigravity.mjs';
import { ensureGuardHook, guardDoor, guardRequest, ownFolders } from '../lib/agyguard.mjs';

const skip = process.platform === 'win32';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, ok, ms = 10_000) {
  for (const end = Date.now() + ms; !ok();) { if (Date.now() > end) assert.fail(`never happened: ${what}`); await wait(5); }
}

/**
 * The stand-in: carries out the actions its message lists («DO: a ;; b»), one after the other. «write X» is a
 * write_file, anything else a command. Nothing is run: what would have is written down. Before each one it runs the
 * hooks of the folders it was given, as agy does (unless NO_HOOKS): auto_approve and the skip flag let it through, a
 * deny stops only that one, and anything else is agy's normal check, which headless denies, and the turn ends there.
 */
const AGY = (log) => `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path'), { spawn } = require('node:child_process');
const argv = process.argv.slice(2);
const after = (flag) => argv.flatMap((a, i) => (a === flag ? [argv[i + 1]] : []));
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', async () => {
  const message = JSON.parse(input.trim()).message.content;
  const note = (o) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(o) + '\\n');
  const say = (o) => fs.writeSync(1, JSON.stringify(o) + '\\n');
  const step = (s) => say({ event: 'step_update', step_update: { conversation_id: 'c1', ...s } });
  const skips = argv.includes('--dangerously-skip-permissions');
  note({ what: 'start', skips });
  say({ event: 'init', conversation_id: 'c1' });
  const hook = (h, dir, call) => new Promise((done) => {
    const p = spawn('sh', ['-c', h.command], { cwd: dir, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', (code) => { try { done(code === 0 ? JSON.parse(out) : {}); } catch { done({}); } });
    p.stdin.end(JSON.stringify({ toolCall: call, cwd: process.cwd(), conversationId: 'c1', hookEventName: 'PreToolUse' }));
  });
  const list = (/DO: (.*)/.exec(message)?.[1] ?? 'echo retried').split(' ;; ');
  let i = 1;
  for (const what of list) {
    const file = /^write (.+)/.exec(what)?.[1];
    const name = file ? 'write_file' : 'run_command';
    const args = file ? { Path: file, Content: 'x' } : { CommandLine: what };
    const s = { step_index: ++i, step_type: 'tool', tool_name: name };
    step({ ...s, state: 'ACTIVE', tool_info: { parameters: args } });
    let decision = null, reason = null;
    if (!process.env.NO_HOOKS) for (const dir of after('--add-dir')) {
      const o = JSON.parse(fs.readFileSync(path.join(dir, '.agents', 'hooks.json'), 'utf8'));
      for (const g of Object.values(o).flatMap((x) => x.PreToolUse)) for (const h of g.hooks) {
        note({ what: 'asked', action: what });
        ({ decision, reason } = await hook(h, path.join(dir, '.agents'), { id: 'call' + i, name, args }));
      }
    }
    if (decision === 'deny') { note({ what: 'stopped', action: what, reason }); step({ ...s, state: 'ERROR', tool_info: { parameters: args, error: { message: 'tool call denied by pre-tool hook: ' + reason } } }); continue; }
    if (decision !== 'auto_approve' && !skips) {
      step({ ...s, state: 'ERROR', tool_info: { parameters: args, error: { message: 'permission check failed for "' + what + '": user denied permission' } } });
      say({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: '', denied_actions: [{ action: file ? 'write_file' : 'command', display_name: file ? 'Edit' : 'Bash' }] } });
      note({ what: 'end' });
      return;
    }
    note({ what: 'ran', action: what });
    step({ ...s, state: 'DONE', tool_info: { parameters: args, output: 'ok' } });
  }
  step({ step_index: 90, state: 'DONE', step_type: 'agent_response', text: 'Done.' });
  say({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: 'Done.' } });
  note({ what: 'end' });
});
`;

/** A host with one thread on that agy, in full access under the guard unless told otherwise. */
function stand({ mode = 'full', env = {}, team = null, onApproval = () => false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-agyguard-'));
  const project = path.join(dir, 'project');
  fs.mkdirSync(project);
  const log = path.join(dir, 'runs.jsonl');
  const bin = path.join(dir, 'agy');
  fs.writeFileSync(log, '');
  fs.writeFileSync(bin, AGY(log), { mode: 0o755 });
  const account = { id: 'AG', name: 'Gemini', agentName: 'Antigravity', kind: 'gemini', Session: AntigravitySession, models: [], bin, args: [], env: { ...process.env, ...env }, guardHook: () => ensureGuardHook(path.join(dir, 'home')) };
  const h = Object.create(Host.prototype);
  Object.assign(h, {
    config: { name: 'H', dataDir: path.join(dir, 'data') }, state: { settings: { maxAgents: 4 } }, agents: new Map(), runtime: new Map(), threads: new Map(),
    accounts: [account], accountsById: new Map([['AG', account]]), log() {}, pendingRestart: null,
    _changed() {}, _saveThread() {}, _saveState() {}, _broadcastSnapshot() {}, _checkRestart() {}, _workState() {}, _push() {}, _preTurnSwitch() {},
    _switchSoon: () => false, _diskProblem: () => null, _extraSubscription: () => null, _maybeRenewSolo: () => false,
    teams: {
      memberOf: () => ({ role: 'executor' }), byId: () => null, promptPrefix: () => '', runsFor: () => null, runsRead() {}, onAssistantText() {}, onToolStarted() {}, userSpoke() {},
      onTurnFinished() {}, onApproval,
    },
  });
  const t = { id: 'T', title: 'Hilo', team, teamPrimed: true, projectPath: project, accountId: 'AG', model: 'gemini-4-neon-medium', mode, queued: [], items: [], totalItems: 0, aiTitled: true };
  h.threads.set(t.id, t);
  const notes = (what) => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((o) => !what || o.what === what);
  return {
    h, t, dir, notes,
    actions: (what) => notes(what).map((o) => o.action),
    cards: () => t.items.filter((i) => i.kind === 'approval'),
    notices: () => t.items.filter((i) => i.kind === 'notice').map((i) => i.text),
    idle: () => !h._rt(t).isRunning && notes('start').length > 0 && notes('start').length === notes('end').length,
    end: () => { h.agents.get(t.id)?.close(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

test('a second, dangerous command of the same turn is held before it runs, and no command is repeated', { skip }, async () => {
  const s = stand();
  try {
    s.h.send(s.t, 'DO: echo one ;; rm -rf src ;; echo two');
    await until('the card', () => s.cards().length === 1);
    assert.deepEqual(s.actions('ran'), ['echo one'], 'the first goes on by itself; the deletion has not run');
    assert.ok(s.h._rt(s.t).isRunning, 'its turn waits, it has not ended');
    const [card] = s.cards();
    assert.match(card.title, /^Relevo lo ha detenido: /);
    assert.match(card.output, /rm -rf src/, 'with the whole command');
    await wait(150);
    assert.deepEqual(s.actions('ran'), ['echo one']);
    s.h._resolve(s.t, card.id, 'deny', null, 'muévelo a descartes/');
    await until('the end', () => s.idle());
    assert.deepEqual(s.actions('ran'), ['echo one', 'echo two'], 'the turn goes on after it');
    assert.deepEqual(s.notes('stopped').map((o) => [o.action, o.reason]), [['rm -rf src', 'muévelo a descartes/']], 'and the agent reads why');
    assert.deepEqual(s.actions('asked'), ['echo one', 'rm -rf src', 'echo two'], 'each one asked once');
    assert.deepEqual(s.notes('start').map((r) => r.skips), [false], 'in one run, which never skips permissions');
    assert.deepEqual(s.cards().map((c) => c.resolution), ['Denegar']);
  } finally { s.end(); }
});

test('what you allow runs once, and the next dangerous one is held again', { skip }, async () => {
  const s = stand();
  try {
    s.h.send(s.t, 'DO: rm -rf build ;; git reset --hard ;; echo end');
    await until('the first card', () => s.cards().length === 1);
    s.h._resolve(s.t, s.cards()[0].id, 'allow');
    await until('the second card', () => s.cards().length === 2);
    assert.deepEqual(s.actions('ran'), ['rm -rf build'], 'your permission was for that one only');
    s.h._resolve(s.t, s.cards()[1].id, 'deny');
    await until('the end', () => s.idle());
    assert.deepEqual(s.actions('ran'), ['rm -rf build', 'echo end']);
    assert.equal(s.notes('start').length, 1);
  } finally { s.end(); }
});

test('a write outside the project is held; inside, it goes on', { skip }, async () => {
  const s = stand();
  try {
    s.h.send(s.t, 'DO: write notes.txt ;; write /opt/elsewhere/notes.txt');
    await until('the card', () => s.cards().length === 1);
    assert.deepEqual(s.actions('ran'), ['write notes.txt']);
    assert.match(s.cards()[0].title, /fuera de la carpeta del proyecto/);
  } finally { s.end(); }
});

test('in a team the orchestrator gets the whole command while the member waits', { skip }, async () => {
  const asked = [];
  const s = stand({ team: { id: 'X', role: 'executor' }, onApproval: (t, item, req, held) => { asked.push({ item, command: req.command, reason: held?.reason }); return true; } });
  try {
    s.h.send(s.t, 'DO: echo one ;; rm -rf out/old');
    await until('the question', () => asked.length === 1);
    assert.equal(asked[0].command, 'rm -rf out/old');
    assert.ok(asked[0].reason);
    s.h._resolve(s.t, asked[0].item.id, 'allow');
    await until('the end', () => s.idle());
    assert.deepEqual(s.actions('ran'), ['echo one', 'rm -rf out/old']);
  } finally { s.end(); }
});

test('a turn cut while an action waits runs nothing of it', { skip }, async () => {
  const s = stand();
  try {
    s.h.send(s.t, 'DO: rm -rf src ;; echo after');
    await until('the card', () => s.cards().length === 1);
    s.h.agents.get(s.t.id).interrupt();
    await until('the turn ends', () => !s.h._rt(s.t).isRunning);
    await wait(150);
    assert.deepEqual(s.actions('ran'), []);
    assert.equal(s.h._rt(s.t).approvals.size, 0);
    assert.equal(s.cards()[0].resolution, 'Sin respuesta');
  } finally { s.end(); }
});

test('in a mode that asks, the step you allow goes on under the guard: what it stops waits for you too', { skip }, async () => {
  const s = stand({ mode: 'ask' });
  try {
    s.h.send(s.t, 'DO: echo one');
    await until('agy\'s own denial', () => s.cards().length === 1 && s.idle());
    assert.deepEqual(s.actions('ran'), []);
    // Its stand-in runs «echo retried» when it is told to go on.
    s.h._resolve(s.t, s.cards()[0].id, 'retry');
    await until('the retry', () => s.actions('ran').length === 1 && s.idle());
    assert.deepEqual(s.notes('start').map((r) => r.skips), [false, false], 'without skipping permissions');
    s.h.send(s.t, 'DO: rm -rf src');
    await until('the guard\'s card', () => s.cards().length === 2);
    assert.match(s.cards()[1].title, /^Relevo lo ha detenido: /);
    assert.deepEqual(s.actions('ran'), ['echo retried']);
  } finally { s.end(); }
});

test('an agy that runs no hooks is said to, and the action it denied is judged by its command', { skip }, async () => {
  const s = stand({ env: { NO_HOOKS: '1' } });
  try {
    s.h.send(s.t, 'DO: rm -rf src');
    await until('the card', () => s.cards().length === 1 && s.idle());
    assert.match(s.cards()[0].title, /^Relevo lo ha detenido: /, 'agy says only «command»: the guard reads it from the step');
    assert.deepEqual(s.actions('ran'), []);
    assert.equal(s.notices().filter((n) => /no consulta a Relevo antes de cada acción/.test(n)).length, 1);
    // A safe one goes on as before, with the flag: that is what such an agy leaves open, and the notice says it.
    s.h.send(s.t, 'DO: echo one');
    await until('the second run', () => s.actions('ran').length === 1 && s.idle());
    assert.deepEqual(s.notes('start').map((r) => r.skips), [false, false, true]);
    assert.equal(s.notices().filter((n) => /no consulta a Relevo/.test(n)).length, 1, 'said once');
  } finally { s.end(); }
});

test('with the guard off agy runs as you asked: no hook, no permission', { skip }, async () => {
  const s = stand();
  try {
    s.t.guard = false;
    s.h.send(s.t, 'DO: echo one ;; rm -rf src');
    await until('the end', () => s.idle());
    assert.deepEqual(s.actions('asked'), []);
    assert.deepEqual(s.notes('start').map((r) => r.skips), [true]);
  } finally { s.end(); }
});

test('the hook refuses what it can\'t ask about: no host, a key that isn\'t of a running turn', { skip }, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-agyguard-'));
  try {
    const dir = path.join(ensureGuardHook(home), '.agents');
    const { command } = JSON.parse(fs.readFileSync(path.join(dir, 'hooks.json'), 'utf8'))['relevo-guard'].PreToolUse[0].hooks[0];
    const input = JSON.stringify({ toolCall: { name: 'run_command', args: { CommandLine: 'echo' } } });
    const env = { PATH: process.env.PATH, RELEVO_GUARD_NODE: process.execPath };
    const run = (more) => JSON.parse(spawnSync('sh', ['-c', command], { cwd: dir, input, env: { ...env, ...more }, encoding: 'utf8' }).stdout);
    assert.equal(run({ RELEVO_GUARD_PIPE: path.join(home, 'nobody.sock'), RELEVO_GUARD_KEY: 'x' }).decision, 'deny');
    assert.deepEqual(run({}), { decision: 'allow' }, 'outside Relevo, agy decides');
    // A real door: spawnSync would keep this process from answering, so its turn is over before it asks.
    const { spawn } = await import('node:child_process');
    const ask = (more) => new Promise((done) => { const p = spawn('sh', ['-c', command], { cwd: dir, env: { ...env, ...more } }); let out = ''; p.stdout.on('data', (d) => { out += d; }); p.on('close', () => done(JSON.parse(out))); p.stdin.end(input); });
    const seen = [];
    const door = guardDoor.open((call, reply) => { seen.push(call.toolCall.args.CommandLine); reply('auto_approve'); });
    assert.deepEqual(await ask(door.env), { decision: 'auto_approve' });
    assert.equal((await ask({ ...door.env, RELEVO_GUARD_KEY: 'made-up' })).decision, 'deny');
    door.close();
    assert.equal((await ask(door.env)).decision, 'deny');
    assert.deepEqual(seen, ['echo']);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('on Windows the hook is a .cmd of its own folder, with no quotes or paths for cmd.exe to misread', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-agyguard-'));
  try {
    const dir = path.join(ensureGuardHook(home, true), '.agents');
    const { command } = JSON.parse(fs.readFileSync(path.join(dir, 'hooks.json'), 'utf8'))['relevo-guard'].PreToolUse[0].hooks[0];
    assert.equal(command, '.\\relevo-guard.cmd');
    assert.equal(fs.readFileSync(path.join(dir, 'relevo-guard.cmd'), 'utf8'), '@"%RELEVO_GUARD_NODE%" "%~dp0relevo-guard.mjs"\r\n');
    assert.ok(fs.existsSync(path.join(dir, 'relevo-guard.mjs')));
    assert.equal(ensureGuardHook(null), null);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test('agy\'s calls read as any agent\'s, whatever its model calls its tools', () => {
  const r = (name, args) => { const x = guardRequest(name, args, '/p'); return [x.toolName, x.command ?? x.input.file_path ?? null, x.neutral]; };
  assert.deepEqual(r('run_command', { CommandLine: 'ls' }), ['Bash', 'ls', false]);
  assert.deepEqual(r('view_file', { AbsolutePath: '/p/a' }), ['Read', '/p/a', false]);
  assert.deepEqual(r('read_file', { Path: '/p/a' }), ['Read', '/p/a', false]);
  assert.deepEqual(r('write_to_file', { TargetFile: '/p/a' }), ['Write', '/p/a', false]);
  assert.deepEqual(r('multi_replace_file_content', { TargetFile: '/p/a' }), ['Edit', '/p/a', false]);
  assert.deepEqual(r('edit_file', { Path: '/p/a' }), ['Edit', '/p/a', false]);
  assert.deepEqual(r('read_url_content', { Url: 'https://example.com' }), ['WebFetch', null, false]);
  assert.deepEqual(r('finish', {}), ['finish', null, true]);
  assert.deepEqual(r('send_command_input', { CommandId: '1', Input: 'rm -rf x' }), ['Bash', 'rm -rf x', false], 'what it types into a running command is judged');
  assert.equal(guardRequest('run_command', { CommandLine: 'ls', Cwd: '/q' }, '/p').cwd, '/q');

  const call = { artifactDirectoryPath: '/h/.gemini/antigravity-cli/brain/c1' };
  assert.deepEqual(ownFolders(call, 'Write'), ['/h/.gemini/antigravity-cli/brain/c1']);
  assert.deepEqual(ownFolders(call, 'Read'), ['/h/.gemini/antigravity-cli/brain/c1', '/h/.gemini/antigravity-cli/builtin']);
  assert.deepEqual(ownFolders(call, 'Bash'), []);
  assert.deepEqual(ownFolders({ artifactDirectoryPath: '/etc' }, 'Read'), [], 'only a folder of agy\'s');
});
