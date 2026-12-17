// How the window draws the orchestrator's orders: the very code of ui/app.mjs (the part that folds orders),
// run here with the page's own markdown and icons. app.mjs itself needs a browser; this slice doesn't.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { esc, markdown } from '../ui/markdown.mjs';
import { icon } from '../ui/icons.mjs';
import { orderRefLines } from '../ui/state.mjs';
import { t, tn, tc } from '../ui/i18n.mjs';
import '../ui/i18n-es.mjs';

const src = fs.readFileSync(path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'ui', 'app.mjs'), 'utf8');
const from = src.indexOf('// MARK: - Orders between agents, folded');
const to = src.indexOf('/**\n * A message between agents:');
assert.ok(from > 0 && to > from, 'the orders part of app.mjs is where this test expects it');
const team = {
  id: 'T', members: [{ name: 'Orquestador', role: 'orchestrator' }, { name: 'Ejecutor 4', role: 'executor' }],
  decisions: [{ id: 795, text: '/sdcard/ conserva solo la referencia vigente y los APK de la guía de pruebas activa.', pinned: true }],
  milestones: [{ id: 93, text: 'F0: recompilar runtime y renderer' }],
  board: { open: [{ id: 1958, owner: 'Ejecutor 2', text: 'Recompila la base del 133' }], closed: [] },
};
const app = { expandedItems: new Set() };
const { replyHTML } = new Function('esc', 'markdown', 'icon', 'app', 'current', 'teamOf', 'orderRefLines', 't', 'tn', 'tc',
  `${src.slice(from, to)}\nreturn { replyHTML };`)(esc, markdown, icon, app, () => ({ summary: { team: { id: 'T' } } }), () => team, orderRefLines, t, tn, tc);
const text = (html) => html.replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

test('«soltar 659» and «fijar 795» show the rule they are about, also the one already retired', () => {
  const html = replyHTML('Sustituyo la regla.\n\n<relevo:soltar>659</relevo:soltar>\n\n<relevo:fijar>795</relevo:fijar>', 'm1', null,
    { d: { 659: 'Mover a /sdcard/old/ los APK ya demostrados deprecados.' } }, team);
  assert.match(text(html), /Soltar #659 #659 Mover a \/sdcard\/old\/ los APK ya demostrados deprecados\./);
  assert.match(text(html), /Fijar #795 #795 \/sdcard\/ conserva solo la referencia vigente/);
  assert.equal((html.match(/class="order-ref"/g) ?? []).length, 2);
  assert.doesNotMatch(html, /order-body/, 'the bare number is not something to unfold');
  assert.equal((html.match(/class="order-head"[^>]* disabled/g) ?? []).length, 2);
});

test('closing a task, marking a milestone and moving a task say which ones; an order with its own text stays as it was', () => {
  const html = replyHTML('<relevo:cerrar tarea="1958">hash comprobado</relevo:cerrar><relevo:hecho>93</relevo:hecho><relevo:hito tarea="1958">93</relevo:hito><relevo:hecho quitar="93"/><relevo:tarea para="Ejecutor 4" hito="93">Sube F1a por FTP.</relevo:tarea>', 'm2', null, null, team);
  const t = text(html);
  assert.match(t, /Cerrar T1958 hash comprobado T1958 Ejecutor 2: Recompila la base del 133/);
  assert.match(t, /Hecho #93 #93 F0: recompilar runtime y renderer/);
  assert.match(t, /T1958 pasa de hito T1958, → #93 T1958 Ejecutor 2: Recompila la base del 133 → #93 F0: recompilar/);
  assert.match(t, /Hito de nuevo pendiente #93 #93 F0: recompilar/);
  assert.match(t, /Tarea → Ejecutor 4 · #93 Sube F1a por FTP\.$/);
  assert.equal((html.match(/class="order-ref"/g) ?? []).length, 4, 'the task with its own text has no context line');
  // Nothing known about a number (an old message, a decision long gone): the order as before, its number to unfold.
  const bare = replyHTML('<relevo:fijar>12</relevo:fijar>', 'm3', null, null, team);
  assert.doesNotMatch(bare, /order-ref/);
  assert.match(text(bare), /Fijar 12/);
});

test('a request it withdraws asks you nothing: grey and folded, not in the colour of one that does', () => {
  const html = replyHTML('<relevo:pedir>Prueba la tanda de 5 NRO.</relevo:pedir><relevo:pedir quitar="7">el NRO nuevo la sustituye</relevo:pedir>', 'm5', null, null, team);
  const [asks, gone] = html.split('</div></div>').filter((x) => x.includes('class="order '));
  assert.match(asks, /class="order msg ask"/);
  assert.match(asks, /order-body/, 'what it asks is in sight');
  assert.match(gone, /class="order memo"/);
  assert.doesNotMatch(gone, /\bask\b/);
  assert.doesNotMatch(gone, /order-body/, 'folded until you open it');
  assert.match(text(gone), /Ya no te pide el NRO nuevo la sustituye/);
});

test('removing milestones, changing one and rewriting the goal fold to what they do', () => {
  const t = text(replyHTML('<relevo:hito quitar="80, 81">plan de la noche cerrado</relevo:hito><relevo:hito editar="7" padre="91">Partida cargada</relevo:hito><relevo:objetivo>60 fps estables</relevo:objetivo>', 'm4', null, null, team));
  assert.match(t, /Quita #80, #81 plan de la noche cerrado/);
  assert.match(t, /Cambia el hito #7 Partida cargada/);
  assert.match(t, /Objetivo del equipo 60 fps estables/);
});

test('a tag only named in a code span stays text and leaves the real orders after it as orders', () => {
  const html = replyHTML('Le paso la consulta formal con `<relevo:pedir>` mientras seguimos con `p181`.\n<relevo:registro>F3 aparcado</relevo:registro>\n<relevo:pedir>¿Autorizas la excepción?</relevo:pedir>', 'm9', null, null, team);
  assert.equal((html.match(/class="order[ "]/g) ?? []).length, 2, 'the record and the request, each its own order');
  assert.match(text(html), /consulta formal con &lt;relevo:pedir&gt; mientras seguimos con p181/);
  assert.doesNotMatch(text(html), /¿Autorizas[^]*F3 aparcado/, 'the request does not carry the record inside it');
});

test('an order shows the code block it carries, and a tag in the block as text', () => {
  app.expandedItems.add('m9#order0');
  const html = replyHTML('<relevo:tarea para="Ejecutor 4">Repite:\n\n```bash\npython3 gate.py --run /a\n# <relevo:fin>x</relevo:fin>\n```\n\nEntrega.</relevo:tarea>', 'm9', null, null, team);
  assert.equal((html.match(/class="order /g) ?? []).length, 1);
  assert.match(html, /<pre[\s\S]*python3 gate\.py --run \/a[\s\S]*&lt;relevo:fin&gt;/);
});
