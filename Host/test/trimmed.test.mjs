// A long thread keeps only its newest items when it's saved (_saveThread), so a position in its list of items moves
// under anything that remembered it. Where a turn starts reporting and where a catch-up starts must not depend on one.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Host } from '../lib/host.mjs';

const P = Host.prototype;
const nowS = () => Date.now() / 1000;
const KEPT = 1500; // what saving a thread keeps of its items
const save = (t) => { if (t.items.length > KEPT) t.items = t.items.slice(-KEPT); }; // as _saveThread does

class Agy extends EventEmitter {
  get alive() { return true; }
  send() {}
  interrupt() {}
  close() {}
}

/** The host's wiring of an agent (_agent) on a stand-in, with a team member whose thread is already full. */
function stand(role = 'executor') {
  const reports = [];
  const account = { id: 'AG', name: 'Gemini', agentName: 'Antigravity', Session: Agy, models: [] };
  const h = Object.create(P);
  Object.assign(h, {
    config: {}, state: { settings: {} }, agents: new Map(), runtime: new Map(), threads: new Map(),
    accounts: [account], accountsById: new Map([['AG', account]]), log() {},
    _changed() {}, _saveThread() {}, _broadcastSnapshot() {}, _checkRestart() {}, _workState() {},
    _maybeRenewSolo: () => false, _guarded: () => false, _cyber: () => false,
    teams: { memberOf: () => ({ role }), onTurnFinished: (th, x) => reports.push(x), onAssistantText() {}, onToolStarted() {} },
  });
  const old = nowS() - 3600;
  const t = {
    id: 'E', title: 'Ejecutor 1', team: 'X', projectPath: '/tmp/p', accountId: 'AG', model: 'gemini', queued: [], aiTitled: true,
    items: Array.from({ length: KEPT }, (_, i) => ({ id: `old${i}`, kind: 'assistant', text: `antes ${i}`, date: old })), totalItems: 40_000,
  };
  h.threads.set(t.id, t);
  const s = h._agent(t);
  const r = h._rt(t);
  const user = h._append(t, { id: 'U', kind: 'user', text: 'Compila y pasa las pruebas', started: true });
  Object.assign(r, { turnUserItem: user.id, isRunning: true, turnStartedAt: nowS(), turnItems: [] });
  return { h, t, s, r, reports };
}

test('agy goes on after a command Relevo let through: what it says then reaches the team, in a thread saved meanwhile', () => {
  const { t, s, reports } = stand();
  // agy stops at the command its mode doesn't run without asking: the first part of the turn ends there.
  s.emit('toolStarted', 'k1', 'run_command', 'make test', { command: 'make test' });
  s.emit('toolFinished', 'k1', false, 'permission check failed for unsandboxed command');
  s.emit('turnFinished');
  assert.equal(reports.length, 1);
  assert.equal(reports[0].text, '', 'nothing said yet');
  // Relevo lets it through and agy goes on in a second run (_offerRetry); the thread is saved as it works.
  s.emit('turnStarted');
  s.emit('toolStarted', 'k2', 'run_command', 'make test', { command: 'make test' });
  s.emit('toolFinished', 'k2', true, 'Command exited with code 0.');
  save(t);
  s.emit('textFinal', 'k3', 'ESTADO: hecho (T1)\nPruebas en verde.');
  s.emit('turnFinished');
  assert.equal(reports.length, 2);
  assert.equal(reports[1].text, 'ESTADO: hecho (T1)\nPruebas en verde.', 'its report goes when the turn ends, not a minute later from the safety net');
  assert.equal(reports[1].silent, false);
});

test("the orchestrator's reply after such a step is not taken for a turn that ended without one", () => {
  const { t, s, reports } = stand('orchestrator');
  s.emit('toolStarted', 'k1', 'run_command', 'git log -1', { command: 'git log -1' });
  s.emit('toolFinished', 'k1', false, 'permission check failed for unsandboxed command');
  s.emit('turnFinished');
  s.emit('turnStarted');
  for (let i = 0; i < 4; i++) s.emit('toolStarted', `k${i + 2}`, 'read_file', `f${i}`, null);
  save(t);
  s.emit('textFinal', 'k9', 'E4 compilará ahora el replay.');
  s.emit('turnFinished');
  assert.equal(reports[1].silent, false, 'no «your turn ended without any answer», and no second answer to the same message');
  assert.equal(reports[1].text, 'E4 compilará ahora el replay.');
});

test('back in its own session after a while away, an agent hears what happened since it left, however the thread was saved', () => {
  const left = nowS() - 1800;
  const t = {
    catchUpFrom: left,
    items: [
      ...Array.from({ length: 10 }, (_, i) => ({ id: `a${i}`, kind: 'assistant', text: `con su modelo ${i}`, date: left - 60 })),
      ...Array.from({ length: KEPT + 40 }, (_, i) => ({ id: `b${i}`, kind: 'assistant', text: `con otro modelo ${i}`, date: left + 1 + i })),
    ],
  };
  save(t);
  const away = P._awayItems.call({}, t);
  assert.equal(away.length, KEPT, 'everything kept since it left, and nothing from before');
  assert.equal(away.at(-1).text, `con otro modelo ${KEPT + 39}`);
  // An older host kept a position in the list: still read as one.
  assert.deepEqual(P._awayItems.call({}, { catchUpFrom: 2, items: [{ text: 'a' }, { text: 'b' }, { text: 'c' }] }).map((i) => i.text), ['c']);
});
