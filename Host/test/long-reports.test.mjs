// A long review reaches the orchestrator without being cut short unseen. The auditor's audits, and its long answers,
// are kept whole in a file and come as their index, with the path and to read a point before acting on it; what is
// left in its mailbox comes whole up to LONG_MAX, and past that with a notice and the file where it is whole.
// Teams methods on a small stand-in host, with the ledger in memory.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Teams, wholeText, reportIndex, LONG_MAX, AUDITS_DIR, INDEX_MAX, ANSWER_WHOLE_MAX } from '../lib/team.mjs';

function stand(projectPath) {
  const L = { id: 'L', title: 'Orquestador', queued: [], items: [] };
  const A = { id: 'A', title: 'Auditor', queued: [], items: [] };
  const delivered = [], notices = [], started = [];
  const teams = Object.create(Teams.prototype);
  teams.host = {
    threads: new Map([['L', L]]), projects: () => [{ id: 'P', path: projectPath }],
    _rt: () => ({ isRunning: false, approvals: new Map(), backgroundTasks: [] }),
    _append: (th, it) => notices.push(it.text), _changed() {}, _uuid: () => 'u', log() {}, _saveState() {}, _broadcastSnapshot() {},
    accountsById: new Map([['ACC', { id: 'ACC', name: 'Claude' }]]), _modelName: (a, m) => m, agents: new Map(),
    createThread: () => { teams.host.threads.set('A', A); return A; },
    _startTurn: (t, text, x, meta) => started.push({ t, text, prompt: meta.prompt }), _push() {},
  };
  const team = {
    id: 'T1', projectId: 'P', goal: 'Objetivo', status: 'active', auto: 0, held: [], findings: [], milestones: [],
    members: [{ threadId: 'L', role: 'orchestrator', name: 'Orquestador' }],
  };
  Object.defineProperty(teams, 'list', { value: [team] });
  teams._deliver = (tm, m, text, from) => { delivered.push({ to: m.name, text, from }); return 'sent'; };
  return { teams, team, delivered, A, started };
}

// An audit of `n` numbered points, each about `size` characters long.
const audit = (n, size) => `Conclusión: avanza.\n${Array.from({ length: n }, (_, i) => `${i + 1}. Punto ${i + 1}: ${'detalle '.repeat(size / 8)}`).join('\n')}\nFin de la auditoría.`;

test('wholeText: whole up to the limit; past it, the start, how long it is and where to read it whole', () => {
  assert.equal(wholeText('  corto  '), 'corto');
  const fits = 'a '.repeat(LONG_MAX / 2).trim();
  assert.equal(wholeText(fits), fits);
  const long = 'palabra '.repeat(20_000);
  const cut = wholeText(long, '/p/.relevo/auditorias/x.md');
  assert.ok(cut.length < LONG_MAX + 300);
  assert.match(cut, /\[Recortado por Relevo: tiene 159\.999 caracteres y aquí van los primeros 100\.000\. Entero en \/p\/\.relevo\/auditorias\/x\.md\.\]$/);
  assert.match(wholeText(long), /Lo que falta no está guardado aparte\.\]$/);
});

// An audit of 16 sections, each with its markdown heading, some 2,400 characters each.
const sections = (n) => `**Conclusión:** avanza, pero E2 se ha desviado.\n\n${Array.from({ length: n }, (_, i) => `## ${i + 1}. Título del apartado ${i + 1}\n\nCuerpo ${i + 1}: ${'detalle '.repeat(300)}`).join('\n\n')}\n\nFin de la auditoría.`;

test('reportIndex: the conclusion and one line per heading, within its limit; numbered lines when there are no headings', () => {
  const idx = reportIndex(sections(16));
  assert.ok(idx.length <= INDEX_MAX);
  assert.match(idx, /^Conclusión: avanza, pero E2 se ha desviado.\nApartados \(16\):\n- 1\. Título del apartado 1\n/);
  for (let i = 1; i <= 16; i++) assert.ok(idx.includes(`- ${i}. Título del apartado ${i}`));
  assert.doesNotMatch(idx, /detalle/);
  // Too many to fit: shorter lines, then «… y N más».
  const many = reportIndex(sections(80));
  assert.ok(many.length <= INDEX_MAX);
  assert.match(many, /- … y \d+ más \(en el fichero\)$/);
  // No headings: the numbered lines that start a line, each up to its first colon, dash or full stop.
  assert.equal(reportIndex('Respuesta: sí.\n1. Avance real: tres commits.\n   2. no es un apartado\n2. **Desvíos** — E2 repite T12.\n3. Riesgos. Ninguno.'),
    'Respuesta: sí.\nApartados (3):\n- 1. Avance real\n- 2. Desvíos\n- 3. Riesgos');
  // A heading inside a code block is not one; with nothing to index, the start.
  const block = 'Texto.\n```\n# comentario\n## otro\n```\nMás texto.';
  assert.equal(reportIndex(block), block, 'nothing to index: the start, whole when short');
  assert.ok(reportIndex('palabra '.repeat(1000)).length <= INDEX_MAX + 2);
});

