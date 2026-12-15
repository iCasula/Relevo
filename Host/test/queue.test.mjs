// The order a thread's queue keeps when a turn can't start yet (Relevo waits to restart for an update, every agent
// slot is busy, the agent compacts its context): first in, first out, so an orchestrator reads its team's messages in
// the order they arrived.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Host } from '../lib/host.mjs';

const P = Host.prototype;

/** A host whose gates you set by hand; a turn that gets past them is only recorded, not run. */
function stand({ restart = false, slot = true, compacting = false } = {}) {
  const r = { isRunning: false, compacting };
  const t = { id: 'T', title: 'Orquestador', projectPath: '/tmp', queued: [], items: [] };
  const started = [];
  const host = Object.create(Host.prototype);
  Object.assign(host, {
    config: { name: 'H', fakeAgent: true, dataDir: '/tmp', minFreeDataBytes: 0, minFreeProjectsBytes: 0 },
    state: { settings: { maxAgents: 1 } },
    pendingRestart: restart ? { version: '9.9.9' } : null,
    agents: new Map(),
    _rt: () => r,
    _switchSoon: () => false,
    _preTurnSwitch() {},
    _account: () => ({ bin: '/bin/true' }),
    _diskProblem: () => null,
    _extraSubscription: () => null,
    _agentSlot: () => slot,
    _append() {},
    _changed() {},
    _saveState() {},
  });
  host._startTurn = function (thread, text, pending, meta = {}) {
    if (this.pendingRestart || !this._agentSlot(thread) || r.compacting) return P._startTurn.call(this, thread, text, pending, meta);
    started.push(meta.prompt ?? text);
  };
  const free = () => { host.pendingRestart = null; host._agentSlot = () => true; r.compacting = false; };
  const drain = () => { while (t.queued.length) host._next(t); };
  return { host, t, r, started, free, drain, waiting: () => t.queued.map((q) => q.text) };
}

const arrive = (host, t, ...texts) => { for (const text of texts) host._startTurn(t, text, false, { from: { name: 'Ejecutor', role: 'executor' } }); };

test('messages that arrive while Relevo waits to restart go out in the order they came', () => {
  const s = stand({ restart: true });
  arrive(s.host, s.t, 'A', 'B', 'C');
  assert.deepEqual(s.waiting(), ['A', 'B', 'C']);
  s.free();
  s.drain();
  assert.deepEqual(s.started, ['A', 'B', 'C']);
});

test('messages that arrive while every agent slot is busy go out in the order they came', () => {
  const s = stand({ slot: false });
  arrive(s.host, s.t, 'A', 'B', 'C');
  assert.deepEqual(s.waiting(), ['A', 'B', 'C']);
  // The queue hands A out but there is still no slot: A goes back to the front, not behind C.
  s.host._next(s.t);
  assert.deepEqual(s.waiting(), ['A', 'B', 'C']);
  s.free();
  s.drain();
  assert.deepEqual(s.started, ['A', 'B', 'C']);
});

test('what the queue hands out while the agent compacts keeps its place', () => {
  const s = stand({ compacting: true });
  arrive(s.host, s.t, 'A', 'B');
  s.host._next(s.t);
  arrive(s.host, s.t, 'C');
  assert.deepEqual(s.waiting(), ['A', 'B', 'C']);
  s.free();
  s.drain();
  assert.deepEqual(s.started, ['A', 'B', 'C']);
});

test('a message sent to go now waits at the front, ahead of what was already queued', () => {
  const s = stand({ slot: false });
  arrive(s.host, s.t, 'A', 'B');
  s.host.sendNow(s.t, 'urgente', { from: { name: 'Ejecutor', role: 'executor' } });
  assert.deepEqual(s.waiting(), ['urgente', 'A', 'B']);
  s.free();
  s.drain();
  assert.deepEqual(s.started, ['urgente', 'A', 'B']);
});

test('a queued message keeps what the agent reads and who sent it when it goes back to the front', () => {
  const s = stand({ restart: true });
  s.host._startTurn(s.t, 'A', false, { prompt: 'prompt A', from: { name: 'Ejecutor', role: 'executor' } });
  const [first] = s.t.queued;
  s.host._next(s.t);
  assert.equal(s.t.queued[0], first, 'the same entry, id included');
  assert.equal(first.prompt, 'prompt A');
  assert.equal(first.team, true);
});
