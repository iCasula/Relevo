// One agy at a time per thread. agy runs one process per turn on a conversation it reads from disk, so two at once
// answer the same thing with the same step numbers, and their replies came out spliced piece by piece in one message,
// team orders included. A real host with a stand-in agy that streams its reply slowly.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Host } from '../lib/host.mjs';
import { AntigravitySession } from '../lib/antigravity.mjs';
import { parseOrders } from '../lib/team.mjs';

const skip = process.platform === 'win32';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, ok, ms = 10_000) {
  for (const end = Date.now() + ms; !ok();) { if (Date.now() > end) assert.fail(`never happened: ${what}`); await wait(5); }
}

/**
 * The stand-in: what a run does depends on a word in its message.
 *  - DENIED: a file write its mode denies, and the turn ends there without a word.
 *  - HANG: says something, then works until it's cut. Cut, it closes its turn (with a denied action) and, deaf to
 *    SIGTERM, goes on streaming for a while.
 *  - FAIL: exits with an error and no result.
 *  - anything else: streams a reply that carries an order, in small pieces.
 * Every run uses the same step number, as two that resume the same conversation do.
 */
const AGY = (log) => `#!${process.execPath}
const fs = require('node:fs');
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', async () => {
  const message = JSON.parse(input.trim()).message.content;
  const note = (what) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ what, message, skip: process.argv.includes('--dangerously-skip-permissions') }) + '\\n');
  const say = (o) => fs.writeSync(1, JSON.stringify(o) + '\\n');
  const step = (s) => say({ event: 'step_update', step_update: { conversation_id: 'c1', ...s } });
  const result = (more = {}) => say({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: '', ...more } });
  const stream = async (text, ms = 8) => { for (const piece of text.match(/[^]{1,12}/g)) { step({ step_index: 5, state: 'ACTIVE', step_type: 'agent_response', text_delta: piece }); await new Promise((r) => setTimeout(r, ms)); } };
  const denied_actions = [{ display_name: 'write_file', path: 'notes.txt' }];
  note('start');
  say({ event: 'init', conversation_id: 'c1' });
  if (/DENIED/.test(message)) {
    step({ step_index: 4, state: 'ERROR', step_type: 'tool', tool_name: 'write_file', tool_info: { parameters: { path: 'notes.txt' }, error: { message: 'user denied permission' } } });
    result({ denied_actions });
  } else if (/HANG/.test(message)) {
    process.on('SIGTERM', async () => {
      result({ denied_actions });
      await stream('<relevo:decision>leftover of the cut turn</relevo:decision> '.repeat(4));
      note('end');
      process.exit(0);
    });
    await stream('Working on it. ');
    setInterval(() => {}, 1000);
    return;
  } else if (/FAIL/.test(message)) {
    process.stderr.write('something broke');
    process.exitCode = 1;
  } else {
    const who = /permiso/.test(message) ? 'RETRY' : message.match(/[A-Z]{4,}/)[0];
    await stream('Reply to ' + who + ': ' + 'one two three four five six seven. '.repeat(4) + '<relevo:decision>decided after ' + who + '</relevo:decision>');
    result();
  }
  note('end');
});
`;

/** A host with one team orchestrator on that agy, under the guard and in full access, as a team's runs. */
function stand() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-splice-'));
  const log = path.join(dir, 'runs.jsonl');
  const bin = path.join(dir, 'agy');
  fs.writeFileSync(log, '');
  fs.writeFileSync(bin, AGY(log), { mode: 0o755 });
  const turns = []; // what the team gets at the end of each turn
  const account = { id: 'AG', name: 'Gemini', agentName: 'Antigravity', kind: 'gemini', Session: AntigravitySession, models: [], bin, args: [], env: process.env };
  const h = Object.create(Host.prototype);
  Object.assign(h, {
    config: { name: 'H', dataDir: dir }, state: { settings: { maxAgents: 4 } }, agents: new Map(), runtime: new Map(), threads: new Map(),
    accounts: [account], accountsById: new Map([['AG', account]]), log() {}, pendingRestart: null,
    _changed() {}, _saveThread() {}, _saveState() {}, _broadcastSnapshot() {}, _checkRestart() {}, _workState() {}, _push() {}, _preTurnSwitch() {},
    _switchSoon: () => false, _diskProblem: () => null, _extraSubscription: () => null, _maybeRenewSolo: () => false,
    teams: {
      memberOf: () => ({ role: 'orchestrator' }), byId: () => null, promptPrefix: () => '', runsFor: () => null, runsRead() {}, onAssistantText() {}, onToolStarted() {}, userSpoke() {}, onApproval: () => false,
      onTurnFinished: (_, x) => turns.push({ text: x.text, orders: parseOrders(x.text).map((o) => o.body) }),
    },
  });
  const t = { id: 'T', title: 'Orquestador', team: { id: 'X', role: 'orchestrator' }, teamPrimed: true, projectPath: dir, accountId: 'AG', model: 'gemini-4-neon-medium', mode: 'full', queued: [], items: [], totalItems: 0, aiTitled: true };
  h.threads.set(t.id, t);
  const runs = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const said = () => t.items.filter((i) => i.kind === 'assistant').map((i) => i.text);
  const settled = () => !h._rt(t).isRunning && !t.queued.length && runs().filter((r) => r.what === 'start').length === runs().filter((r) => r.what === 'end').length;
  /** The most runs alive at once, as the stand-in wrote them down. */
  const atOnce = () => { let n = 0, max = 0; for (const r of runs()) { n += r.what === 'start' ? 1 : -1; max = Math.max(max, n); } return max; };
  const end = () => { h.agents.get(t.id)?.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { h, t, turns, runs, said, settled, atOnce, end };
}

