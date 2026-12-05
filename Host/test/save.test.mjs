// When a thread reaches the disk: a moment after it goes quiet, and in any case a few seconds after its first
// unsaved change, so an agent that never stops writing is saved as well.

import './spanish.mjs';
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Host } from '../lib/host.mjs';

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-save-'));
  const t = { id: 'A', items: [], totalItems: 0 };
  let states = 0;
  const host = { threads: new Map([[t.id, t]]), config: { threadsDir: dir }, _saveState() { states++; } };
  const file = path.join(dir, 'A.json');
  const change = (text) => { t.items.push({ text }); Host.prototype._saveThread.call(host, t); };
  const saved = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).items.map((i) => i.text) : null);
  return { host, t, change, saved, states: () => states };
}

test('a thread that goes quiet is written a second later, once', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const { change, saved, states } = setup();
    change('a');
    mock.timers.tick(600);
    change('b');
    mock.timers.tick(999);
    assert.equal(saved(), null, 'still inside the quiet second after the last change');
    mock.timers.tick(1);
    assert.deepEqual(saved(), ['a', 'b']);
    mock.timers.tick(10_000);
    assert.equal(states(), 1, 'nothing changed afterwards: nothing more is written');
  } finally { mock.timers.reset(); }
});

test('an agent that writes without a pause is saved every few seconds, not only when it stops', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const { change, saved, states } = setup();
    // A change every 200 ms for 12 s: before, the timer started again each time and nothing reached the disk.
    for (let i = 0; i < 60; i++) { change(`d${i}`); mock.timers.tick(200); }
    assert.equal(states(), 2, 'written at 5 s and at 10 s');
    assert.equal(saved().length, 50, 'the second write holds everything up to the tenth second');
    mock.timers.tick(1000);
    assert.equal(saved().length, 60, 'and the rest a second after it stops');
  } finally { mock.timers.reset(); }
});

test('a deleted thread is not written back', () => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  try {
    const { host, t, change, saved } = setup();
    change('a');
    host.threads.delete(t.id);
    mock.timers.tick(1000);
    assert.equal(saved(), null);
  } finally { mock.timers.reset(); }
});

// MARK: - Renewing while idle

test('idle renewal: only when you turn it on, with a big context, and inside the window where the cache is warm', async () => {
  const { Host, IDLE_RENEW } = await import('../lib/host.mjs');
  const at = 1_800_000_000;
  const mk = (over = {}, rt = {}) => {
    const t = { id: 'T', sessionId: 's1', queued: [], items: [{ kind: 'assistant', date: at - 240 }], ...over };
    const r = { isRunning: false, approvals: new Map(), backgroundTasks: [], context: { used: 250_000, window: 1_000_000 }, ...rt };
    const renewed = [];
    const h = { settings: { renewIdle: true, renewAt: 400_000 }, threads: new Map([['T', t]]), _rt: () => r,
      _maybeRenewSolo(x) { renewed.push(['solo', x.renewIdle]); return true; }, teams: { renewIdle(x) { renewed.push(['team', x.renewIdle]); return true; } } };
    for (const k of ['_idleRenewDue', 'watchIdleRenew', '_renewLimit', '_renewAt']) h[k] = Host.prototype[k];
    return { h, t, r, renewed };
  };
  // Four minutes idle with 250 k of context (the limit is 400 k): renewed, once per pass.
  let s = mk();
  assert.equal(s.h.watchIdleRenew(at), 1);
  assert.deepEqual(s.renewed, [['solo', true]]);
  // A team member goes through its team (which knows whether it waits for an answer).
  s = mk({ team: 'X' });
  s.h.watchIdleRenew(at);
  assert.deepEqual(s.renewed, [['team', true]]);
  // Off unless you turn it on.
  s = mk(); s.h.settings.renewIdle = false;
  assert.equal(s.h.watchIdleRenew(at), 0);
  // Too soon (it may be about to go on) and too late (the note itself would be the expensive reread).
  for (const idle of [30, IDLE_RENEW.after - 1, IDLE_RENEW.until, 3600]) {
    s = mk({ items: [{ kind: 'assistant', date: at - idle }] });
    assert.equal(s.h.watchIdleRenew(at), 0, `idle ${idle} s`);
  }
  for (const idle of [IDLE_RENEW.after, IDLE_RENEW.until - 1]) {
    s = mk({ items: [{ kind: 'assistant', date: at - idle }] });
    assert.equal(s.h.watchIdleRenew(at), 1, `idle ${idle} s`);
  }
  // A small context isn't worth a renewal: under half the limit, or under 60 k whatever the limit.
  s = mk({}, { context: { used: 190_000, window: 1_000_000 } });
  assert.equal(s.h.watchIdleRenew(at), 0);
  s = mk({ renewAt: 100_000 }, { context: { used: 55_000, window: 1_000_000 } });
  assert.equal(s.h.watchIdleRenew(at), 0);
  s = mk({ renewAt: 100_000 }, { context: { used: 61_000, window: 1_000_000 } });
  assert.equal(s.h.watchIdleRenew(at), 1);
  // Never while it works, waits for you, for the background, for quota, has messages queued, or has no session yet.
  for (const [over, rt] of [[{}, { isRunning: true }], [{}, { approvals: new Map([['a', {}]]) }], [{}, { backgroundTasks: [{ id: 'b' }] }], [{}, { limit: {} }], [{}, { resumeAt: at + 60 }],
    [{}, { pendingSwitch: {} }], [{}, { waitingTimer: true }], [{ queued: [{ id: 'q' }] }, {}], [{ sessionId: null }, {}], [{ noteRequested: true }, {}]]) {
    s = mk(over, rt);
    assert.equal(s.h.watchIdleRenew(at), 0, JSON.stringify([over, Object.keys(rt)]));
  }
  // The team says no (it waits for an answer): the mark doesn't stay for later.
  s = mk({ team: 'X' }); s.h.teams.renewIdle = () => false;
  assert.equal(s.h.watchIdleRenew(at), 0);
  assert.equal(s.t.renewIdle, false);
});
