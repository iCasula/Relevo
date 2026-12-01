// When a thread reaches the disk: a moment after it goes quiet, and in any case a few seconds after its first
// unsaved change, so an agent that never stops writing is saved as well.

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
