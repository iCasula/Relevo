// Hiding threads and projects in the apps' lists: nothing is deleted or stopped, and it can be undone.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Host } from '../lib/host.mjs';

function stand() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-hide-'));
  for (const name of ['alpha', 'beta']) fs.mkdirSync(path.join(root, name));
  let broadcasts = 0, saves = 0;
  const host = Object.create(Host.prototype);
  Object.assign(host, {
    state: { extraProjects: [], hiddenProjects: [], shelvedProjects: [], quickActions: {}, settings: {} },
    config: { projectsRoot: root },
    projectsCache: { at: 0, list: [] },
    threads: new Map(),
    _saveState() { saves++; },
    _saveThread() { saves++; },
    _broadcastSnapshot() { broadcasts++; },
  });
  return { host, root, broadcasts: () => broadcasts, saves: () => saves };
}

test('a hidden project stays in the list, marked, with its threads; showing it or adding it again unmarks it', () => {
  const { host, root, broadcasts } = stand();
  const alpha = host.projects().find((p) => p.name === 'alpha');
  assert.equal(alpha.hidden, undefined);
  host.setProjectHidden(alpha.id, true);
  assert.equal(broadcasts(), 1);
  assert.deepEqual(host.projects().map((p) => [p.name, !!p.hidden]), [['alpha', true], ['beta', false]]);
  assert.deepEqual(host.state.hiddenProjects, [], 'not removed from Relevo');
  host.setProjectHidden(alpha.id, false);
  assert.equal(host.projects().find((p) => p.name === 'alpha').hidden, undefined);
  host.setProjectHidden(alpha.id, true);
  host.addProject(path.join(root, 'alpha'));
  assert.equal(host.projects().find((p) => p.name === 'alpha').hidden, undefined, 'adding it again shows it');
  assert.throws(() => host.setProjectHidden('NOPE', true), /Proyecto desconocido|Unknown project/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('a hidden thread keeps its place and its work; hiding it twice changes nothing', () => {
  const { host, root, broadcasts } = stand();
  const t = { id: 'A', updatedAt: 5, items: [] };
  host.setThreadHidden(t, true);
  assert.equal(t.hidden, true);
  assert.equal(t.updatedAt, 5, 'it does not move to the top of the list');
  assert.equal(broadcasts(), 1);
  host.setThreadHidden(t, true);
  assert.equal(broadcasts(), 1);
  host.setThreadHidden(t, false);
  assert.equal('hidden' in t, false, 'shown again, nothing left in the saved thread');
  fs.rmSync(root, { recursive: true, force: true });
});
