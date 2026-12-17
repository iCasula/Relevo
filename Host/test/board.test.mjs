// The team's board and log: each order is a task with a number, its milestone and its state; reports move it,
// the orchestrator closes it; results go to a searchable log instead of the decisions; the decisions that set
// the course are pinned; an auditor reviews the course; you can send a pending order now from the agent's chat.
// Teams methods on a small stand-in host, with the ledger in memory.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Teams, parseOrders, looksLikeRecord, milestonesBlock, decisionsBlock, currentMilestone, preamble, sessionRenew } from '../lib/team.mjs';
import { openLedger } from '../lib/ledger.mjs';
import { Host, NOTIFY_DEFAULTS, notifyGroup } from '../lib/host.mjs';

function stand({ projectPath = null } = {}) {
  const L = { id: 'L', title: 'Orquestador', queued: [], items: [] };
  const E = { id: 'E', title: 'Ejecutor 1', queued: [], items: [], team: { id: 'T1', role: 'executor', name: 'Ejecutor 1' } };
  const R = { id: 'R', title: 'Investigador', queued: [], items: [] };
  const delivered = [], notices = [];
  const teams = Object.create(Teams.prototype);
  teams.host = {
    threads: new Map([['L', L], ['E', E], ['R', R]]), projects: () => (projectPath ? [{ id: 'P', path: projectPath }] : []),
    _rt: () => ({ isRunning: false, approvals: new Map(), backgroundTasks: [] }),
    _append: (th, it) => notices.push(it.text), _changed() {}, _uuid: () => 'u', log() {}, _saveState() {}, _broadcastSnapshot() {},
  };
  const team = {
    id: 'T1', projectId: 'P', goal: 'Objetivo (decisiones #2)', status: 'active', auto: 0, held: [], findings: [],
    milestones: [{ id: 1, text: 'Menú', done: true }, { id: 2, text: 'Primera escena', done: false }],
    members: [{ threadId: 'L', role: 'orchestrator', name: 'Orquestador' }, { threadId: 'E', role: 'executor', name: 'Ejecutor 1' }, { threadId: 'R', role: 'researcher', name: 'Investigador' }],
  };
  Object.defineProperty(teams, 'list', { value: [team] });
  teams._deliver = (tm, m, text, from) => { delivered.push({ to: m.name, text, from }); return 'sent'; };
  return { teams, team, delivered, notices, lead: team.members[0], exec: team.members[1], researcher: team.members[2] };
}

test('orders carry their attributes; results look like records, not decisions', () => {
  assert.deepEqual(parseOrders('<relevo:tarea para="Ejecutor 1" hito="7">haz x</relevo:tarea>')[0].attrs, { para: 'Ejecutor 1', hito: '7' });
  assert.deepEqual(parseOrders('<relevo:cerrar tarea="12" estado="descartada">ya no</relevo:cerrar>')[0], { type: 'cerrar', to: null, body: 'ya no', attrs: { tarea: '12', estado: 'descartada' } });
  assert.equal(parseOrders('<relevo:tarea para="E">x</relevo:tarea>')[0].attrs, undefined, 'para= alone: as before');
  assert.equal(looksLikeRecord('24-nov: E4 despliega /sdcard/09.apk y verifica SHA256 941d5ddf'), true);
  assert.equal(looksLikeRecord('aceptado 3cce968b tras doble revisión'), true);
  assert.equal(looksLikeRecord('24-nov (usuario): se descarta sacar un APK 09b intermedio'), false);
  assert.equal(looksLikeRecord('usamos SQLite como referencia para FTS'), false);
});

test('a task: numbered on the board, to the milestone in progress, done when reported, closed by the orchestrator', () => {
  const { teams, team, delivered, lead, exec } = stand();
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'implementa el GC' });
  const [t1] = teams.ledger.tasks('T1');
  assert.equal(t1.id, 1);
  assert.equal(t1.state, 'en curso');
  assert.equal(t1.milestone, 2, 'without hito=: the milestone in progress');
  assert.equal(delivered[0].text, 'implementa el GC', 'what you see in its chat is the order itself');
  assert.match(delivered[0].from.lead, /Tarea T1 · hito #2.*ESTADO: hecho \(T1\)/);
  assert.equal(exec.taskId, 1);
  // Its report: done, waiting for the orchestrator to check it.
  teams._taskReport(team, exec, 'ESTADO: hecho (T1)\nGC listo, tests pasan', 'hecha');
  assert.equal(teams.ledger.task('T1', 1).state, 'hecha');
  assert.match(teams._boardLine(team), /T1 Ejecutor 1 HECHA, sin cerrar #2/);
  assert.match(teams._boardLine(team), /Tablero sin cambios: 1 abierta \(T1\)/, 'unchanged: one short line');
  // Closed.
  teams._order(team, lead, { type: 'cerrar', to: null, body: 'comprobado en QEMU', attrs: { tarea: '1' } });
  assert.equal(teams.ledger.task('T1', 1).state, 'verificada');
  assert.equal(teams.ledger.task('T1', 1).result, 'comprobado en QEMU');
  assert.equal(exec.taskId, null);
  assert.match(teams._boardLine(team), /ninguna tarea abierta/);
  assert.match(teams.boardText(team), /Cerradas hace poco:\n- T1 Ejecutor 1 · verificada/);
  // A report is in the log: searchable.
  assert.match(teams.searchText(team, 'GC listo'), /informe T1 · Ejecutor 1/);
});

test('a task for a busy agent waits as pending; replaced, it is dropped; dropped by you, the orchestrator hears it', () => {
  const { teams, team, lead, exec } = stand();
  teams._deliver = (tm, m, text, from) => { m.parked = { text, from, label: from.label, at: 1 }; return 'parked'; };
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'primera', attrs: { hito: '2' } });
  assert.equal(teams.ledger.task('T1', 1).state, 'pendiente');
  // You drop it from the agent's chat.
  teams.parkedAction(teams.host.threads.get('E'), 'drop');
  assert.equal(exec.parked, null);
  assert.equal(teams.ledger.task('T1', 1).state, 'descartada');
  assert.match(team.notes.at(-1), /El usuario ha descartado tu orden pendiente para Ejecutor 1 \(«primera»\)/);
  // Another one: you send it now (it interrupts).
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'segunda' });
  let urgent = null;
  teams._deliver = (tm, m, text, from, resumed, isUrgent) => { urgent = isUrgent; return 'sent'; };
  teams.parkedAction(teams.host.threads.get('E'), 'send');
  assert.equal(urgent, true);
  assert.equal(teams.ledger.task('T1', 2).state, 'en curso');
  assert.equal(exec.taskId, 2);
  assert.match(team.notes.at(-1), /entregado ya a Ejecutor 1 tu orden pendiente \(«segunda»\).*no se la repitas/);
  assert.throws(() => teams.parkedAction(teams.host.threads.get('E'), 'send'), /Ya no hay ninguna orden pendiente/);
});

test('a research order is a task too, closed by its own report; a blocked task goes on when answered', () => {
  const { teams, team, lead, exec, researcher } = stand();
  teams._order(team, lead, { type: 'investigar', to: null, body: 'busca un GC para Vulkan' });
  assert.equal(teams.ledger.task('T1', 1).kind, 'investigar');
  teams._taskReport(team, researcher, 'Conclusión: VMA ya lo resuelve', 'verificada');
  assert.equal(teams.ledger.task('T1', 1).state, 'verificada');
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'integra VMA' });
  exec.awaitingAnswer = true;
  exec.task = { text: 'integra VMA', state: 'bloqueado' };
  teams._taskReport(team, exec, '¿Qué versión?', 'bloqueada');
  assert.equal(teams.ledger.task('T1', 2).state, 'bloqueada');
  teams._order(team, lead, { type: 'respuesta', to: 'Ejecutor 1', body: 'la 3.1' });
  assert.equal(teams.ledger.task('T1', 2).state, 'en curso');
  assert.deepEqual([exec.task.state, exec.task.text], ['en curso', 'integra VMA'], 'the apps stop showing it blocked');
});

