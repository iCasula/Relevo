// The order you give the threads of a project by dragging them, kept by the host for every client; and turning
// «Relevo suggests» off from a suggestion's card.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Host, HOST_FEATURES } from '../lib/host.mjs';
import { sortThreads } from '../ui/state.mjs';

function stand() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-order-'));
  fs.mkdirSync(path.join(root, 'alpha'));
  let broadcasts = 0, saves = 0;
  const host = Object.create(Host.prototype);
  Object.assign(host, {
    state: { extraProjects: [], hiddenProjects: [], shelvedProjects: [], quickActions: {}, settings: { projectsRoot: root, limitPlan: { mode: 'ask', targets: [] } } },
    config: { projectsRoot: root },
    projectsCache: { at: 0, list: [] },
    threads: new Map(),
    runtime: new Map(),
    peers: new Set(),
    accountsById: new Map(),
    _saveState() { saves++; },
    _saveThread() { saves++; },
    _broadcastSnapshot() { broadcasts++; },
  });
  const project = host.projects().find((p) => p.name === 'alpha');
  for (const [id, updatedAt] of [['A', 1], ['B', 2], ['C', 3], ['D', 4]]) host.threads.set(id, { id, projectId: project.id, updatedAt, items: [] });
  return { host, root, project, broadcasts: () => broadcasts, saves: () => saves };
}

const orders = (host) => Object.fromEntries([...host.threads.values()].map((t) => [t.id, t.order]));

test('the host announces that it keeps an order of threads', () => {
  assert.ok(HOST_FEATURES.includes('threadOrder'));
});

test('dragging threads keeps their order, saved; a thread left out keeps its place after them', () => {
  const { host, root, project, broadcasts, saves } = stand();
  host.orderThreads(project.id, ['c', 'A', 'B']);
  assert.deepEqual(orders(host), { A: 1, B: 2, C: 0, D: undefined }, 'ids are matched whatever their case; D was never placed');
  assert.equal(broadcasts(), 1);
  assert.ok(saves() >= 1, 'saved with the threads');
  // D, now placed at the top; then a list without C (hidden in that client): C goes after, as it was.
  host.orderThreads(project.id, ['D', 'A', 'B']);
  assert.deepEqual(orders(host), { D: 0, A: 1, B: 2, C: 3 });
  // The same order again changes nothing.
  host.orderThreads(project.id, ['D', 'A', 'B', 'C']);
  assert.equal(broadcasts(), 2);
  fs.rmSync(root, { recursive: true, force: true });
});

test('an empty order puts the project back in order of activity; ids of other projects or unknown are ignored', () => {
  const { host, root, project } = stand();
  host.threads.set('X', { id: 'X', projectId: 'OTHER', updatedAt: 9, items: [] });
  host.orderThreads(project.id, ['B', 'X', 'nope', 'B']);
  assert.deepEqual(orders(host), { A: undefined, B: 0, C: undefined, D: undefined, X: undefined });
  host.orderThreads(project.id, []);
  assert.deepEqual(orders(host), { A: undefined, B: undefined, C: undefined, D: undefined, X: undefined });
  assert.throws(() => host.orderThreads('NOPE', ['A']), /Proyecto desconocido|Unknown project/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a client asks for it with reorderThreads and gets a reply', () => {
  const { host, root, project } = stand();
  const sent = [];
  host._handleExtra({ send: (m) => sent.push(m) }, 'reorderThreads', { projectId: project.id.toLowerCase(), threadIds: ['D', 'C'], requestId: 'R1' }, null);
  assert.deepEqual(sent, [{ reply: { requestId: 'R1', ok: true } }]);
  assert.equal(host.threads.get('D').order, 0);
  assert.equal(host.threads.get('C').order, 1);
  fs.rmSync(root, { recursive: true, force: true });
});

test('turning suggestions off takes the cards down in every thread at once', () => {
  const { host, root } = stand();
  const timer = setTimeout(() => assert.fail('a pending suggestion still ran'), 50);
  host.runtime.set('A', { suggestion: { accountId: 'C1', model: 'opus', reasons: [] }, suggestTimer: timer });
  host.runtime.set('B', { suggestion: { accountId: 'C1', model: 'haiku', reasons: [], autoApplied: true }, suggestionUndo: { accountId: 'C2', model: 'default' } });
  host.setSettings({ maxAgents: 4 });
  assert.ok(host.runtime.get('A').suggestion, 'another setting: the cards stay');
  host.setSettings({ suggestMode: 'suggest' });
  assert.ok(host.runtime.get('A').suggestion, 'still on: nothing changes');
  host.setSettings({ suggestMode: 'off' });
  assert.equal(host.state.settings.suggestMode, 'off');
  assert.equal(host.state.settings.suggest, false);
  assert.equal(host.runtime.get('A').suggestion, null);
  assert.equal(host.runtime.get('B').suggestion, null);
  assert.equal(host.runtime.get('B').suggestionUndo, null);
  fs.rmSync(root, { recursive: true, force: true });
});

test('the lists show new threads first, newest first, then the ones you placed in your order', () => {
  const list = [{ id: 'A', updatedAt: 1, order: 1 }, { id: 'B', updatedAt: 9 }, { id: 'C', updatedAt: 5, order: 0 }, { id: 'D', updatedAt: 7 }, { id: 'E', updatedAt: 8, order: 1 }];
  assert.deepEqual(sortThreads(list).map((t) => t.id), ['B', 'D', 'C', 'E', 'A']);
  // A host without «threadOrder» sends no order: newest first, as before.
  assert.deepEqual(sortThreads([{ id: 'A', updatedAt: 1 }, { id: 'B', updatedAt: 2 }]).map((t) => t.id), ['B', 'A']);
});
