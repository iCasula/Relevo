// A long review reaches the orchestrator whole: the auditor's audits and answers, and what is left in its mailbox,
// up to LONG_MAX characters; past that, the start, a notice that it was cut and the file where it is whole.
// Teams methods on a small stand-in host, with the ledger in memory.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Teams, wholeText, LONG_MAX, AUDITS_DIR } from '../lib/team.mjs';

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

test('an audit of 16 points reaches the orchestrator whole, and is kept whole in the project', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-audit-'));
  const { teams, team, delivered, A, started } = stand(dir);
  team.leadTurns = 10;
  teams.setAudit(team, { accountId: 'acc', model: 'opus', every: 4 });
  team.leadTurns = 14;
  teams.watchAudits(team.audit.lastAt + 5 * 3600);
  assert.equal(started.length, 1);
  const report = audit(16, 2400);
  assert.ok(report.length > 37_000);
  teams.onAuditFinished(A, { messages: [report] });
  const got = delivered.at(-1);
  assert.equal(got.from.label, 'auditoría');
  assert.match(got.text, /16\. Punto 16:/);
  assert.match(got.text, /Fin de la auditoría\./);
  assert.doesNotMatch(got.text, /Recortado/);
  const files = fs.readdirSync(path.join(dir, '.relevo', AUDITS_DIR));
  assert.equal(files.length, 1);
  assert.match(files[0], /^\d{8}-\d{6}-auditoria\.md$/);
  const file = path.join(dir, '.relevo', AUDITS_DIR, files[0]);
  assert.equal(fs.readFileSync(file, 'utf8'), `${report}\n`);
  assert.ok(got.text.includes(`entera en ${file}`), 'the message says where it is whole');
  assert.ok(teams.lastAuditText(team).includes(`entera en ${file}`), 'and so does the board');
  // The next audit is told where its previous one is.
  team.leadTurns = 20;
  teams.watchAudits(team.audit.lastAt + 5 * 3600);
  assert.ok(started.at(-1).prompt.includes(`, entera en ${file}): comprueba`));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('past the limit: the start, a notice that it was cut and the file where it is whole; an answer too', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-audit-'));
  const { teams, team, delivered, A } = stand(dir);
  teams.setAudit(team, { accountId: 'acc', model: 'opus', every: 4, orchestratorAsks: true });
  teams._order(team, team.members[0], { type: 'auditor', to: null, body: '¿Vamos bien?' });
  const answer = audit(60, 2300);
  assert.ok(answer.length > LONG_MAX);
  teams.onAuditFinished(A, { messages: [answer] });
  const got = delivered.at(-1);
  assert.equal(got.from.label, 'respuesta');
  const [file] = fs.readdirSync(path.join(dir, '.relevo', AUDITS_DIR)).map((f) => path.join(dir, '.relevo', AUDITS_DIR, f));
  assert.match(file, /-respuesta\.md$/);
  assert.match(fs.readFileSync(file, 'utf8'), /^Consulta de Orquestador: «¿Vamos bien\?»[\s\S]*Fin de la auditoría\.\n$/);
  assert.match(got.text, /^Conclusión: avanza\./);
  assert.doesNotMatch(got.text, /Fin de la auditoría/);
  assert.ok(got.text.endsWith(`aquí van los primeros 100.000. Entero en ${file}.]`));
  fs.rmSync(dir, { recursive: true, force: true });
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