test('results go to the log, not the decisions; «buscar» finds them; the decisions the goal names are pinned', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-board-'));
  const { teams, team, lead, delivered, notices } = stand({ projectPath: dir });
  teams._order(team, lead, { type: 'decision', to: null, body: '24-nov: E4 despliega 09.apk, SHA256 941d5ddf verificado por FTP' });
  assert.equal(team.decisions ?? undefined, undefined, 'not a decision');
  assert.match(notices.at(-1), /Al registro \(no a decisiones\)/);
  assert.match(fs.readFileSync(path.join(dir, '.relevo', 'registro.md'), 'utf8'), /E4 despliega 09\.apk/);
  teams._order(team, lead, { type: 'registro', to: null, body: '24-nov: APK 09 probado en el Pixel 9: crashea tras la cinemática' });
  teams._order(team, lead, { type: 'buscar', to: null, body: 'cinematica pixel' });
  assert.match(delivered.at(-1).text, /registro · Orquestador · .*APK 09 probado en el Pixel 9/);
  assert.equal(delivered.at(-1).from.label, 'búsqueda');
  // Decisions past the limit leave the list but stay in the ledger; the one the goal names comes back pinned.
  for (let i = 1; i <= 30; i++) teams.addDecision(team, `Decisión de rumbo ${i}`, 'Orquestador');
  assert.equal(team.decisions.some((d) => d.id === 2), false, '#2 left the list');
  teams._pinGoalDecisions(team);
  const d2 = team.decisions.find((d) => d.id === 2);
  assert.equal(d2?.pinned, true);
  assert.equal(d2.text, 'Decisión de rumbo 2');
  assert.match(decisionsBlock(team), /Fijadas \(el rumbo del equipo\):\n#2 Decisión de rumbo 2\nRecientes:/);
  for (let i = 31; i <= 40; i++) teams.addDecision(team, `Decisión de rumbo ${i}`, 'Orquestador');
  assert.ok(team.decisions.some((d) => d.id === 2), 'pinned: never leaves');
  teams._pinGoalDecisions(team); // once: you can unpin it
  teams._order(team, lead, { type: 'soltar', to: null, body: '2' });
  assert.equal(team.decisions.find((d) => d.id === 2)?.pinned, undefined);
  teams._pinGoalDecisions(team);
  assert.equal(team.decisions.find((d) => d.id === 2)?.pinned, undefined, 'not pinned again by itself');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an executor or researcher starts with the pinned decisions and where the rest are; the orchestrator with them all', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-board-'));
  const { teams, team, lead, exec, researcher } = stand({ projectPath: dir });
  teams.host.accountsById = new Map();
  const brief = (m) => preamble(teams.host, team, m);
  for (let i = 1; i <= 5; i++) teams.addDecision(team, `Decisión de rumbo ${i}`, 'Orquestador');
  // None pinned: nobody has said which matter, so everyone gets them all, as before.
  for (const m of [lead, exec, researcher]) for (let i = 1; i <= 5; i++) assert.match(brief(m), new RegExp(`#${i} Decisión de rumbo ${i}`));
  teams._order(team, lead, { type: 'fijar', to: null, body: '2, 4' });
  for (const m of [exec, researcher]) {
    const text = brief(m);
    assert.match(text, /Fijadas \(el rumbo del equipo\):\n#2 Decisión de rumbo 2\n#4 Decisión de rumbo 4\nHay 3 más que no van aquí/);
    assert.doesNotMatch(text, /Decisión de rumbo [135]/);
    assert.ok(text.includes(team.decisionsFile), 'where they are');
    assert.match(text, /reabrir algo, mira ahí si ya está decidido/);
  }
  for (let i = 1; i <= 5; i++) assert.match(fs.readFileSync(team.decisionsFile, 'utf8'), new RegExp(`Decisión de rumbo ${i}`), 'the file has them all');
  for (let i = 1; i <= 5; i++) assert.match(brief(lead), new RegExp(`#${i} Decisión de rumbo ${i}`));
  // All of them pinned: there are no others to look up.
  teams._order(team, lead, { type: 'fijar', to: null, body: '1, 3, 5' });
  assert.doesNotMatch(brief(exec), /más que no va/);
  teams._order(team, lead, { type: 'soltar', to: null, body: '1' });
  assert.match(brief(exec), /Hay 1 más que no va aquí/);
  // No file to look them up in: all of them.
  fs.unlinkSync(team.decisionsFile);
  assert.match(brief(exec), /Recientes:\n#1 Decisión de rumbo 1/);
  team.decisionsFile = undefined;
  assert.match(brief(exec), /Recientes:\n#1 Decisión de rumbo 1/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a member hears of a decision taken or pinned after its briefing with its next message, once', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-board-'));
  const { teams, team, lead, exec } = stand({ projectPath: dir });
  delete teams._deliver; // the real one
  teams.host.accountsById = new Map();
  const E = teams.host.threads.get('E'), L = teams.host.threads.get('L');
  for (const [t, role] of [[E, 'executor'], [L, 'orchestrator']]) t.team = { id: 'T1', role };
  const prompts = [];
  teams.host._startTurn = (t, text, _, o) => prompts.push(o.prompt);
  teams._status = () => '';
  teams.byId = () => team;
  for (let i = 1; i <= 5; i++) teams.addDecision(team, `Decisión de rumbo ${i}`, 'Orquestador');
  teams.pinDecisions(team, '2', true);
  const brief = teams.promptPrefix(E, true);
  teams.promptPrefix(L, false);
  assert.match(brief, /#2 Decisión de rumbo 2/);
  assert.doesNotMatch(brief, /Decisión de rumbo 3/);
  const say = (m) => { teams._deliver(team, m, 'sigue', { name: 'Relevo', role: 'relevo' }); return prompts.at(-1); };
  assert.doesNotMatch(say(exec), /Decisi/, 'nothing new');
  // A new one goes to everyone, pinned or not; one it never read, pinned now, goes too.
  teams.addDecision(team, 'Decisión de rumbo 6', 'Orquestador');
  teams.pinDecisions(team, '3', true);
  const next = say(exec);
  assert.match(next, /\(Decisiones nuevas del equipo: síguelas\.\n#6 Decisión de rumbo 6\)/);
  assert.match(next, /\(Decisiones que ahora están fijadas como rumbo del equipo: síguelas\.\n#3 Decisión de rumbo 3\)/);
  assert.doesNotMatch(say(exec), /Decisi/, 'once');
  // The orchestrator pins them, and has them all.
  assert.doesNotMatch(say(lead), /ahora están fijadas/);
  // New and pinned at once: told as new, once.
  teams.addDecision(team, 'Decisión de rumbo 7', 'Orquestador');
  teams.pinDecisions(team, '7', true);
  assert.equal(say(exec).match(/Decisión de rumbo 7/g).length, 1);
  assert.doesNotMatch(say(exec), /Decisi/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('archived decisions of an older version are imported from their file, and can be pinned back', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-board-'));
  fs.mkdirSync(path.join(dir, '.relevo'));
  fs.writeFileSync(path.join(dir, '.relevo', 'decisiones-anteriores.md'), '# Decisiones anteriores del equipo\n\nYa no…\n\n## #231 (antigua) · Orquestador\n\nArquitectura genérica, no parches por pantalla.\n\nSegunda línea.\n\n## #232 (retirada) · usuario\n\nOtra.\n\n');
  const { teams, team } = stand({ projectPath: dir });
  team.goal = 'Camino (decisiones #231)';
  teams._importArchived(team);
  teams._pinGoalDecisions(team);
  const d = team.decisions.find((x) => x.id === 231);
  assert.equal(d.pinned, true);
  assert.equal(d.text, 'Arquitectura genérica, no parches por pantalla. Segunda línea.');
  assert.match(teams.searchText(team, 'otra'), /decisión antigua #232/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('sub-milestones: the one in progress, its siblings shown, and a reminder to split a big one', () => {
  const { teams, team } = stand();
  assert.match(milestonesBlock(team, true), /El hito en curso \(#2\) no tiene subhitos: divídelo/);
  const a = teams.addMilestone(team, 'Carga la partida', 2);
  const b = teams.addMilestone(team, 'Mueve al jugador', 2);
  teams.addMilestone(team, '60 fps');
  assert.equal(a.parent, 2);
  assert.deepEqual(team.milestones.map((m) => m.id), [1, 2, a.id, b.id, team.milestones.at(-1).id], 'sub-milestones right after their parent');
  assert.equal(currentMilestone(team).id, a.id);
  teams.setMilestones(team, String(a.id), true);
  assert.equal(currentMilestone(team).id, b.id);
  const block = milestonesBlock(team, true);
  assert.match(block, /→ #2 Primera escena\n   ✓ #\d+ Carga la partida\n   → #\d+ Mueve al jugador\n○ #\d+ 60 fps/);
  assert.doesNotMatch(block, /no tiene subhitos/);
  // A task without hito= goes to the sub-milestone in progress.
  const { lead } = { lead: team.members[0] };
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'mueve' });
  assert.equal(teams.ledger.tasks('T1')[0].milestone, b.id);
});

test('milestones nest three levels, show where there is work, and the orchestrator learns their numbers', () => {
  const { teams, team, lead } = stand();
  const old = Date.now() / 1000 - 5 * 86_400;
  // An old plan (#3) with many steps, four of them reached; the one in progress is elsewhere (#2).
  team.milestones.push({ id: 3, text: 'Plan de rendimiento', done: false, at: old });
  for (let i = 4; i <= 9; i++) team.milestones.push({ id: i, text: `Paso ${i}`, done: i < 8, at: old, parent: 3 });
  team.milestones.find((m) => m.id === 2).at = old;
  team.nextMilestone = 9;
  assert.match(milestonesBlock(team, true, { now: Date.now() / 1000 }), /○ #3 Plan de rendimiento\n   \(4\/6 subhitos\)/, 'no work on it: folded');

  teams._order(team, lead, { type: 'hito', body: 'G — GPU: fixed720', attrs: { padre: '3' } });
  teams._order(team, lead, { type: 'hito', body: 'G1 — candidato fixed720', attrs: { padre: '10' } });
  teams._order(team, lead, { type: 'hito', body: 'G1a — demasiado hondo', attrs: { padre: '11' } });
  const [g, g1, deep] = team.milestones.filter((m) => m.id >= 10).sort((a, b) => a.id - b.id);
  assert.equal(g.parent, 3);
  assert.equal(g1.parent, g.id, 'a sub-milestone has its own');
  assert.equal(deep.parent, g.id, 'no fourth level: it hangs from the deepest allowed');
  assert.deepEqual(team.milestones.slice(-3).map((m) => m.id), [g.id, g1.id, deep.id], 'right after their parent');
  assert.match(team.notes.join('\n'), /Creado el subhito #10 \(del #3\): G — GPU/);
  assert.match(team.notes.join('\n'), /Creado el subhito #12 \(del #10\).*no hay más de 3 niveles: cuelga del #10 en vez del #11/);
  teams._order(team, lead, { type: 'hito', body: 'G — GPU:  fixed720', attrs: { padre: '3' } });
  assert.match(team.notes.at(-1), /Ese hito ya existía: #10 \(subhito del #3\)/);

  // Just written: open, with the reached ones in one line.
  const block = milestonesBlock(team, true);
  assert.match(block, /○ #3 Plan de rendimiento\n   ✓ 4 conseguidos: #4, #5, #6, #7\n   ○ #8 Paso 8\n   ○ #9 Paso 9\n   ○ #10 G — GPU: fixed720\n      ○ #11 G1 — candidato fixed720\n      ○ #12 G1a/);
  // Days later, open only while it has tasks on the board.
  const later = Date.now() / 1000 + 5 * 86_400;
  assert.match(milestonesBlock(team, true, { now: later }), /○ #3 Plan de rendimiento\n   \(4\/7 subhitos\)/);
  assert.match(milestonesBlock(team, true, { now: later, active: new Set([11]) }), /   ○ #10 G — GPU: fixed720\n      ○ #11 G1/);
  assert.match(milestonesBlock(team, false, { now: later, all: true }), /○ #11 G1/, 'the board file opens them all');

  // Searching finds them by their words.
  assert.match(teams.searchText(team, 'G — GPU'), /subhito #10 \(del #3\) · pendiente: G — GPU/);
  // The one in progress goes down the levels.
  team.milestones.find((m) => m.id === 2).done = true;
  for (const m of team.milestones.filter((x) => x.parent === 3 && x.id < 10)) m.done = true;
  assert.equal(currentMilestone(team).id, g1.id);
  // Removing a milestone takes its whole branch.
  teams.editMemory('T1', { kind: 'milestone', remove: String(g.id) });
  assert.equal(team.milestones.some((m) => m.id >= 10), false);
});

test('the auditor: set up, due only after the team worked, its review goes to the orchestrator and to the log', () => {
  const { teams, team, delivered } = stand();
  const started = [];
  const A = { id: 'A', title: 'x', queued: [], items: [] };
  Object.assign(teams.host, {
    accountsById: new Map([['ACC', { id: 'ACC', name: 'Claude' }]]), _modelName: (a, m) => m,
    createThread: () => { teams.host.threads.set('A', A); return A; }, agents: new Map(),
    _startTurn: (t, text, x, meta) => started.push({ t, text, prompt: meta.prompt }), _push() {},
  });
  team.leadTurns = 10;
  assert.match(teams.setAudit(team, { accountId: 'acc', model: 'opus', every: 4 }), /cada 4 h/);
  teams.watchAudits(team.audit.lastAt + 5 * 3600);
  assert.equal(started.length, 0, 'the team has not worked since');
  team.leadTurns = 14;
  teams.watchAudits(team.audit.lastAt + 3 * 3600);
  assert.equal(started.length, 0, 'not yet due');
  teams.watchAudits(team.audit.lastAt + 5 * 3600);
  assert.equal(started.length, 1);
  assert.equal(A.mode, 'plan', 'read-only');
  assert.equal(A.auditFor, 'T1');
  assert.match(started[0].prompt, /Eres el AUDITOR/);
  assert.match(started[0].prompt, /Objetivo del usuario:\nObjetivo/);
  teams.onAuditFinished(A, { messages: ['Voy a revisar.', 'Conclusión: avanza, pero E2 se ha desviado.\n1. …'] });
  assert.match(delivered.at(-1).text, /^Conclusión: avanza, pero E2 se ha desviado/);
  assert.equal(delivered.at(-1).from.label, 'auditoría');
  assert.match(teams.lastAuditText(team), /Última auditoría .*\nConclusión: avanza/);
  assert.equal(teams.boardFor(team).audits.length, 1);
});

test('the auditor never waits for you: reads go, writes are refused with why, its questions skipped, its plan is its review', () => {
  const { teams, team, delivered } = stand();
  const A = { id: 'A', title: 'x', queued: [], items: [], auditFor: 'T1' };
  const ask = (extra, held = null) => {
    let got = null;
    teams.auditApproval(A, { options: [{ id: 'allow', label: 'Permitir', isAllow: true }, { id: 'session', label: 'Permitir en esta sesión', isAllow: true }, { id: 'deny', label: 'Denegar', isAllow: false }], respond: (c, a, note) => { got = { c, note }; }, ...extra }, held);
    return got;
  };
  assert.equal(ask({ toolName: 'Bash', input: { command: 'git log --oneline -20 && rg -n "OOM" docs' } }).c, 'allow');
  assert.equal(ask({ toolName: 'Bash', input: { command: 'git worktree list --porcelain' } }).c, 'allow');
  assert.equal(ask({ toolName: 'Bash', input: { command: "wsl -- bash -lc 'cd ~/app && git -C . log -5'" } }).c, 'allow');
  assert.equal(ask({ toolName: 'Read', input: { file_path: 'V:/x/PROGRESS.md' } }).c, 'allow');
  const rm = ask({ toolName: 'Bash', input: { command: 'rm -rf build' } });
  assert.equal(rm.c, 'deny');
  assert.match(rm.note, /Eres el auditor y solo lees: ese comando escribe/);
  assert.equal(ask({ toolName: 'Bash', input: { command: 'make -j8' } }).c, 'deny');
  assert.equal(ask({ toolName: 'Write', input: { file_path: 'a.md' } }).c, 'deny');
  assert.match(ask({ toolName: 'Bash', input: { command: 'cat x' } }, { reason: 'fuera del proyecto' }).note, /Relevo lo detiene \(fuera del proyecto\)/);
  assert.equal(ask({ questions: [{ question: '¿Sigo?' }] }).c, 'deny');
  // Antigravity offers to run again what it denied: a read goes, a write doesn't.
  const agy = (text) => { let got = null; teams.auditApproval(A, { toolName: 'agy', text, options: [{ id: 'retry', label: 'Permitir y reintentar', isAllow: true }, { id: 'deny', label: 'Ignorar', isAllow: false }], respond: (c) => { got = c; } }); return got; };
  assert.equal(agy('Bash run_command git log --oneline -30'), 'retry');
  assert.equal(agy('Bash run_command rm -rf out/wt-old'), 'deny');
  const plan = ask({ toolName: 'ExitPlanMode', input: { plan: 'Conclusión: el equipo se ha desviado del subhito 7.1.\n1. …' } });
  assert.equal(plan.c, 'deny');
  teams.onAuditFinished(A, { messages: [] });
  assert.match(delivered.at(-1).text, /^Conclusión: el equipo se ha desviado del subhito 7\.1/);
});

test('the next audit is due N hours after the last one ended, not after it started', () => {
  const { teams, team } = stand();
  const started = [];
  const A = { id: 'A', title: 'x', queued: [], items: [] };
  Object.assign(teams.host, {
    accountsById: new Map([['ACC', { id: 'ACC', name: 'Claude' }]]), _modelName: (a, m) => m,
    createThread: () => { teams.host.threads.set('A', A); return A; }, agents: new Map(),
    _startTurn: (t) => started.push(t), _push() {},
  });
  teams.setAudit(team, { accountId: 'acc', model: 'opus', every: 4 });
  team.leadTurns = 10;
  const t0 = team.audit.lastAt;
  teams.watchAudits(t0 + 5 * 3600);
  assert.equal(started.length, 1);
  // It ran late (it finished 3 h after starting) while the team went on working.
  const realNow = Date.now;
  Date.now = () => (t0 + 8 * 3600) * 1000;
  try { teams.onAuditFinished(A, { messages: ['Conclusión: bien.'] }); } finally { Date.now = realNow; }
  team.leadTurns = 20;
  teams.watchAudits(t0 + 9.5 * 3600);
  assert.equal(started.length, 1, 'not two in a row');
  teams.watchAudits(t0 + 12.5 * 3600);
  assert.equal(started.length, 2);
});

test('a new task in a fresh session (sesion="nueva"): the agent writes its handoff note, the task waits for its new session', () => {
  const { teams, team, lead, exec } = stand();
  teams._deliver = Teams.prototype._deliver;
  const rts = new Map();
  const rt = (t) => { if (!rts.has(t.id)) rts.set(t.id, { isRunning: false, approvals: new Map(), backgroundTasks: [], context: { used: 0, window: 475000 } }); return rts.get(t.id); };
  const started = [];
  Object.assign(teams.host, {
    _rt: rt, _renewLimit: () => 400_000, agents: new Map(), accountsById: new Map(), _switchSoon: () => false,
    _startTurn: (t, text, x, meta) => { started.push({ t: t.id, label: meta?.from?.label, prompt: meta?.prompt }); rt(t).isRunning = true; },
  });
  const E = teams.host.threads.get('E');
  rt(E).context.used = 320_000;
  // The orchestrator sees how full its session is.
  assert.match(teams._status(team, lead), /Ejecutor 1 [^|]*sesión con 320 k tokens/);
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'compón el APK multicore', attrs: { hito: '2', sesion: 'nueva' } });
  assert.equal(started.length, 1);
  assert.equal(started[0].label, 'traspaso', 'first its handoff note');
  assert.match(started[0].prompt, /tarea nueva que empiezas en limpio/);
  assert.equal(E.queued.length, 1, 'the task waits for its new session');
  assert.match(E.queued[0].prompt, /compón el APK multicore/);
  // Its note is in: a fresh session, and the task goes with it.
  rt(E).isRunning = false;
  E.items.push({ kind: 'user', from: { label: 'traspaso' } });
  teams.onTurnFinished(E, { text: 'Nota: T98 publicada en d3d9a8e2; QEMU libre.', messages: ['Nota: T98 publicada en d3d9a8e2; QEMU libre.'] });
  assert.equal(E.freshSession, true);
  assert.equal(E.teamPrimed, false, 'its next message brings the whole team preamble');
  assert.match(exec.handoffNote.text, /d3d9a8e2/);
  // Without sesion="nueva", or with little context, it stays in the same session.
  rt(E).context = { used: 30_000, window: 475000 };
  E.queued = [];
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'sigue', attrs: { hito: '2', sesion: 'nueva' } });
  assert.equal(started.at(-1).label, 'tarea T2', 'no handoff turn: straight to the task');
});

test('sesion="nueva" with the context size unknown: an agent with a session is renewed anyway, one without goes straight to the task', () => {
  // What happened on Antigravity, whose CLI said no context size: 28 tasks in a fresh session, none renewed.
  const { teams, team, lead } = stand();
  teams._deliver = Teams.prototype._deliver;
  const rts = new Map();
  const rt = (t) => { if (!rts.has(t.id)) rts.set(t.id, { isRunning: false, approvals: new Map(), backgroundTasks: [], context: null }); return rts.get(t.id); };
  const started = [];
  Object.assign(teams.host, {
    _rt: rt, _renewLimit: () => 400_000, agents: new Map(), accountsById: new Map(), _switchSoon: () => false,
    _startTurn: (t, text, x, meta) => { started.push({ t: t.id, label: meta?.from?.label }); rt(t).isRunning = true; },
  });
  const E = teams.host.threads.get('E');
  E.sessionId = 'agy-conversation-1';
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'compón el control desde fuentes', attrs: { hito: '2', sesion: 'nueva' } });
  assert.equal(started.at(-1).label, 'traspaso', 'first its handoff note, as with a known big context');
  assert.equal(E.queued.length, 1, 'the task waits for its new session');

  // No session yet: nothing to renew.
  const { teams: t2, team: team2, lead: lead2 } = stand();
  t2._deliver = Teams.prototype._deliver;
  const started2 = [];
  Object.assign(t2.host, {
    _rt: rt, _renewLimit: () => 400_000, agents: new Map(), accountsById: new Map(), _switchSoon: () => false,
    _startTurn: (t, text, x, meta) => { started2.push({ t: t.id, label: meta?.from?.label }); },
  });
  t2.host.threads.get('E').sessionId = null;
  rts.clear();
  t2._order(team2, lead2, { type: 'tarea', to: 'Ejecutor 1', body: 'sigue', attrs: { hito: '2', sesion: 'nueva' } });
  assert.match(started2.at(-1).label, /^tarea T/, 'straight to the task');
});

test("an agent that writes in the user's mailbox speaks as itself, not as the user, and is told not to", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-inbox-'));
  const { teams, team, delivered } = stand({ projectPath: dir });
  team.members.push({ threadId: 'E3', role: 'executor', name: 'Ejecutor 3' });
  const inbox = path.join(dir, '.relevo', 'al-orquestador');
  fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(path.join(inbox, 'e3-t96-qemu-window.txt'), 'T96 E3: solicito coordinar la ventana QEMU');
  fs.writeFileSync(path.join(inbox, 'revision-1300.md'), 'Prioridad: el APK multicore antes que la nave');
  teams.watchInbox(Date.now() + 10_000);
  const toLead = delivered.filter((d) => d.to === 'Orquestador');
  assert.equal(toLead.length, 2);
  const own = toLead.find((d) => d.from.name === 'Ejecutor 3');
  assert.match(own.text, /Lo dejó Ejecutor 3 en el buzón del usuario: es un mensaje suyo/);
  assert.equal(toLead.find((d) => d.from.name === 'Auditor externo').from.label, 'auditoría');
  assert.match(delivered.find((d) => d.to === 'Ejecutor 3').text, /No escribas en .relevo\/al-orquestador/);
  assert.equal(teams._inboxAuthor(team, 'nota.md', 'Revisión: el Ejecutor 3 se ha desviado'), null, 'naming an agent in the text is not signing it');
});

test('the ledger without SQLite keeps the same board and log in a JSON file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-ledger-'));
  for (const json of [true, false]) {
  const l = openLedger(dir, { json });
  const t = l.addTask('X', { owner: 'E1', text: 'haz algo con FIOS' });
  l.updateTask('X', t.id, { state: 'hecha', result: 'ok' });
  l.log('X', { kind: 'registro', by: 'O', text: 'Comprobado: el menú carga' });
  assert.equal(l.tasks('X')[0].state, 'hecha');
  assert.equal(l.search('X', 'menu carga')[0].text, 'Comprobado: el menú carga', 'accents and case don\'t matter');
  assert.equal(l.search('X', 'fios')[0].task.id, t.id);
  l.close();
  assert.ok(fs.existsSync(path.join(dir, json ? 'ledger.json' : 'ledger.db')));
  if (json) assert.equal(openLedger(dir, { json: true }).tasks('X')[0].result, 'ok', 'kept on disk');
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('an outside auditor: the board as a file to read, a folder to write to the orchestrator, a notice when a milestone is reached', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-board-'));
  const { teams, team, lead, delivered } = stand({ projectPath: dir });
  const pushes = [];
  teams.host._push = (t, title, body) => pushes.push([title, body]);
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'compón el APK 10', attrs: { hito: '2' } });
  teams._taskReport(team, team.members[1], 'ESTADO: hecho (T1)\nAPK 10 compuesto, SHA abc', 'hecha');
  const board = fs.readFileSync(path.join(dir, '.relevo', 'tablero.md'), 'utf8');
  assert.match(board, /\*\*T1\*\* · Ejecutor 1 · hecha · hito #2/);
  assert.match(board, /Última entrega: ESTADO: hecho \(T1\) APK 10 compuesto/);
  // Its review, left in the folder, reaches the orchestrator and moves to entregados/.
  const inbox = path.join(dir, '.relevo', 'al-orquestador');
  fs.mkdirSync(inbox, { recursive: true });
  fs.writeFileSync(path.join(inbox, 'revision.md'), 'Prioridad: cerrar R1 antes que G4.');
  teams.watchInbox(Date.now() + 10_000);
  assert.match(delivered.at(-1).text, /^Prioridad: cerrar R1 antes que G4\./);
  assert.equal(delivered.at(-1).from.name, 'Auditor externo');
  assert.deepEqual(fs.readdirSync(inbox).filter((f) => f !== 'entregados'), []);
  assert.equal(fs.readdirSync(path.join(inbox, 'entregados')).length, 1);
  teams.watchInbox(Date.now() + 20_000);
  assert.equal(delivered.filter((d) => d.from.name === 'Auditor externo').length, 1, 'once');
  // A milestone reached: in the log, and offered to your phone (the host sends it only if its switch is on).
  teams.setMilestones(team, '2', true);
  assert.deepEqual(pushes.at(-1), ['Hito conseguido', 'Hito #2 conseguido: Primera escena']);
  assert.match(teams.searchText(team, 'conseguido'), /Hito #2 conseguido/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a task paused (by the orchestrator or by you) stays on the board, its agent leaves it; resumed, it goes back to it', () => {
  const { teams, team, delivered, lead, exec } = stand();
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'GC de entradas activas' });
  assert.equal(exec.taskId, 1);
  teams._order(team, lead, { type: 'pausar', to: null, body: 'primero la memoria', attrs: { tarea: '1' } });
  const t = teams.ledger.task('T1', 1);
  assert.equal(t.state, 'pausada');
  assert.match(t.result, /^Pausada: primero la memoria/);
  assert.equal(exec.taskId, null, 'its agent is free');
  assert.match(delivered.at(-1).text, /Orquestador ha pausado T1: primero la memoria\. Déjala donde esté sin perder nada/);
  assert.equal(teams.ledger.tasks('T1').length, 1, 'still open, on the board');
  assert.match(teams._boardLine(team), /T1 Ejecutor 1 PAUSADA/);
  // A closed one can't be paused; the orchestrator hears why.
  teams._order(team, lead, { type: 'pausar', to: null, body: '7', attrs: { tarea: '7' } });
  assert.match(delivered.at(-1).text, /No hay ninguna tarea T7/);
  // Resumed with where to go on: back to its agent, in progress.
  teams._order(team, lead, { type: 'reanudar', to: null, body: 'sigue desde 2a63ad55', attrs: { tarea: '1' } });
  assert.equal(teams.ledger.task('T1', 1).state, 'en curso');
  assert.equal(exec.taskId, 1);
  assert.match(delivered.at(-1).text, /^Retoma T1: GC de entradas activas\n\nsigue desde 2a63ad55/);
  assert.equal(delivered.at(-1).from.taskId, 1);
  // From the apps: you pause it, you resume it (pending: the orchestrator gives it when it fits).
  teams.editTask('T1', { id: 1, state: 'pausada' });
  assert.equal(teams.ledger.task('T1', 1).state, 'pausada');
  assert.match(delivered.at(-1).text, /^El usuario ha pausado T1/);
  assert.match(team.notes.at(-1), /El usuario ha pausado la tarea T1/);
  const n = delivered.length;
  teams.editTask('T1', { id: 1, state: 'reabrir' });
  assert.equal(teams.ledger.task('T1', 1).state, 'pendiente');
  assert.equal(delivered.length, n, 'nothing sent behind the orchestrator');
  assert.match(team.notes.at(-1), /El usuario ha reanudado .* la tarea T1/);
  assert.equal(parseOrders('<relevo:pausar tarea="12">x</relevo:pausar>')[0].type, 'pausar');
});

test('the orchestrator asks the auditor: a read-only session with the question, the answer back to it; the periodic clock untouched', async () => {
  const { teams, team, delivered, lead, notices } = stand();
  const started = [];
  const A = { id: 'A', title: 'x', queued: [], items: [] };
  let busy = false;
  Object.assign(teams.host, {
    accountsById: new Map([['ACC', { id: 'ACC', name: 'Claude' }]]), _modelName: (a, m) => m,
    createThread: () => { teams.host.threads.set('A', A); return A; }, agents: new Map(),
    _startTurn: (t, text, x, meta) => started.push({ t, text, prompt: meta.prompt, from: meta.from }), _push() {},
  });
  teams._busy = () => busy;
  // Without an auditor: told so.
  teams._order(team, lead, { type: 'auditor', to: null, body: '¿Seguimos con el GC?' });
  assert.match(delivered.at(-1).text, /No se ha podido consultar al auditor: el equipo no tiene auditor/);
  team.leadTurns = 10;
  // An auditor you haven't let it consult: told to ask you instead, no session.
  teams.setAudit(team, { accountId: 'acc', model: 'opus', every: 4 });
  teams._order(team, lead, { type: 'auditor', to: null, body: '¿Seguimos con el GC?' });
  assert.match(delivered.at(-1).text, /el usuario no deja consultar al auditor.*<relevo:pedir>/);
  assert.equal(started.length, 0);
  assert.match(teams.setAudit(team, { accountId: 'acc', model: 'opus', every: 4, orchestratorAsks: true }), /Ya puedes consultar al auditor/);
  const clock = team.audit.lastAt;
  teams._order(team, lead, { type: 'tarea', to: 'Auditor', body: '¿Vale la pena otro APK de memoria o desglosamos antes?' });
  assert.equal(started.length, 1, 'para="Auditor" is a question for it');
  assert.equal(A.mode, 'plan');
  assert.match(started[0].prompt, /Orquestador \(el orquestador\) te consulta:\n«¿Vale la pena otro APK/);
  assert.doesNotMatch(started[0].prompt, /6\. Orden:/, 'no full audit asked');
  assert.match(notices.at(-1), /^Consulta al auditor:/);
  // Another question while it answers: it waits its turn.
  busy = true;
  teams._order(team, lead, { type: 'auditor', to: null, body: 'Y otra cosa' });
  assert.equal(started.length, 1);
  busy = false;
  // Its agent ends a turn between two steps, with nothing said, and then carries on: the answer that comes is still
  // the answer to the question (to the orchestrator, not a periodic audit for you), and nothing is given up on.
  const before = delivered.length;
  teams.onAuditFinished(A, { messages: [] });
  assert.equal(delivered.length, before);
  assert.doesNotMatch(notices.at(-1), /no ha terminado bien/);
  teams.onAuditFinished(A, { messages: ['Respuesta: desglosad antes.\nEvidencia: …'] });
  assert.equal(delivered.at(-1).from.label, 'respuesta');
  assert.match(delivered.at(-1).text, /^Respuesta: desglosad antes/);
  assert.equal(team.audit.lastAt, clock, 'the periodic audits keep their clock');
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(started.length, 2, 'the waiting question goes next');
  assert.match(started[1].prompt, /«Y otra cosa»/);
  // One that really ends with nothing: given up on once it has been quiet a while, and the orchestrator is told.
  teams.host._rt = () => ({ isRunning: false, approvals: new Map(), backgroundTasks: [] });
  teams.onAuditFinished(A, { messages: [] }, true);
  assert.match(notices.at(-1), /La consulta al auditor no ha terminado bien/);
  assert.equal(A.auditAsk, null);
});

test('fixing one already fixed says nothing; only a decision that doesn\'t exist is reported; in one message the last word counts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-board-'));
  const { teams, team, lead, delivered } = stand({ projectPath: dir });
  for (let i = 1; i <= 5; i++) teams.addDecision(team, `Decisión de rumbo ${i}`, 'Orquestador');
  const pinned = () => team.decisions.filter((d) => d.pinned).map((d) => d.id);
  teams._order(team, lead, { type: 'fijar', to: null, body: '3' });
  const before = delivered.length;
  teams._order(team, lead, { type: 'fijar', to: null, body: '3, 4' });
  teams._order(team, lead, { type: 'soltar', to: null, body: '5' });
  assert.deepEqual(pinned(), [3, 4]);
  assert.equal(delivered.length, before, 'no warning for one already fixed or released');
  teams._order(team, lead, { type: 'fijar', to: null, body: '3 y 99' });
  assert.equal(delivered.length, before + 1);
  assert.match(delivered.at(-1).text, /No existe la decisión #99/);
  assert.doesNotMatch(delivered.at(-1).text, /#3/);
  // A message that fixes and releases the same ones back and forth: what it says last wins.
  const loop = `Recojo la sonda.\n${'<relevo:fijar>2</relevo:fijar><relevo:soltar>2</relevo:soltar>'.repeat(6)}<relevo:soltar>3</relevo:soltar><relevo:fijar>3</relevo:fijar><relevo:soltar>4</relevo:soltar>`;
  const thread = teams.host.threads.get('L');
  const item = { id: 'm', kind: 'assistant', text: loop };
  const notices = [];
  teams.host._append = (th, it) => notices.push(it.text);
  teams._dispatch(team, lead, thread, parseOrders(loop), [item]);
  assert.deepEqual(pinned(), [3]);
  assert.deepEqual(notices, ['Decisión soltada: #4'], 'one notice, not one per tag');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a message stuck in a loop: the repeated order goes nowhere, the rest does, and the orchestrator is told once', async () => {
  const { orderFlood, ORDER_FLOOD } = await import('../lib/team.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-board-'));
  const { teams, team, lead, delivered, notices } = stand({ projectPath: dir });
  const head = 'Leído el informe. <relevo:tarea para="Ejecutor 1">Recoge la sonda t339.</relevo:tarea> Y busco antes una cosa: <relevo:buscar>sonda t339</relevo:buscar>\n\n';
  const loop = Array.from({ length: 60 }, (_, i) => `<relevo:buscar>${i + 1}</relevo:buscar>`).join('\n\n');
  assert.deepEqual(orderFlood(head), []);
  const [flood] = orderFlood(head + loop);
  assert.equal(flood.type, 'buscar');
  assert.equal(flood.n, 61);
  assert.ok(flood.at > head.indexOf('</relevo:tarea>'), 'the loop starts after the task');
  assert.equal(orderFlood(Array.from({ length: ORDER_FLOOD }, (_, i) => `<relevo:cerrar tarea="${i}">ok</relevo:cerrar>`).join('')).length, 0, 'closing 20 tasks is not a loop');
  const cleanup = [630, 771, 1122, 1125, 1338, 1345, 1397, 1543, 1662, 1715, 1745, 1836, 1900, 1902, 1966, 1984, 1994, 2005, 2007, 2008, 2012, 2013, 2015, 2017, 2018, 2020, 2023, 2026, 2030];
  assert.deepEqual(orderFlood(cleanup.map((n) => `<relevo:cerrar tarea="${n}" estado="descartada">Línea antigua inactiva; conservar evidencias.</relevo:cerrar>`).join(' ')), [], 'closing 29 old tasks for the same reason is a clean-up');
  assert.equal(orderFlood(Array.from({ length: 25 }, () => '<relevo:cerrar tarea="5">ok</relevo:cerrar>').join(' '))[0]?.type, 'cerrar', 'the same task over and over is a loop');
  const item = { id: 'm', kind: 'assistant', text: head + loop };
  teams._dispatch(team, lead, teams.host.threads.get('L'), parseOrders(item.text), [item]);
  const toExec = delivered.filter((d) => d.to === 'Ejecutor 1');
  assert.equal(toExec.length, 1, 'the task still goes');
  const warnings = delivered.filter((d) => d.to === 'Orquestador' && d.from?.label === 'aviso');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].text, /bucle repitiendo <relevo:buscar> 61 veces/);
  assert.equal(delivered.filter((d) => d.from?.label === 'búsqueda').length, 0, 'no search at all');
  assert.ok(notices.some((n) => /Mensaje en bucle: «buscar» 61 veces/.test(n)));
  teams._dispatch(team, lead, teams.host.threads.get('L'), parseOrders(item.text), [item]);
  assert.equal(delivered.filter((d) => d.from?.label === 'aviso').length, 1, 'told once');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the host cuts a team message where its loop starts and stops the agent', async () => {
  const { Host } = await import('../lib/host.mjs');
  let interrupted = 0;
  const appended = [];
  const fake = { _rt: () => ({}), log() {}, _append: (t, it) => appended.push(it.text), agents: new Map([['L', { interrupt: () => interrupted++ }]]) };
  const t = { id: 'L', title: 'Orquestador', team: { id: 'T1', role: 'orchestrator' } };
  const it = { text: 'Recojo con E4 la sonda. <relevo:tarea para="Ejecutor 4">Recoge el run.</relevo:tarea>\n\n' };
  for (let i = 0; i < 30 && !it.loopCut; i++) { it.text += '<relevo:fijar>661</relevo:fijar>\n\n<relevo:soltar>661</relevo:soltar>\n\n'.repeat(3); Host.prototype._cutLoop.call(fake, t, it); }
  assert.ok(it.loopCut, 'cut');
  assert.equal(it.text, 'Recojo con E4 la sonda. <relevo:tarea para="Ejecutor 4">Recoge el run.</relevo:tarea>');
  assert.equal(interrupted, 1);
  assert.match(appended[0], /Relevo cortó este mensaje: repetía «fijar» en bucle/);
  const solo = { text: 'x'.repeat(5000) };
  Host.prototype._cutLoop.call(fake, { id: 'S', title: 'Hilo suelto' }, solo);
  assert.equal(solo.loopCut, undefined, 'only team threads');
});

test('the auditor runs only when you chose: on demand, every N hours, on a milestone if you ticked it', () => {
  const { teams, team } = stand();
  const started = [];
  const A = { id: 'A', title: 'x', queued: [], items: [] };
  Object.assign(teams.host, {
    accountsById: new Map([['ACC', { id: 'ACC', name: 'Claude' }]]), _modelName: (a, m) => m,
    createThread: () => { teams.host.threads.set('A', A); return A; }, agents: new Map(),
    _startTurn: (t, text) => started.push(text), _push() {}, _saveState() {}, _broadcastSnapshot() {},
  });
  teams._busy = () => false;
  team.leadTurns = 10;
  // On demand: nothing on its own, neither with time nor on a milestone; your button does run it.
  assert.equal(teams.setAudit(team, { accountId: 'acc', model: 'opus', every: 0 }), null);
  assert.deepEqual([team.audit.onMilestone, team.audit.orchestratorAsks], [false, false]);
  team.leadTurns = 50;
  teams.watchAudits(team.audit.lastAt + 100 * 3600);
  teams.setMilestones(team, '2', true);
  assert.equal(started.length, 0);
  teams.runAudit(team.id, true);
  assert.deepEqual(started, ['Auditoría del equipo (pedida por el usuario)']);
  // An auditor set up before this (no flags): no audit on a milestone either.
  delete team.audit.onMilestone;
  teams._milestoneReached(team, [{ id: 3, text: 'x' }]);
  assert.equal(started.length, 1);
  // Every N hours; changing only the schedule keeps the other choices.
  assert.match(teams.setAudit(team, { accountId: 'acc', model: 'opus', every: 2, onMilestone: true }), /cada 2 h y al conseguirse un hito/);
  assert.equal(teams.setAudit(team, { accountId: 'acc', model: 'opus', every: 6 }).includes('al conseguirse un hito'), true);
  assert.equal(team.audit.onMilestone, true);
  team.leadTurns = 60;
  teams.watchAudits(team.audit.lastAt + 7 * 3600);
  assert.equal(started.at(-1), 'Auditoría periódica del equipo');
  team.leadTurns = 70;
  teams._milestoneReached(team, [{ id: 4, text: 'y' }]);
  assert.equal(started.length, 3, 'on a milestone, now that you ticked it');
});

test('a task can ask for an effort: capped by you, one its model has, and back to its own when it ends', () => {
  const { teams, team, delivered, lead, exec } = stand();
  const E = teams.host.threads.get('E');
  Object.assign(E, { accountId: 'A', model: 'sol', effort: 'medium' });
  const set = [];
  teams.host.accountsById = new Map([['A', { id: 'A', models: [{ id: 'sol', efforts: ['low', 'medium', 'high', 'xhigh'] }] }]]);
  teams.host.agents = new Map([['E', { setEffort: (e) => set.push(e) }]]);
  const order = (attrs, body = 'haz x') => teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body, attrs: { para: 'Ejecutor 1', ...attrs } });
  const warnings = () => delivered.filter((d) => d.to === 'Orquestador').map((d) => d.text);

  // Asked in Spanish: the task runs with it, and the agent heard it before the task.
  order({ esfuerzo: 'alto' });
  assert.equal(E.effort, 'high');
  assert.deepEqual(set, ['high']);
  assert.deepEqual(exec.taskEffort, { base: 'medium', effort: 'high', taskId: 1, accountId: 'A', model: 'sol' });
  // Its report of that task: back to its own.
  teams._restoreEffort(team, exec, 1);
  assert.equal(E.effort, 'medium');
  assert.equal(exec.taskEffort, undefined);

  // More than you allow (high unless you chose): capped, and the orchestrator hears it.
  order({ esfuerzo: 'muy alto' });
  assert.equal(E.effort, 'high');
  assert.match(warnings().at(-1), /permite como mucho esfuerzo alto; la tarea va con alto/);
  // The next task without esfuerzo=: its own again. A report of an older task leaves the current one alone.
  order({});
  assert.equal(E.effort, 'medium');
  order({ esfuerzo: 'bajo' });
  teams._restoreEffort(team, exec, 3);
  assert.equal(E.effort, 'low', 'T3 was an earlier task: T4 keeps its effort');
  // Closed or paused: back to its own.
  teams.closeTasks(team, [4], 'descartada', 'ya no', 'Orquestador');
  assert.equal(E.effort, 'medium');

  // A level its model doesn't have: the nearest below.
  team.taskEffort = 'max';
  order({ esfuerzo: 'máximo' });
  assert.equal(E.effort, 'xhigh');
  assert.match(warnings().at(-1), /su modelo no tiene esfuerzo máximo; la tarea va con muy alto/);
  teams.pauseTasks(team, [5], 'luego', 'Orquestador');
  assert.equal(E.effort, 'medium');

  // You changed its effort in the meantime: yours stays.
  order({ esfuerzo: 'alto' });
  E.effort = 'low';
  teams._restoreEffort(team, exec, 6);
  assert.equal(E.effort, 'low');

  // You don't allow it: its own, and the orchestrator is told.
  team.taskEffort = 'off';
  order({ esfuerzo: 'alto' });
  assert.equal(E.effort, 'low');
  assert.match(warnings().at(-1), /no deja elegir el esfuerzo/);
  // A task that didn't go out leaves the effort as it was.
  team.taskEffort = 'high';
  teams._deliver = (tm, m, text, from) => { if (m.name !== 'Orquestador') return 'bounced'; delivered.push({ to: m.name, text, from }); return 'sent'; };
  order({ esfuerzo: 'alto' });
  assert.equal(E.effort, 'low');
  assert.equal(exec.taskEffort, undefined);
});

test('a model with its effort built in runs the task with its own, and the orchestrator hears why', () => {
  const { teams, team, delivered, lead, exec } = stand();
  const E = teams.host.threads.get('E');
  Object.assign(E, { accountId: 'G', model: 'gemini-4-neon-high', effort: null });
  const set = [];
  teams.host.accountsById = new Map([['G', { id: 'G', models: [{ id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', efforts: null, defaultEffort: 'high' }] }]]);
  teams.host._modelName ??= (a, id) => a?.models?.find((m) => m.id === id)?.name ?? id;
  teams.host.agents = new Map([['E', { setEffort: (e) => set.push(e) }]]);
  const order = (attrs) => teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'haz x', attrs: { para: 'Ejecutor 1', ...attrs } });
  const toExec = () => delivered.filter((d) => d.to === 'Ejecutor 1').length;
  const warnings = () => delivered.filter((d) => d.to === 'Orquestador').map((d) => d.text);

  // Another level than the model's: the thread's effort is left alone (its CLI would refuse the turn), the
  // task still goes out, and the orchestrator is told.
  order({ esfuerzo: 'medio' });
  assert.equal(E.effort, null);
  assert.deepEqual(set, []);
  assert.equal(exec.taskEffort, undefined);
  assert.equal(toExec(), 1, 'the task reached the agent');
  assert.match(warnings().at(-1), /Gemini 4 Neon \(High\)\) lleva el esfuerzo fijo, alto; la tarea va con ese/);
  // The model's own level: nothing to say.
  const before = warnings().length;
  order({ esfuerzo: 'alto' });
  assert.equal(E.effort, null);
  assert.equal(warnings().length, before);
  assert.equal(toExec(), 2);
});


test('periodic chores: the orchestrator has no clock, Relevo hands it each one when it is due', async () => {
  const { chorePeriod, choreEvery, CHORES_MAX } = await import('../lib/team.mjs');
  assert.deepEqual(['4h', '30m', '90 min', '2 d', '1,5h', '6', '1m', '30d'].map(chorePeriod), [14400, 1800, 5400, 172800, 5400, 21600, 600, 604800]);
  assert.deepEqual(['', 'pronto', '-2h', '0h'].map(chorePeriod), [null, null, null, null]);
  assert.deepEqual([14400, 1800, 86400, 172800].map(choreEvery), ['cada 4 h', 'cada 30 min', 'cada día', 'cada 2 días']);

  const { teams, team, delivered, lead } = stand();
  teams.host._saveState ??= () => {};
  teams.host._broadcastSnapshot ??= () => {};
  const notices = [];
  const leadThread = teams.host.threads.get(lead.threadId);
  const append = teams.host._append;
  teams.host._append = (t, it) => { notices.push(it.text); return append?.(t, it); };
  const say = (text) => teams._dispatch(team, lead, leadThread, parseOrders(text), null);
  const toLead = () => delivered.filter((d) => d.to === 'Orquestador').map((d) => d.text);

  // The orchestrator sets one, in Spanish and with the accent or without.
  say('<relevo:periódica cada="4h">Comprueba el espacio libre de C: y V:; con menos de 40 GB, avisa al usuario con la lista de retirada.</relevo:periódica>');
  assert.equal(team.chores.length, 1);
  assert.deepEqual([team.chores[0].id, team.chores[0].every], [1, 14400]);
  assert.match(notices.at(-1), /Tarea periódica #1 \(cada 4 h\): Comprueba el espacio libre/);
  // Without a period it is told how.
  say('<relevo:periodica>Algo sin periodo</relevo:periodica>');
  assert.equal(team.chores.length, 1);
  assert.match(toLead().at(-1), /Dime cada cuánto.*<relevo:periodica cada="4h">/s);

  // Not before its time; then once, and not again until the next period.
  const t0 = team.chores[0].lastAt;
  const before = toLead().length;
  teams.watchChores(t0 + 14399);
  assert.equal(toLead().length, before);
  teams.watchChores(t0 + 14400);
  assert.equal(toLead().length, before + 1);
  assert.match(toLead().at(-1), /#1 \(cada 4 h\): Comprueba el espacio libre.*tú decides qué hacer.*<relevo:periodica quitar="1"\/>/s);
  assert.equal(delivered.at(-1).from.label, 'tarea periódica');
  teams.watchChores(t0 + 14400 + 60);
  assert.equal(toLead().length, before + 1);

  // A paused team isn't woken; the chore comes when it resumes.
  team.status = 'paused';
  teams.watchChores(t0 + 3 * 14400);
  assert.equal(toLead().length, before + 1);
  team.status = 'active';
  teams.watchChores(t0 + 3 * 14400);
  assert.equal(toLead().length, before + 2);

  // You add and remove them too; several due at once go as one message.
  assert.match(teams.editChores(team, { add: 'Anota el tamaño del VHDX', every: '1d' }), /Tarea periódica #2 \(cada día\)/);
  teams.watchChores(t0 + 20 * 86400);
  assert.match(toLead().at(-1), /#1 \(cada 4 h\).*\n#2 \(cada día\)/s);
  assert.equal(delivered.at(-1).from.label, 'tareas periódicas');
  say('<relevo:periodica quitar="1"/>');
  assert.deepEqual(team.chores.map((c) => c.id), [2]);
  assert.throws(() => teams.editChores(team, { remove: 9 }), /No hay ninguna tarea periódica #9/);
  for (let i = 0; i < CHORES_MAX - 1; i++) teams.editChores(team, { add: `x${i}`, every: 3600 });
  assert.throws(() => teams.editChores(team, { add: 'una más', every: 3600 }), /Ya hay 8 tareas periódicas/);
});

test('a task effort on a model that carries its level in the name runs on the sibling with that level, and goes back', () => {
  const { teams, team, delivered, lead, exec } = stand();
  const E = teams.host.threads.get('E');
  Object.assign(E, { accountId: 'G', model: 'gemini-4-neon-high', effort: null });
  const fixed = (id, level) => ({ id, name: id, efforts: null, defaultEffort: level });
  teams.host.accountsById = new Map([['G', { id: 'G', models: [fixed('gemini-4-neon-high', 'high'), fixed('gemini-4-neon-xhigh', 'xhigh'), fixed('gemini-4-neon-medium', 'medium'), fixed('gemini-4-neon-low', 'low'), fixed('gemini-4-carbon-low', 'low'), fixed('claude-opus-5-5-medium', 'medium')] }]]);
  teams.host._modelName ??= (a, id) => id;
  const selects = [];
  teams.host.select = (t, accountId, model, carryOn, auto) => { selects.push({ model, auto }); t.model = model; };
  teams.host.agents = new Map([['E', { setEffort() { throw new Error('no --effort for these models'); } }]]);
  const order = (attrs) => teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'haz x', attrs: { para: 'Ejecutor 1', ...attrs } });
  const warnings = () => delivered.filter((d) => d.to === 'Orquestador').map((d) => d.text);

  // esfuerzo="medio" on Neon High: the task runs on Neon Medium, switched by Relevo (not by you: its home stays).
  order({ esfuerzo: 'medio' });
  assert.equal(E.model, 'gemini-4-neon-medium');
  assert.deepEqual(selects.at(-1), { model: 'gemini-4-neon-medium', auto: true });
  assert.deepEqual(exec.taskEffort, { base: null, effort: 'medium', taskId: 1, accountId: 'G', model: 'gemini-4-neon-medium', baseModel: 'gemini-4-neon-high' });
  assert.equal(E.effort, null);
  // Its report of that task: back to its own model.
  teams._restoreEffort(team, exec, 1);
  assert.equal(E.model, 'gemini-4-neon-high');
  assert.equal(exec.taskEffort, undefined);

  // Another effort while still on a sibling: counted from its own model, never from the sibling.
  order({ esfuerzo: 'bajo' });
  order({ esfuerzo: 'medio' });
  assert.equal(E.model, 'gemini-4-neon-medium');
  assert.equal(exec.taskEffort.baseModel, 'gemini-4-neon-high');
  // The next task without esfuerzo=, or with its own level: its own model again.
  order({});
  assert.equal(E.model, 'gemini-4-neon-high');
  order({ esfuerzo: 'bajo' });
  order({ esfuerzo: 'alto' });
  assert.equal(E.model, 'gemini-4-neon-high');
  assert.equal(exec.taskEffort, undefined);
  // More than you allow: the highest sibling under your cap, and the orchestrator hears which.
  order({ esfuerzo: 'muy alto' });
  assert.equal(E.model, 'gemini-4-neon-high');
  assert.match(warnings().at(-1), /permite como mucho esfuerzo alto; la tarea va con gemini-4-neon-high/);
  // You changed its model meanwhile: yours stays when the task ends.
  order({ esfuerzo: 'bajo' });
  E.model = 'claude-opus-5-5-medium';
  teams._restoreEffort(team, exec);
  assert.equal(E.model, 'claude-opus-5-5-medium');
  // A family without siblings keeps its only level, as before.
  order({ esfuerzo: 'bajo' });
  assert.equal(E.model, 'claude-opus-5-5-medium');
  assert.match(warnings().at(-1), /lleva el esfuerzo fijo, medio; la tarea va con ese/);
});


test('commands that reached the shell empty are counted, so nobody blames the machine', async () => {
  const { blankCommands } = await import('../lib/team.mjs');
  // As an executor's turn left them: two real commands and two that ran as «powershell -Command ''».
  const items = [
    { kind: 'assistant', text: 'Reviso el cliente FTP.' },
    { kind: 'tool', toolName: 'Shell', text: 'python tools/dev_ftp --help', output: 'usage: dev_ftp …' },
    { kind: 'tool', toolName: 'Shell', text: '', title: '', output: '$ "C:\\\\WINDOWS\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -Command \'\'' },
    { kind: 'tool', toolName: 'Shell', text: '   ', output: '' },
    { kind: 'tool', toolName: 'Editar', text: '' },
    { kind: 'tool', toolName: 'Shell', text: 'git status --short' },
  ];
  assert.equal(blankCommands(items), 2);
  assert.equal(blankCommands(items.slice(0, 2)), 0);
  assert.equal(blankCommands(null), 0);
});

test('an order that went out without its code block, before an update, is not sent again; a new one goes with it', () => {
  const { teams, team, lead, delivered } = stand();
  const L = teams.host.threads.get('L');
  const ran = [];
  teams.runOrder = (...a) => ran.push(a[2]);
  const block = '```bash\nmake gate\n```';
  const text = `<relevo:tarea para="Ejecutor 1">Repite:\n\n${block}\n\nEntrega.</relevo:tarea>\n<relevo:ejecutar>\n${block}\n</relevo:ejecutar>`;
  // As 0.7.110 left it: each order marked as it read it, without the block.
  const old = { id: 'o', kind: 'assistant', text, orderSigs: ['tarea|Ejecutor 1|Repite:\n\n\n\nEntrega.', 'ejecutar||'] };
  teams._dispatch(team, lead, L, [], [old]);
  assert.equal(delivered.length, 0);
  assert.deepEqual(ran, [], 'nor is what the block held run now');
  // The same in a new message: whole, once, and on one line in the board.
  const fresh = { id: 'n', kind: 'assistant', text };
  teams._dispatch(team, lead, L, [], [fresh]);
  assert.equal(delivered.filter((d) => d.text.includes(`Repite:\n\n${block}\n\nEntrega.`)).length, 1);
  assert.deepEqual(ran, [['make gate']]);
  assert.equal(teams.ledger.tasks(team.id).find((x) => x.owner === 'Ejecutor 1' && /gate/.test(x.text))?.text, 'Repite: make gate Entrega.');
  teams.host._rt(L).sentOrders = new Set(); // after a restart
  teams._dispatch(team, lead, L, [], [fresh]);
  assert.equal(ran.length, 1);
  // Two orders that differ only in their block are two.
  const pair = { id: 'p', kind: 'assistant', text: '<relevo:ejecutar>\n```\necho a\n```\n</relevo:ejecutar>\n<relevo:ejecutar>\n```\necho b\n```\n</relevo:ejecutar>' };
  teams._dispatch(team, lead, L, [], [pair]);
  assert.deepEqual(ran.slice(1), [['echo a'], ['echo b']]);
});

test('a plan written as thirty milestones is a plan, not a loop: they are all made', async () => {
  const { orderFlood } = await import('../lib/team.mjs');
  const { teams, team, lead, delivered } = stand();
  team.nextMilestone = 2;
  const steps = ['Base del 133', 'Cuota de saltos', 'Corpus sin profiler', 'Llamadas al sistema', 'Renderer por objeto', 'Corpus limpio', 'Orden de memoria', 'Esperas e hilos'];
  const plan = Array.from({ length: 29 }, (_, i) => `<relevo:hito padre="2">${steps[i % steps.length]}, paso ${String.fromCharCode(97 + i)}: ${'xyzwvu'[i % 6].repeat(3 + (i % 5))}</relevo:hito>`).join('\n');
  assert.deepEqual(orderFlood(plan), []);
  const item = { id: 'p', kind: 'assistant', text: `Creo los subhitos del plan.\n${plan}` };
  teams._dispatch(team, lead, teams.host.threads.get('L'), parseOrders(item.text), [item]);
  assert.equal(team.milestones.filter((m) => m.parent === 2).length, 29);
  assert.equal(delivered.filter((d) => d.from?.label === 'aviso').length, 0, 'nobody is told about a loop');
  // The same one again and again still is one, and so is more of anything than anybody writes by hand.
  assert.equal(orderFlood(Array.from({ length: 25 }, () => '<relevo:hito padre="2">Base del 133</relevo:hito>').join('\n'))[0].type, 'hito');
  assert.equal(orderFlood(Array.from({ length: 70 }, (_, i) => `<relevo:hito>${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + (i >> 2))} distinto</relevo:hito>`).join('\n'))[0].n, 70);
});

test('a milestone marked by mistake goes back to pending, and a task given to the wrong milestone is moved', () => {
  const { teams, team, lead, delivered, notices } = stand();
  team.nextMilestone = 2; // the stand's two milestones are #1 and #2
  teams._order(team, lead, { type: 'hito', to: null, body: 'Esperas activas', attrs: { padre: '2' } });
  const sub = team.milestones.at(-1);
  assert.equal(sub.id, 3);
  teams._order(team, lead, { type: 'hecho', to: null, body: String(sub.id) });
  assert.equal(sub.done, true);
  teams._order(team, lead, { type: 'hecho', to: null, body: '', attrs: { quitar: String(sub.id) } });
  assert.equal(sub.done, false);
  assert.equal(sub.doneAt, undefined);
  assert.ok(notices.some((n) => new RegExp(`Hito de nuevo pendiente: #${sub.id} Esperas activas`).test(n)));
  teams._order(team, lead, { type: 'hecho', to: null, body: '', attrs: { quitar: '99' } });
  assert.match(delivered.at(-1).text, /Ningún hito conseguido con ese número \(99\)/);
  // A task that went to the milestone in progress, when it belonged to the new sub-milestone.
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'recompila la base' });
  const [t1] = teams.ledger.tasks('T1');
  assert.equal(t1.milestone, 3, 'to the sub-milestone in progress');
  teams._order(team, lead, { type: 'hito', to: null, body: '1', attrs: { tarea: String(t1.id) } });
  assert.equal(teams.ledger.task('T1', t1.id).milestone, 1);
  assert.ok(notices.some((n) => /T1 pasa al hito #1: Menú/.test(n)));
  assert.equal(team.milestones.length, 3, 'no milestone is made by that order');
  teams._order(team, lead, { type: 'hito', to: null, body: '77', attrs: { tarea: String(t1.id) } });
  assert.match(delivered.at(-1).text, /No existe ese hito/);
  teams._order(team, lead, { type: 'hito', to: null, body: '1', attrs: { tarea: '500' } });
  assert.match(delivered.at(-1).text, /No hay ninguna tarea T500/);
});

test('the orchestrator removes stale milestones, rewrites or moves one, and rewrites the goal; the old goes to the log', () => {
  const { teams, team, lead, delivered, notices } = stand();
  team.nextMilestone = 2;
  team.milestones.push(
    { id: 3, text: 'Plan viejo', done: false, at: 1 }, { id: 4, text: 'Noche: lote', done: false, at: 1, parent: 3 },
    { id: 5, text: 'Relojes: subir CPU', done: false, at: 1, parent: 2 }, { id: 6, text: 'Plan nuevo', done: false, at: 1 },
    { id: 7, text: 'Paso suelto', done: false, at: 1 }, { id: 8, text: 'Con tarea', done: false, at: 1 },
  );
  team.nextMilestone = 8;
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'algo en curso', attrs: { para: 'Ejecutor 1', hito: '8' } });
  const [t1] = teams.ledger.tasks('T1');
  assert.equal(t1.milestone, 8);

  // Removed with its sub-milestones; the one with an open task stays, and the orchestrator is told why.
  teams._order(team, lead, { type: 'hito', to: null, body: 'de un plan ya cerrado', attrs: { quitar: '3, 5, 8, 99' } });
  assert.deepEqual(team.milestones.map((m) => m.id), [1, 2, 6, 7, 8]);
  assert.ok(notices.some((n) => /Hitos quitados: #3, #4, #5/.test(n)));
  assert.match(delivered.at(-1).text, /No he quitado el #8: tiene tareas abiertas \(T1\)[\s\S]*No hay ningún hito #99/);
  const log = teams.ledger.search('T1', 'quitados', { kinds: ['registro'] });
  assert.match(log[0].text, /Hitos quitados \(de un plan ya cerrado\): #3 Plan viejo · #4 Noche: lote · #5 Relojes: subir CPU/);

  // Rewritten; moved under another with its text kept; back to the top; no cycles, no fourth level.
  teams._order(team, lead, { type: 'hito', to: null, body: 'Paso suelto, ya concreto', attrs: { editar: '7' } });
  assert.equal(team.milestones.find((m) => m.id === 7).text, 'Paso suelto, ya concreto');
  teams._order(team, lead, { type: 'hito', to: null, body: '', attrs: { editar: '7', padre: '6' } });
  assert.equal(team.milestones.find((m) => m.id === 7).parent, 6);
  assert.equal(team.milestones.find((m) => m.id === 7).text, 'Paso suelto, ya concreto', 'no text: only moved');
  assert.deepEqual(team.milestones.map((m) => m.id), [1, 2, 6, 7, 8], 'right after its new parent');
  assert.ok(notices.some((n) => /Hito #7 cambiado \(bajo el #6\): Paso suelto, ya concreto/.test(n)));
  teams._order(team, lead, { type: 'hito', to: null, body: '', attrs: { editar: '6', padre: '7' } });
  assert.match(delivered.at(-1).text, /no puede colgar de sí mismo ni de uno de sus subhitos/);
  teams._order(team, lead, { type: 'hito', to: null, body: 'Subpaso', attrs: { padre: '7' } });
  const sub = team.milestones.find((m) => m.text === 'Subpaso');
  teams._order(team, lead, { type: 'hito', to: null, body: '', attrs: { editar: '6', padre: '2' } });
  assert.match(delivered.at(-1).text, /No caben más de 3 niveles/);
  assert.equal(team.milestones.find((m) => m.id === 6).parent, undefined);
  teams._order(team, lead, { type: 'hito', to: null, body: '', attrs: { editar: '7', padre: '0' } });
  assert.equal(team.milestones.find((m) => m.id === 7).parent, undefined, 'padre="0": top level');
  assert.equal(sub.parent, 7, 'its sub-milestones go with it');
  assert.deepEqual(team.milestones.slice(-2).map((m) => m.id), [7, sub.id], 'at the end, with its own');
  teams._order(team, lead, { type: 'hito', to: null, body: 'Menú', attrs: { editar: '7' } });
  assert.match(delivered.at(-1).text, /Ya hay un hito con ese texto: el #1/);

  // The goal: rewritten whole, the old one in the log, the decisions it names pinned.
  teams.addDecision(team, 'usamos video_core como base', 'usuario');
  const d = team.decisions.at(-1);
  teams._order(team, lead, { type: 'objetivo', to: null, body: `60 fps estables.\n\nRumbo (decisión #${d.id}): video_core.` });
  assert.equal(team.goal, `60 fps estables.\n\nRumbo (decisión #${d.id}): video_core.`);
  assert.equal(d.pinned, true);
  assert.ok(notices.some((n) => /Nuevo objetivo del equipo: 60 fps estables\./.test(n)));
  assert.match(teams.ledger.search('T1', 'objetivo anterior', { kinds: ['registro'] })[0].text, /Objetivo cambiado\. El anterior: Objetivo \(decisiones #2\)/);
  teams._order(team, lead, { type: 'objetivo', to: null, body: '' });
  assert.match(delivered.at(-1).text, /Escribe el objetivo entero/);
  assert.deepEqual(parseOrders('<relevo:objetivo>nuevo</relevo:objetivo> <relevo:hito quitar="3,4">viejos</relevo:hito>').map((o) => o.type), ['objetivo', 'hito']);
});

test('up to 24 decisions can be pinned', () => {
  const { teams, team } = stand();
  for (let i = 1; i <= 25; i++) teams.addDecision(team, `regla permanente número ${i} del equipo`, 'usuario');
  const ids = team.decisions.map((d) => d.id);
  assert.equal(teams.pinDecisions(team, ids.slice(0, 24).join(','), true).length, 24);
  assert.equal(teams.pinDecisions(team, String(ids[24]), true).length, 0, 'the 25th is not');
  assert.equal(team.decisions.filter((d) => d.pinned).length, 24);
});

test("an orchestrator's turn that says and does nothing for four minutes while an agent is free is cut, once, and both are told", async () => {
  const { LEAD_STALL } = await import('../lib/team.mjs');
  const { teams, team, lead, delivered, notices } = stand();
  const rts = new Map();
  const rt = (t) => { if (!rts.has(t)) rts.set(t, { isRunning: false, approvals: new Map(), backgroundTasks: [] }); return rts.get(t); };
  const cut = [], pushed = [];
  Object.assign(teams.host, { _rt: rt, cutStalled: (t) => { cut.push(t.id); return true; }, _push: (t, title, body) => pushed.push(`${title}: ${body}`) });
  const L = teams.host.threads.get('L'), E = teams.host.threads.get('E'), R = teams.host.threads.get('R');
  const at = 1_000_000;
  Object.assign(rt(L), { isRunning: true, turnStartedAt: at - LEAD_STALL - 300, lastOutputAt: at - LEAD_STALL - 60 });
  rt(R).isRunning = true; // the researcher works; the executor is free
  // A command of its own still running is work, not a stall.
  L.items.push({ id: 'c', kind: 'tool', toolState: 'running', date: at - 700 });
  teams.watchStalled(at);
  assert.deepEqual(cut, []);
  L.items[0].toolState = 'done';
  teams.watchStalled(at);
  assert.deepEqual(cut, ['L']);
  assert.equal(LEAD_STALL, 240, 'four minutes: its turns take seconds');
  assert.match(notices.at(-1), /Relevo ha cortado el turno de Orquestador: llevaba 5 min sin decir ni hacer nada y Ejecutor 1 está libre\. Lo que ya había ordenado ha salido/);
  assert.match(delivered.at(-1).text, /Relevo ha cortado tu turno anterior: llevabas 5 min[\s\S]*primero reparte lo pendiente/);
  assert.equal(delivered.at(-1).to, 'Orquestador');
  assert.match(pushed[0], /Orquestador estaba parado: Llevaba 5 min/);
  teams.watchStalled(at + 60);
  assert.equal(cut.length, 1, 'once per turn');
  // Another turn: with everyone at work and nothing waiting for it, a long think holds nobody.
  Object.assign(rt(L), { turnStartedAt: at + 100, lastOutputAt: at + 100 });
  rt(E).isRunning = true;
  teams.watchStalled(at + 100 + LEAD_STALL + 5);
  assert.equal(cut.length, 1);
  // …but a message waiting for it does.
  L.queued.push({ text: 'informe' });
  teams.watchStalled(at + 100 + LEAD_STALL + 5);
  assert.equal(cut.length, 2);
  assert.match(notices.at(-1), /hay 1 mensaje esperando/);
  // Never while it writes its handoff note, waits for a permission, or has just said something.
  Object.assign(rt(L), { turnStartedAt: at + 5000, lastOutputAt: at + 5000 });
  lead.noteRequested = true;
  teams.watchStalled(at + 5000 + LEAD_STALL + 5);
  lead.noteRequested = false;
  rt(L).approvals.set('a', () => {});
  teams.watchStalled(at + 5000 + LEAD_STALL + 5);
  rt(L).approvals.clear();
  rt(L).lastOutputAt = at + 5000 + LEAD_STALL;
  teams.watchStalled(at + 5000 + LEAD_STALL + 5);
  assert.equal(cut.length, 2);
});

test("a handoff note's turn that stays open once the note is written is closed, so the session renews (the orchestrator's six minutes on 3-dic)", async () => {
  const { NOTE_STALL, NOTE_SILENT } = await import('../lib/team.mjs');
  assert.equal(NOTE_STALL, 60);
  assert.equal(NOTE_SILENT, 300);
  const { teams, lead, exec, notices } = stand();
  const rts = new Map();
  const rt = (t) => { if (!rts.has(t)) rts.set(t, { isRunning: false, approvals: new Map(), backgroundTasks: [] }); return rts.get(t); };
  const cut = [];
  Object.assign(teams.host, { _rt: rt, cutStalled: (t) => { cut.push(t.id); return true; }, _push() {} });
  const L = teams.host.threads.get('L'), E = teams.host.threads.get('E');
  const at = 3_000_000;
  // The orchestrator wrote its note at once; then its turn stayed open with nothing more coming.
  lead.noteRequested = true;
  L.items.push({ id: 'u', kind: 'user', from: { label: 'traspaso' } }, { id: 'n', kind: 'assistant', text: `Traspaso 03-dic≈19:00. ${'Comprobado: R3 y T2592 sin mejora en FPS; E4 recoge los runs. '.repeat(5)}` });
  Object.assign(rt(L), { isRunning: true, turnStartedAt: at - 100, lastOutputAt: at - NOTE_STALL + 1 });
  teams.watchStalled(at);
  assert.deepEqual(cut, [], 'not while the note may still be coming');
  teams.watchStalled(at + 1);
  assert.deepEqual(cut, ['L']);
  assert.match(notices.at(-1), /Relevo cierra el turno de la nota de traspaso: la nota ya estaba escrita y en 60 s no ha llegado nada más/);
  teams.watchStalled(at + 200);
  assert.equal(cut.length, 1, 'once per turn');
  // An executor that hasn't written a word: given NOTE_SILENT, and not while a command of its own runs.
  exec.noteRequested = true;
  E.items.push({ id: 'u2', kind: 'user', from: { label: 'traspaso' } }, { id: 'c', kind: 'tool', toolState: 'running' });
  Object.assign(rt(E), { isRunning: true, turnStartedAt: at, lastOutputAt: 0 });
  teams.watchStalled(at + NOTE_SILENT - 1);
  teams.watchStalled(at + NOTE_SILENT + 1);
  assert.equal(cut.length, 1);
  E.items.at(-1).toolState = 'done';
  teams.watchStalled(at + NOTE_SILENT + 1);
  assert.deepEqual(cut, ['L', 'E']);
  assert.match(notices.at(-1), /en 301 s no ha escrito nada\. La sesión se renueva sin nota/);
  // Nobody writing a note: this rule doesn't touch them.
  Object.assign(rt(E), { turnStartedAt: at + 1000, lastOutputAt: at + 1000 });
  exec.noteRequested = false;
  teams.watchStalled(at + 1000 + NOTE_SILENT + 5);
  assert.equal(cut.length, 2);
});

test('a permission for an orchestrator in the middle of a long turn reaches it without cutting it (Codex), and its decision goes out as soon as it writes it', () => {
  const { teams, team, lead, exec, notices } = stand();
  teams._deliver = Teams.prototype._deliver;
  const rts = new Map();
  const rt = (t) => { if (!rts.has(t.id)) rts.set(t.id, { isRunning: false, approvals: new Map(), backgroundTasks: [], context: { used: 0 } }); return rts.get(t.id); };
  const steered = [], resolved = [];
  let steerTakes = true, refuseLater = null;
  const L = teams.host.threads.get('L'), E = teams.host.threads.get('E');
  Object.assign(teams.host, {
    _rt: rt, agents: new Map(), accountsById: new Map(), _switchSoon: () => false, _renewLimit: () => 400_000,
    _startTurn: () => { throw new Error('nobody is idle here'); },
    steer: (t, text, meta, otherwise) => { if (!steerTakes) return false; steered.push({ t: t.id, text, prompt: meta.prompt }); refuseLater = otherwise; return true; },
    _item: (t, id) => t.items.find((i) => i.id === id), _touch() {},
    _resolve: (t, id, opt) => { rt(t).approvals.delete(id); resolved.push({ id, opt }); },
  });
  L.team = { id: 'T1', role: 'orchestrator', name: 'Orquestador' };
  rt(L).isRunning = true;
  rt(E).isRunning = true;
  // Ejecutor 1 asks; the orchestrator is busy: it reads it now, in the same turn.
  assert.equal(teams._toLead(team, exec, 'permiso', 'Ejecutor 1 pide permiso para ejecutar: python tools/dev_ftp collect-batch'), 'sent');
  assert.equal(steered.length, 1);
  assert.match(steered[0].prompt, /^\[Ejecutor 1 · permiso\]\nEjecutor 1 pide permiso/);
  assert.equal(L.queued.length, 0);
  // A report still waits for its turn to end, as before.
  assert.equal(teams._toLead(team, exec, 'informe', 'ESTADO: hecho (T1)'), 'queued');
  assert.equal(steered.length, 1);
  assert.equal(L.queued.length, 1);
  // Codex refuses it after all: it waits with the rest, never lost.
  refuseLater();
  assert.equal(L.queued.length, 1);
  assert.match(L.queued[0].prompt, /pide permiso para ejecutar: python tools\/dev_ftp/);
  // An agent that can't take it mid-turn, or an orchestrator writing its handoff note: queued.
  steerTakes = false;
  assert.equal(teams._toLead(team, exec, 'permiso', 'otra cosa'), 'queued');
  steerTakes = true;
  lead.noteRequested = true;
  assert.equal(teams._toLead(team, exec, 'permiso', 'y otra'), 'queued');
  assert.equal(steered.length, 1);
  lead.noteRequested = false;
  // Its decision, written mid-turn: the permission is resolved at once; its other orders wait for the turn's end.
  E.items.push({ id: 'p', kind: 'approval', reviewBy: 'Orquestador', reviewAt: 1, options: [{ id: 'accept', label: 'Permitir', isAllow: true }, { id: 'decline', label: 'Denegar', isAllow: false }] });
  rt(E).approvals.set('p', () => {});
  const said = { id: 'a1', kind: 'assistant', text: 'Encaja con T2657. <relevo:aprobar para="Ejecutor 1"/> <relevo:registro>03-dic: E4 recoge los runs</relevo:registro>' };
  teams.onAssistantText(L, said);
  assert.deepEqual(resolved, [{ id: 'p', opt: 'accept' }]);
  assert.match(notices.find((n) => /^Entregas:/.test(n)) ?? '', /aprobar → Ejecutor 1/);
  assert.ok(!(team.log ?? []).length, 'the record waits for the end of its turn');
  // At the turn's end the approval doesn't go twice.
  const sent = teams._dispatch(team, lead, L, parseOrders(said.text), [said]);
  assert.ok(!sent.some((x) => x.type === 'aprobar'));
  assert.equal(resolved.length, 1);
});

test("an orchestrator's turn that ends without a word gets its message again, twice at most, then you are told", () => {
  const { teams, team, lead, delivered, notices } = stand();
  const pushed = [];
  teams.host._push = (t, title, body) => pushed.push(`${title}: ${body}`);
  teams._checkBudget = () => {};
  const L = teams.host.threads.get('L');
  L.team = { id: 'T1', role: 'orchestrator', name: 'Orquestador' };
  const input = { id: 'i1', kind: 'user', text: 'ESTADO: hecho (T2375)\nLa corrección está en 1013e330.', from: { name: 'Ejecutor 4', label: 'informe' } };
  teams.onTurnFinished(L, { items: [], text: '', messages: [], errors: [], silent: true, input });
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].to, 'Orquestador');
  assert.equal(delivered[0].from.label, 'reintento');
  assert.match(delivered[0].text, /terminó sin ninguna respuesta[\s\S]*respóndelo ahora:\n\nESTADO: hecho \(T2375\)\nLa corrección está en 1013e330\./);
  assert.match(notices.at(-1), /Relevo le vuelve a pasar el mensaje/);
  teams.onTurnFinished(L, { items: [], text: '', messages: [], errors: [], silent: true, input: { id: 'i2', text: delivered[0].text } });
  assert.equal(delivered.length, 2, 'a second empty turn: once more');
  teams.onTurnFinished(L, { items: [], text: '', messages: [], errors: [], silent: true, input: { id: 'i3', text: delivered[1].text } });
  assert.equal(delivered.length, 2, 'a third: no more retries');
  assert.match(notices.at(-1), /3 turnos seguidos han terminado sin ninguna respuesta\. Relevo no lo reintenta más/);
  assert.match(pushed[0], /Orquestador no responde: 3 turnos seguidos sin ninguna respuesta/);
  assert.equal(lead.emptyTurns, 3);
  // A turn that says something resets the count; an empty one after it is retried again.
  teams._dispatch = () => []; teams._offerParked = () => {}; teams._receipt = () => {}; teams._maybeRefreshLead = () => {};
  teams.onTurnFinished(L, { items: [], text: 'Sin cambios.', messages: ['Sin cambios.'], errors: [] });
  assert.equal(lead.emptyTurns, 0);
  teams.onTurnFinished(L, { items: [], text: '', messages: [], errors: [], silent: true, input });
  assert.equal(delivered.length, 3);
  // A turn it started by itself, with no message in: nothing to send again, nobody to tell.
  const before = [delivered.length, pushed.length, lead.emptyTurns];
  teams.onTurnFinished(L, { items: [], text: '', messages: [], errors: [], silent: true, input: null });
  assert.deepEqual([delivered.length, pushed.length, lead.emptyTurns], before);
  assert.ok(team);
});

test("the orchestrator's requests for you are numbered and kept until you answer, close or dismiss them, or it withdraws them", () => {
  const { teams, team, lead, delivered, notices } = stand();
  const pushed = [];
  const L = teams.host.threads.get('L');
  L.team = { id: 'T1', role: 'orchestrator', name: 'Orquestador' };
  Object.assign(teams.host, { _push: (t, title, body) => pushed.push(`${title}: ${body}`) });
  teams._order(team, lead, parseOrders('<relevo:pedir>Prueba F3-AF-APP.apk en la demo: FPS y estabilidad 3 min.</relevo:pedir>')[0]);
  teams._order(team, lead, parseOrders('<relevo:pedir>¿Subo el APK de diagnóstico o esperamos a F4?</relevo:pedir>')[0]);
  assert.deepEqual(teams.openAsks(team).map((a) => [a.id, a.state, a.by]), [[1, 'abierta', 'Orquestador'], [2, 'abierta', 'Orquestador']]);
  assert.match(notices.at(-1), /P2 fijada para el usuario/);
  assert.match(pushed.at(-1), /Orquestador te pide algo: P2 · ¿Subo el APK/);
  assert.equal(L.attention.kind, 'pedir');
  // It reminds itself of what is still open.
  assert.match(teams._asksLine(team), /P1 \(\d\d:\d\d\) «Prueba F3-AF-APP\.apk[^»]*» \| P2/);
  // It withdraws one: a newer APK replaces the test. Withdrawing it again, or one that never was, is explained.
  const complaints = [];
  teams._complain = (tm, m, text) => complaints.push(text);
  teams._order(team, lead, parseOrders('<relevo:pedir quitar="1"/>')[0]);
  assert.equal(team.asks[0].state, 'retirada');
  assert.match(notices.at(-1), /P1 retirada: ya no se le pide al usuario/);
  assert.deepEqual(teams._orderRefs(team, '<relevo:pedir quitar="1"/>'), { p: { 1: 'Prueba F3-AF-APP.apk en la demo: FPS y estabilidad 3 min.' } });
  // You answer P2 from its chat: the answer goes with what was asked, and P2 closes.
  const text = teams.answerAsk(L, 2, 'Espera a F4.');
  assert.equal(text, 'Sobre P2 (me pediste: «¿Subo el APK de diagnóstico o esperamos a F4?»):\n\nEspera a F4.');
  assert.equal(team.asks[1].state, 'respondida');
  assert.equal(L.attention, null, 'nothing open: the mark goes');
  assert.equal(teams.answerAsk(L, 99, 'hola'), 'hola', 'an unknown request: the text as it was');
  // Done or dismissed by you: it's told.
  teams._order(team, lead, parseOrders('<relevo:pedir>Prueba el bindings.</relevo:pedir>')[0]);
  teams.byId = () => team;
  teams.closeAsk('T1', 3, 'descartada');
  assert.equal(team.asks[2].state, 'descartada');
  assert.match(delivered.at(-1).text, /El usuario ha descartado P3 \(«Prueba el bindings\.»\): no lo va a hacer/);
  assert.equal(delivered.at(-1).to, 'Orquestador');
  assert.throws(() => teams.closeAsk('T1', 3, 'hecha'), /P3 ya está descartada/);
  assert.throws(() => teams.closeAsk('T1', 7, 'hecha'), /No hay ninguna petición P7/);
  assert.deepEqual(teams.openAsks(team), []);
  assert.equal(teams._asksLine(team), '');
  assert.ok(complaints.length === 0 || complaints.every((c) => /P\d/.test(c)));
});

test('after its session is renewed, an orchestrator with nothing on its way picks up by itself', () => {
  const { teams, team, lead, delivered } = stand();
  const L = teams.host.threads.get('L');
  assert.equal(teams._resumeAfterRenew(team, lead, L), false, 'no renewal pending: nothing to pick up');
  L.handoffPending = true;
  L.queued.push({ text: 'informe de Ejecutor 1' });
  assert.equal(teams._resumeAfterRenew(team, lead, L), false, 'a message on its way already carries the handoff');
  L.queued.length = 0;
  assert.equal(teams._resumeAfterRenew(team, lead, L), true);
  assert.equal(delivered.at(-1).to, 'Orquestador');
  assert.equal(delivered.at(-1).from.label, 'sesión nueva');
  assert.match(delivered.at(-1).text, /Sesión renovada\. Sigue donde lo dejaste[\s\S]*repártela/);
  team.status = 'paused';
  assert.equal(teams._resumeAfterRenew(team, lead, L), false);
});

test('the host cuts a stalled turn the way it cuts a loop: an interrupt, so the turn ends as usual', async () => {
  const { Host } = await import('../lib/host.mjs');
  let interrupted = 0, changed = 0;
  const rt = { isRunning: true };
  const fake = { _rt: () => rt, _changed: () => changed++, agents: new Map([['L', { interrupt: () => interrupted++ }]]), stop() {}, _next() {} };
  const t = { id: 'L', title: 'Orquestador', queued: [] };
  assert.equal(Host.prototype.cutStalled.call(fake, t), true);
  assert.equal(interrupted, 1);
  assert.equal(rt.statusLine, 'Relevo corta un turno parado…');
  assert.equal(rt.stopRequested, undefined, 'not stopped by you: what it had ordered still goes out');
  assert.equal(t.queuePaused, undefined, 'and its queue is not held back');
  clearTimeout(rt.stallTimer);
  rt.isRunning = false;
  assert.equal(Host.prototype.cutStalled.call(fake, t), false, 'nothing to cut when it is not in a turn');
  assert.equal(interrupted, 1);
});

test('an order that names a decision, a milestone or a task by number carries what that is, for the window to show it', async () => {
  const { orderRefLines } = await import('../ui/state.mjs');
  const { teams, team, lead } = stand();
  team.nextMilestone = 2;
  teams.addDecision(team, 'mover a /sdcard/old/ los APK ya superados, sin borrar', 'usuario');
  teams.addDecision(team, '/sdcard/ conserva solo la referencia vigente y los APK de la guía de pruebas activa', 'usuario');
  const [old, rule] = team.decisions.map((d) => d.id);
  teams.pinDecisions(team, String(old), true);
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'recompila la base del 133' });
  const [task] = teams.ledger.tasks('T1');
  const item = { id: 'm', kind: 'assistant', text: `Sustituyo la regla.\n<relevo:soltar>${old}</relevo:soltar>\n<relevo:descartar>${old}</relevo:descartar>\n<relevo:fijar>${rule}</relevo:fijar>\n<relevo:hecho>2</relevo:hecho>\n<relevo:cerrar tarea="${task.id}">comprobado con el hash</relevo:cerrar>` };
  teams._dispatch(team, lead, teams.host.threads.get('L'), parseOrders(item.text), [item]);
  // The retired decision is gone from the team, but the message still says what it was.
  assert.equal(team.decisions.some((d) => d.id === old), false);
  assert.equal(team.decisions.find((d) => d.id === rule).pinned, true);
  assert.match(item.refs.d[old], /mover a \/sdcard\/old\//);
  assert.match(item.refs.d[rule], /solo la referencia vigente/);
  assert.equal(item.refs.m[2], 'Primera escena');
  assert.equal(item.refs.t[task.id], 'Ejecutor 1: recompila la base del 133');
  // What the window puts under each order.
  assert.deepEqual(orderRefLines({ type: 'soltar', body: String(old) }, item.refs, team), [{ tag: `#${old}`, text: item.refs.d[old] }]);
  assert.deepEqual(orderRefLines({ type: 'fijar', body: `${rule}` }, item.refs, team).map((x) => x.tag), [`#${rule}`]);
  assert.deepEqual(orderRefLines({ type: 'hecho', body: '2' }, item.refs, team), [{ tag: '#2', text: 'Primera escena' }]);
  assert.deepEqual(orderRefLines({ type: 'cerrar', tarea: String(task.id), body: 'comprobado' }, item.refs, team), [{ tag: `T${task.id}`, text: 'Ejecutor 1: recompila la base del 133' }]);
  // An older message, from before the host noted anything: from the team as it is now; what's gone shows nothing.
  assert.deepEqual(orderRefLines({ type: 'fijar', body: String(rule) }, null, team).map((x) => x.text), [team.decisions.find((d) => d.id === rule).text]);
  assert.deepEqual(orderRefLines({ type: 'soltar', body: String(old) }, null, team), []);
  assert.deepEqual(orderRefLines({ type: 'tarea', to: 'Ejecutor 1', body: 'haz x', hito: '2' }, item.refs, team), [], 'an order with its own text needs no context');
  assert.deepEqual(orderRefLines({ type: 'hecho', quitar: '2', body: '' }, item.refs, team), [{ tag: '#2', text: 'Primera escena' }]);
});

test('no permission waits: undecided by the orchestrator in two minutes, or by you two minutes after it reached you, it is denied and the agent looks for another way', async () => {
  const { PERMIT_WAIT, USER_PERMIT_WAIT } = await import('../lib/team.mjs');
  assert.equal(PERMIT_WAIT, 120);
  assert.equal(USER_PERMIT_WAIT, 120);
  const { teams, team, delivered, notices } = stand();
  const E = teams.host.threads.get('E'), L = teams.host.threads.get('L');
  const rts = new Map();
  const rt = (t) => { if (!rts.has(t)) rts.set(t, { isRunning: true, approvals: new Map(), backgroundTasks: [] }); return rts.get(t); };
  const resolved = [];
  Object.assign(teams.host, {
    _rt: rt, _item: (t, id) => t.items.find((i) => i.id === id), _touch() {},
    accountsById: new Map([['codex', { kind: 'codex' }]]),
    _resolve: (t, id, opt, answers, note) => { const it = t.items.find((i) => i.id === id); rt(t).approvals.delete(id); resolved.push({ t: t.id, id, opt, note }); it.resolution ??= opt; },
  });
  E.accountId = 'codex';
  const at = 2_000_000;
  const card = (t, id, extra) => { const it = { id, kind: 'approval', date: at, title: 'Bash: rm -rf /home/x', options: [{ id: 'accept', label: 'Permitir', isAllow: true }, { id: 'decline', label: 'Denegar', isAllow: false }], ...extra }; t.items.push(it); rt(t).approvals.set(id, () => {}); return it; };
  // With the orchestrator since at: not yet at 119 s, denied at 120.
  const a = card(E, 'a', { reviewBy: 'Orquestador', reviewAt: at, guard: 'borrado recursivo (rm -r)', critical: true });
  teams.watchPermits(at + 119);
  assert.equal(resolved.length, 0);
  teams.watchPermits(at + 120);
  assert.deepEqual(resolved.map((r) => [r.id, r.opt]), [['a', 'decline']]);
  assert.match(resolved[0].note, /Relevo ha denegado esta acción: Orquestador no lo ha decidido en 2 min\. No la repitas: busca otra forma de hacerlo que no la necesite[\s\S]*sigue con el resto de tu tarea/);
  assert.equal(a.resolution, 'Denegado por Relevo (sin respuesta a tiempo)');
  assert.equal(delivered.find((d) => d.to === 'Ejecutor 1')?.from.label, 'permiso denegado', 'an agent that is not Claude reads why as a message');
  assert.match(delivered.find((d) => d.to === 'Orquestador').text, /Relevo ha denegado un permiso de Ejecutor 1 \(borrado recursivo \(rm -r\)\): Orquestador no lo ha decidido en 2 min[\s\S]*no esperes al usuario/);
  assert.ok(notices.some((n) => /Permiso denegado por Relevo: Orquestador no lo ha decidido en 2 min/.test(n)));
  // Yours: straight from the guard (a disk's root), counted from when it arrived…
  card(E, 'b', { guard: 'borrado recursivo (rm -r) sobre la raíz de un disco (/)' });
  teams.watchPermits(at + 100);
  assert.equal(resolved.length, 1);
  teams.watchPermits(at + 121);
  assert.match(resolved.at(-1).note, /nadie lo ha aprobado en 2 min/);
  // …or passed on to you by the orchestrator: from when it reached you, not from when it was asked.
  card(E, 'c', { reviewBy: 'Orquestador', reviewAt: at, escalated: 'Orquestador prefiere que lo decidas tú', escalatedAt: at + 100 });
  teams.watchPermits(at + 200);
  assert.equal(resolved.at(-1).id, 'b');
  teams.watchPermits(at + 221);
  assert.equal(resolved.at(-1).id, 'c');
  // The orchestrator's own: denied too, with nobody else to tell. A question is not a permission.
  card(L, 'd', { guard: 'formateo de disco' });
  card(E, 'q', { questions: [{ question: '¿Rojo o azul?' }] });
  const toLead = delivered.filter((d) => d.to === 'Orquestador').length;
  teams.watchPermits(at + 500);
  assert.deepEqual(resolved.map((r) => r.id), ['a', 'b', 'c', 'd']);
  assert.equal(delivered.filter((d) => d.to === 'Orquestador' && d.from.label === 'aviso').length, toLead, 'its own denial needs no notice about someone else');
});

test('the orchestrator is told it has two minutes and that denying, with an alternative, is the default', () => {
  const { teams, team, lead, delivered } = stand();
  const E = teams.host.threads.get('E');
  Object.assign(teams.host, { _rt: () => ({ isRunning: false, approvals: new Map(), backgroundTasks: [], turnItems: [] }), _item: () => null, _toLead: undefined });
  teams._toLead = (tm, m, kind, text) => { delivered.push({ to: 'Orquestador', text }); return 'sent'; };
  const item = { id: 'p', kind: 'approval' };
  teams._askLead(team, team.members[1], E, item, { command: 'cp a /opt/b' }, { reason: 'escribe fuera de la carpeta del proyecto (/opt/b)' });
  assert.match(delivered.at(-1).text, /Si no lo ves claro, deniégalo y dile qué hacer en su lugar[\s\S]*Decide en menos de 2 min[\s\S]*Relevo lo deniega solo/);
  assert.doesNotMatch(delivered.at(-1).text, /Ante la duda, consulta/);
});

test("the auditor's answers never push, and a periodic review only by its switch; a question whose model ran out is still answered as one", () => {
  const { teams, team, delivered, notices } = stand();
  const pushes = [];
  const A = { id: 'A', title: 'x', queued: [], items: [] };
  Object.assign(teams.host, {
    accountsById: new Map([['ACC', { id: 'ACC', name: 'Gemini' }]]), _modelName: (a, m) => m,
    createThread: () => { teams.host.threads.set('A', A); return A; }, agents: new Map(),
    _startTurn() {}, _push: (t, title, body, kind) => pushes.push(kind),
  });
  teams._busy = () => false;
  team.leadTurns = 10;
  teams.setAudit(team, { accountId: 'acc', model: 'gemini', every: 4, orchestratorAsks: true });
  const ended = (r, turn) => Host.prototype._auditTurnEnded.call({ teams, log() {} }, A, r, turn);
  // A periodic audit: to the orchestrator, marked in the apps, and offered to your phone as «auditoria» (a switch
  // that is off unless you turn it on).
  teams.runAudit(team.id);
  ended({}, [{ kind: 'assistant', text: 'Conclusión: alineado.' }]);
  assert.equal(delivered.at(-1).from.label, 'auditoría');
  assert.equal(teams.host.threads.get('L').attention.kind, 'auditoria');
  assert.deepEqual(pushes.splice(0), ['auditoria']);
  // The orchestrator asks and the auditor's model is out of quota: that turn doesn't end the question…
  const clock = team.audit.lastAt;
  teams.askAuditor(team, '¿Seguimos?', 'Orquestador');
  const said = delivered.length;
  ended({ limitHit: true }, [{ kind: 'error', text: 'Individual quota reached. Resets in 102h26m0s.' }]);
  assert.equal(A.auditAsk?.text, '¿Seguimos?');
  assert.equal(delivered.length, said);
  assert.doesNotMatch(notices.at(-1) ?? '', /no ha terminado bien/);
  // …and what the model it is relayed to says is the answer to it, not a periodic audit.
  ended({}, [{ kind: 'assistant', text: 'Respuesta: sí, seguid.' }]);
  assert.equal(delivered.at(-1).from.label, 'respuesta');
  assert.match(delivered.at(-1).text, /^Respuesta: sí, seguid/);
  assert.equal(team.audit.lastAt, clock, 'the periodic clock untouched');
  assert.equal(A.auditAsk, null);
  // A turn whose only words are its CLI's error: an error, not the answer.
  const err = "Claude Code can't use your Claude subscription, usually because a payment is past due";
  teams.askAuditor(team, '¿Y ahora?', 'Orquestador');
  ended({}, [{ kind: 'assistant', text: err }, { kind: 'error', text: err }]);
  assert.equal(delivered.length, said + 1);
  assert.match(notices.at(-1), /La consulta al auditor no ha terminado bien: Claude Code can't use/);
  // Stopped by you: nothing.
  teams.askAuditor(team, '¿Otra?', 'Orquestador');
  ended({ stopRequested: true }, [{ kind: 'assistant', text: 'Respuesta: a medias' }]);
  assert.equal(delivered.length, said + 1);
  assert.deepEqual(pushes, []);
  // A request from the orchestrator still reaches your phone.
  teams._attention(teams.host.threads.get('L'), 'pedir', 'Prueba el APK');
  assert.deepEqual(pushes, ['pedir']);
});

test('«Avisos»: each push goes out only if its switch is on; what asks you and a stopped team by default, the rest when you turn it on', () => {
  assert.deepEqual(NOTIFY_DEFAULTS, { pedir: true, permiso: true, parado: true, hito: false, auditoria: false, corte: false });
  assert.equal(notifyGroup('pedir'), 'pedir');
  assert.equal(notifyGroup('guard'), 'permiso');
  assert.equal(notifyGroup('approval'), 'permiso');
  assert.equal(notifyGroup('parado1796377073'), 'parado');
  assert.equal(notifyGroup('vacio-L-3'), 'parado');
  assert.equal(notifyGroup('pausa'), 'parado');
  assert.equal(notifyGroup('parado-turno1796377073'), 'corte', 'a turn Relevo cut is not a stopped team');
  assert.equal(notifyGroup('hito'), 'hito');
  assert.equal(notifyGroup('auditoria'), 'auditoria');
  assert.equal(notifyGroup('prueba'), null, 'the test push has no switch');
  const sent = [];
  const host = {
    state: { settings: {}, serverId: 'S', push: { devices: { d1: { name: 'iPhone' } } } }, config: { projectsRoot: '/tmp', maxAgents: 2 },
    pushSent: new Map(), peers: new Set(), threads: new Map(), accountsById: new Map(),
    _apnsConfig: () => ({}), apns: { send: (d, n) => { sent.push(n.kind); return Promise.resolve({ ok: true }); } },
    _projectsChanged() {}, log() {},
  };
  Object.defineProperty(host, 'settings', { get: Object.getOwnPropertyDescriptor(Host.prototype, 'settings').get });
  const push = (kind, id = kind) => Host.prototype._push.call(host, { id }, 'Título', 'Texto', kind);
  for (const k of ['pedir', 'guard', 'approval', 'parado1', 'vacio-L-3', 'pausa', 'hito', 'auditoria', 'parado-turno1', 'prueba']) push(k);
  assert.deepEqual(sent.splice(0), ['pedir', 'guard', 'approval', 'parado1', 'vacio-L-3', 'pausa', 'prueba']);
  // You turn milestones on and requests off; a switch that doesn't exist is ignored, and the others stay as they were.
  Host.prototype.setSettings.call(host, { notify: { hito: true, pedir: 0, otro: true } });
  assert.deepEqual(host.state.settings.notify, { hito: true, pedir: false });
  assert.deepEqual(host.settings.notify, { ...NOTIFY_DEFAULTS, hito: true, pedir: false });
  host.pushSent.clear();
  for (const k of ['pedir', 'hito', 'auditoria', 'guard']) push(k);
  assert.deepEqual(sent.splice(0), ['hito', 'guard']);
  // One switch at a time, as the iPhone sends it.
  Host.prototype.setSettings.call(host, { notify: { pedir: true } });
  assert.deepEqual(host.settings.notify, { ...NOTIFY_DEFAULTS, hito: true });
});

test('a new task once the last one is done starts light: compacted first, or a handoff note where it can\'t compact', () => {
  const { teams, team, lead, exec, notices } = stand();
  teams._deliver = Teams.prototype._deliver;
  const rts = new Map();
  const rt = (t) => { if (!rts.has(t.id)) rts.set(t.id, { isRunning: false, approvals: new Map(), backgroundTasks: [], context: { used: 85_000, window: null } }); return rts.get(t.id); };
  const started = [], compacted = [];
  let canCompact = true;
  const accounts = new Map([['gem', { kind: 'gemini' }], ['key', { kind: 'api:custom', usesAPIKey: true }]]);
  Object.assign(teams.host, {
    _rt: rt, _renewLimit: () => 400_000, agents: new Map(), accountsById: accounts, _switchSoon: () => false,
    _startTurn: (t, text, x, meta) => { started.push({ t: t.id, label: meta?.from?.label }); rt(t).isRunning = true; },
    _compact: (t, why) => { if (!canCompact) return false; compacted.push(why); rt(t).isRunning = true; rt(t).compacting = { at: 0 }; return true; },
  });
  const E = teams.host.threads.get('E');
  E.sessionId = 'agy-conv-1';
  E.accountId = 'gem';
  const give = (attrs = {}, type = 'tarea') => teams._order(team, lead, { type, to: 'Ejecutor 1', body: `tarea ${started.length}`, attrs: { hito: '2', ...attrs } });
  const finish = () => { teams.ledger.updateTask('T1', exec.taskId, { state: 'hecha' }); rts.clear(); started.length = 0; compacted.length = 0; E.queued.length = 0; E.teamPrimed = true; };
  rt(E).context = { used: 10_000, window: null };
  give(); // its first task, in a small session
  assert.deepEqual(compacted, []);
  finish();
  give();
  assert.equal(compacted.length, 1);
  assert.match(compacted[0], /Tarea nueva con la anterior ya terminada y 85 k tokens de contexto/);
  assert.equal(E.teamPrimed, false, 'the summary may keep little of the team\'s instructions: its task brings them again');
  assert.equal(started.length, 0, 'the task waits for the compaction');
  assert.equal(E.queued.length, 1);
  assert.match(E.queued[0].prompt, /tarea 0/);
  // The orchestrator keeps it as it is with sesion="sigue"; an urgent task steps into what it does.
  finish(); give({ sesion: 'sigue' }); assert.deepEqual(compacted, []);
  finish(); give({}, 'urgente'); assert.deepEqual(compacted, []);
  // Its last task still going (or waiting on a build): the new one may need what it has in its head.
  teams.ledger.updateTask('T1', exec.taskId, { state: 'en curso' }); rts.clear(); started.length = 0;
  give(); assert.deepEqual(compacted, []);
  // A small session; an agent on an API key (a local model spends no quota).
  finish(); rt(E).context = { used: 40_000, window: null }; give(); assert.deepEqual(compacted, []);
  finish(); E.accountId = 'key'; give(); assert.deepEqual(compacted, []);
  // An agent that can't compact (or did a few minutes ago): its handoff note first, then the task in a fresh session.
  finish(); E.accountId = 'gem'; canCompact = false; give();
  assert.equal(started[0]?.label, 'traspaso');
  assert.equal(exec.noteRequested, true);
  // Its compaction for the task failed (Host._compactDone): the same, whatever its size; otherwise only if full.
  exec.noteRequested = false; finish();
  assert.equal(teams.renewIfFull(E), false, 'not full: nothing now');
  assert.equal(teams.renewIfFull(E, { forTask: true }), true);
  assert.equal(started[0]?.label, 'traspaso');
  assert.match(notices.at(-1) ?? '', /Tarea nueva con la anterior ya terminada y 85 k tokens de contexto: antes, el agente escribe su nota de traspaso/);
});

test('sesion= reads the same for a task and for an inquiry: an inquiry no longer ignores sesion="limpia"', () => {
  assert.equal(sessionRenew({ sesion: 'limpia' }), 'clean');
  assert.equal(sessionRenew({ 'sesión': 'Nueva' }), true);
  assert.equal(sessionRenew({ sesion: 'sigue' }), false);
  assert.equal(sessionRenew({}), 'auto');
  assert.equal(sessionRenew(undefined, false), false, 'an urgent task keeps the session it has');
  const { teams, team, delivered, lead } = stand();
  const ask = (attrs) => teams._order(team, lead, { type: 'investigar', to: null, body: 'revisa el diff', ...(attrs ? { attrs } : {}) });
  ask({ sesion: 'limpia' });
  ask({ sesion: 'sigue' });
  ask();
  assert.deepEqual(delivered.filter((d) => d.to === 'Investigador').map((d) => d.from.renew), ['clean', false, 'auto']);
  // A task still reads it as before, an urgent one included.
  teams._order(team, lead, { type: 'urgente', to: 'Ejecutor 1', body: 'para', attrs: { sesion: 'limpia' } });
  teams._order(team, lead, { type: 'urgente', to: 'Ejecutor 1', body: 'para otra vez' });
  assert.deepEqual(delivered.filter((d) => d.to === 'Ejecutor 1').map((d) => d.from.renew), ['clean', undefined]);
});

test('sesion="limpia": no handoff note, a clean session at once with the team\'s memory and the task, not the task twice', () => {
  const { teams, team, lead, exec } = stand();
  teams._deliver = Teams.prototype._deliver;
  const rts = new Map();
  const rt = (t) => { if (!rts.has(t.id)) rts.set(t.id, { isRunning: false, approvals: new Map(), backgroundTasks: [], context: { used: 320_000, window: 475000 } }); return rts.get(t.id); };
  const started = [], cleaned = [];
  Object.assign(teams.host, {
    _rt: rt, _renewLimit: () => 400_000, agents: new Map(), accountsById: new Map(), _switchSoon: () => false,
    _startTurn: (t, text, x, meta) => { started.push({ t: t.id, label: meta?.from?.label, from: meta?.from }); rt(t).isRunning = true; },
    cleanStart: (t) => { cleaned.push(t.id); t.sessionId = null; t.teamPrimed = false; t.cleanSession = true; },
  });
  const E = teams.host.threads.get('E');
  E.sessionId = 'cx-thread-1';
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'mide el decodificador en consola', attrs: { hito: '2', sesion: 'limpia' } });
  assert.deepEqual(cleaned, ['E']);
  assert.equal(started.length, 1);
  assert.match(started[0].label, /^tarea T/, 'no note turn: straight to the task');
  // Its new session: the team's memory and a word that it starts clean; the task is the message itself.
  exec.task = { text: 'mide el decodificador en consola', state: 'en curso' };
  exec.handoffNote = { text: 'una nota vieja', at: Date.now() / 1000 };
  const withTask = preamble(teams.host, team, exec, 'clean', { taskInMessage: true });
  assert.match(withTask, /Empiezas una sesión nueva en limpio/);
  assert.doesNotMatch(withTask, /mide el decodificador/);
  assert.doesNotMatch(withTask, /nota de traspaso \(|una nota vieja/);
  assert.match(preamble(teams.host, team, exec, 'clean'), /en limpio[^\n]*Tu tarea actual \(en curso\): mide el decodificador/, 'started clean by you: its task, so it knows what it was on');
  // An agent with no session yet just gets the task.
  E.sessionId = null; E.handoffPending = false; cleaned.length = 0; rt(E).isRunning = false;
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'otra', attrs: { hito: '2', sesion: 'limpia' } });
  assert.deepEqual(cleaned, []);
});