const reply = (who) => `Reply to ${who}: ${'one two three four five six seven. '.repeat(4)}<relevo:decision>decided after ${who}</relevo:decision>`;

test('a message waiting in the queue and a step Relevo lets through are two turns, one after the other', { skip }, async () => {
  const s = stand();
  try {
    // agy is denied a file write, which Relevo's guard lets through at once, while a member's report waits.
    s.h.send(s.t, 'DENIED: write the notes');
    s.h.send(s.t, 'REPORT from a member');
    await until('its three runs', () => s.settled() && s.runs().length === 6);
    assert.deepEqual(s.said(), [reply('RETRY'), reply('REPORT')], 'each reply whole, in a message of its own');
    assert.equal(s.atOnce(), 1, 'never two agy on one conversation');
    assert.deepEqual(s.runs().filter((r) => r.what === 'start').map((r) => r.skip), [false, true, false], 'only the step let through runs without asking');
    assert.deepEqual(s.turns.map((x) => x.orders), [['decided after RETRY'], ['decided after REPORT']], 'each order once, as written');
  } finally { s.end(); }
});

test('a turn cut to send a message leaves nothing in the next one: no text, no orders, no second run for what it was denied', { skip }, async () => {
  const s = stand();
  try {
    s.h.send(s.t, 'HANG on something long');
    await until('it says something', () => s.said()[0] === 'Working on it. ');
    s.h.sendNow(s.t, 'URGENT message');
    await until('the reply', () => s.settled() && s.said().length >= 2);
    assert.deepEqual(s.said(), ['Working on it. ', reply('URGENT')]);
    assert.deepEqual(s.turns.map((x) => x.orders), [['decided after URGENT']], 'nothing the cut turn still said is carried out');
    assert.equal(s.runs().filter((r) => r.what === 'start').length, 2, 'the action it was denied is not retried');
  } finally { s.end(); }
});

test('a permission you give once another turn is running waits for that turn to end', { skip }, async () => {
  const s = stand();
  try {
    s.t.mode = 'ask'; // not in full access: the denied step becomes a card for you
    s.h.send(s.t, 'DENIED: write the notes');
    await until('the card', () => s.t.items.some((i) => i.kind === 'approval'));
    s.h.send(s.t, 'REPORT from a member');
    await until('the reply begins', () => s.said().length === 1);
    s.h._resolve(s.t, s.t.items.find((i) => i.kind === 'approval').id, 'retry');
    await until('both replies', () => s.settled() && s.said().length >= 2);
    assert.deepEqual(s.said(), [reply('REPORT'), reply('RETRY')]);
    assert.equal(s.atOnce(), 1);
  } finally { s.end(); }
});

test('an agy stopped by force says nothing more, and a failure in the turn after a cut one is still a failure', { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-splice-'));
  const log = path.join(dir, 'runs.jsonl');
  const bin = path.join(dir, 'agy');
  fs.writeFileSync(log, '');
  fs.writeFileSync(bin, AGY(log), { mode: 0o755 });
  const s = new AntigravitySession({ bin, cwd: dir, env: process.env, model: 'gemini-4-neon-medium', mode: 'full' });
  const text = new Map();
  const failures = [];
  s.on('textDelta', (key, d) => text.set(key, (text.get(key) ?? '') + d));
  s.on('failure', (f) => failures.push(f.message));
  try {
    s.send('HANG');
    await until('it says something', () => text.size === 1 && [...text.values()][0].length === 15);
    s.close(true);
    assert.equal(s.turnActive, false);
    await until('the process ends', () => /"end"/.test(fs.readFileSync(log, 'utf8')));
    await wait(50);
    assert.deepEqual([...text.values()], ['Working on it. ']);

    s.send('HANG');
    await until('it says something again', () => text.size === 2 && [...text.values()][1].length === 15);
    let ended = new Promise((resolve) => s.once('turnFinished', resolve));
    s.interrupt();
    await ended;
    ended = new Promise((resolve) => s.once('turnFinished', resolve));
    s.send('FAIL');
    await ended;
    assert.deepEqual(failures, ['something broke']);
  } finally { s.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