test('an audit of 16 sections: the orchestrator gets its index, the whole file and to read a point before acting on it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-audit-'));
  const { teams, team, delivered, A, started } = stand(dir);
  team.leadTurns = 10;
  teams.setAudit(team, { accountId: 'acc', model: 'opus', every: 4 });
  team.leadTurns = 14;
  teams.watchAudits(team.audit.lastAt + 5 * 3600);
  assert.equal(started.length, 1);
  assert.match(started[0].prompt, /da a cada apartado su encabezado \(«## 1\. Avance real»/, 'the auditor is asked for headings');
  const report = sections(16);
  assert.ok(report.length > 37_000);
  teams.onAuditFinished(A, { messages: [report] });
  const files = fs.readdirSync(path.join(dir, '.relevo', AUDITS_DIR));
  assert.equal(files.length, 1);
  assert.match(files[0], /^\d{8}-\d{6}-auditoria\.md$/);
  const file = path.join(dir, '.relevo', AUDITS_DIR, files[0]);
  assert.equal(fs.readFileSync(file, 'utf8'), `${report}\n`, 'kept whole, as it was');
  const got = delivered.at(-1);
  assert.equal(got.from.label, 'auditoría');
  assert.ok(got.text.startsWith(`Auditoría nueva: aquí va solo su índice. Entera (${report.length.toLocaleString('es-ES')} caracteres) en ${file}\n\nConclusión: avanza`));
  for (let i = 1; i <= 16; i++) assert.ok(got.text.includes(`- ${i}. Título del apartado ${i}`));
  assert.match(got.text, /Antes de opinar, encargar algo o cambiar el plan por uno de sus puntos, lee ese punto entero en el fichero\. Para dar una opinión general, léelo entero\./);
  assert.doesNotMatch(got.text, /detalle|Fin de la auditoría|Recortado/);
  assert.ok(got.text.length < INDEX_MAX + 1500);
  assert.ok(teams.lastAuditText(team).includes(`entera en ${file}`), 'the board says where it is whole');
  // The next audit is told where its previous one is.
  team.leadTurns = 20;
  teams.watchAudits(team.audit.lastAt + 5 * 3600);
  assert.ok(started.at(-1).prompt.includes(`, entera en ${file}): comprueba`));
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the auditor's answer: whole when short, its index and file when long; whole when there is no file to point at", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-audit-'));
  const { teams, team, delivered, A } = stand(dir);
  teams.setAudit(team, { accountId: 'acc', model: 'opus', every: 4, orchestratorAsks: true });
  const ask = (q, answer) => { teams._order(team, team.members[0], { type: 'auditor', to: null, body: q }); teams.onAuditFinished(A, { messages: [answer] }); return delivered.at(-1); };
  const short = `Respuesta: sí.\n${'evidencia '.repeat(500)}`;
  assert.ok(short.length <= ANSWER_WHOLE_MAX);
  const one = ask('¿Vamos bien?', short);
  assert.equal(one.from.label, 'respuesta');
  assert.equal(one.text, short.trim());
  const long = `Respuesta: no del todo.\n\n${sections(6).replace(/^\*\*Conclusión:\*\* .*\n\n/, '')}`;
  assert.ok(long.length > ANSWER_WHOLE_MAX);
  const two = ask('¿Y el GC?', long);
  const file = fs.readdirSync(path.join(dir, '.relevo', AUDITS_DIR)).map((f) => path.join(dir, '.relevo', AUDITS_DIR, f)).find((f) => fs.readFileSync(f, 'utf8').includes('¿Y el GC?'));
  assert.match(fs.readFileSync(file, 'utf8'), /^Consulta de Orquestador: «¿Y el GC\?»[\s\S]*Fin de la auditoría\.\n$/);
  assert.ok(two.text.startsWith(`Respuesta del auditor a tu consulta: aquí va solo su índice. Entera (`));
  assert.ok(two.text.includes(`en ${file}\n\nRespuesta: no del todo.\nApartados (6):\n- 1. Título del apartado 1`));
  assert.doesNotMatch(two.text, /detalle/);
  fs.rmSync(dir, { recursive: true, force: true });
  // No project folder to keep it in: whole, as before (cut with a notice past LONG_MAX).
  const { teams: t2, team: team2, delivered: d2, A: A2 } = stand(null);
  t2.host.projects = () => [];
  t2.setAudit(team2, { accountId: 'acc', model: 'opus', every: 4, orchestratorAsks: true });
  t2._order(team2, team2.members[0], { type: 'auditor', to: null, body: '¿Vamos bien?' });
  t2.onAuditFinished(A2, { messages: [long] });
  assert.equal(d2.at(-1).text, long.trim());
});

test("the outside auditor's review and an agent's note in the mailbox go whole, past the old 12,000 and 6,000", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-inbox-'));
  const { teams, team, delivered } = stand(dir);
  team.members.push({ threadId: 'E3', role: 'executor', name: 'Ejecutor 3' });
  const inbox = path.join(dir, '.relevo', 'al-orquestador');
  fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(path.join(inbox, 'revision.md'), audit(12, 2300));
  fs.writeFileSync(path.join(inbox, 'e3-nota.txt'), `T96 E3: ${audit(4, 2300)}`);
  teams.watchInbox(Date.now() + 10_000);
  const outside = delivered.find((d) => d.from.name === 'Auditor externo');
  assert.match(outside.text, /12\. Punto 12:[\s\S]*Fin de la auditoría\./);
  const own = delivered.find((d) => d.from.name === 'Ejecutor 3');
  assert.match(own.text, /4\. Punto 4:[\s\S]*Fin de la auditoría\./);
  const log = teams.ledger.recent(team.id, { kinds: ['auditoria'], limit: 1 })[0];
  assert.match(log.ref, /al-orquestador\/entregados\/[\d-]+-revision\.md$/, 'the log points at the archived file');
  assert.ok(fs.existsSync(log.ref));
  fs.rmSync(dir, { recursive: true, force: true });
});
