// The team memory sheet's Milestones tab: the very code of ui/sheets.mjs that draws it, run here with the page's
// own icons and texts. A name it uses and no longer defines (firstTop, from 3-dic to 0.7.84) threw while drawing,
// so the tab could not be opened while the other tabs worked.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { esc } from '../ui/markdown.mjs';
import { icon } from '../ui/icons.mjs';
import { t } from '../ui/i18n.mjs';
import '../ui/i18n-es.mjs';

const file = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'ui', 'sheets.mjs');
const src = fs.readFileSync(file, 'utf8');
const head = "} else if (tab === 'milestones') {";
const from = src.indexOf(head);
const to = src.indexOf("} else if (tab === 'decisions') {", from);
assert.ok(from > 0 && to > from, 'the Milestones tab of sheets.mjs is where this test expects it');
const draw = new Function('ms', 'tops', 'boards', 'esc', 't', 'icon', 'when', `let body = '';\n${src.slice(from + head.length, to)}\nreturn body;`);

test('the Milestones tab draws a plan of three levels, with the one in progress and the parent picker', () => {
  const ms = [
    { id: 1, text: 'Menú', done: true, doneAt: 1 },
    { id: 91, text: 'Plan de rendimiento', done: false },
    { id: 142, text: 'Salto F0', done: true, parent: 91 },
    { id: 143, text: 'Salto F1 — solape', done: false, parent: 91 },
    { id: 158, text: 'Solape principal/CP', done: false, parent: 143 },
    { id: 150, text: 'Referencia me-nx', done: false },
  ];
  const tops = ms.filter((m) => !m.parent);
  const html = draw(ms, tops, true, esc, t, icon, () => 'hoy');
  const text = html.replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
  assert.match(html, /class="decision current sub sub2"><button class="tb-btn" data-toggle="158"/, 'the one in progress: down its first sub-milestones not done');
  assert.match(html, /data-drop="150"/, 'each can be removed');
  assert.match(html, /<option value="91" selected>Subhito del #91<\/option><option value="150">/, 'new ones hang from the first main milestone not done');
  assert.match(text, /#158 · en curso/);
  assert.doesNotThrow(() => draw([], [], true, esc, t, icon, () => ''), 'no milestones yet');
});
