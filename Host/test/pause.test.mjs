// Pausing one agent of a team to save quota: it stays in the team, but the orchestrator can't give it anything,
// it starts no turn of its own, and the orchestrator knows who it can count on.
// Teams methods on a small stand-in host, with the ledger in memory.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Teams, isPaused, preamble } from '../lib/team.mjs';
import { Host } from '../lib/host.mjs';

function stand() {
  const thread = (id, title) => ({ id, title, queued: [], items: [], projectPath: '/proyecto', team: { id: 'T1' } });
  const L = thread('L', 'Orquestador'), E1 = thread('E1', 'Ejecutor 1'), E2 = thread('E2', 'Ejecutor 2'), R = thread('R', 'Investigador');
  const rts = new Map();
  const rt = (t) => { if (!rts.has(t.id)) rts.set(t.id, { isRunning: false, approvals: new Map(), backgroundTasks: [], context: { used: 0 } }); return rts.get(t.id); };
  const started = [], notices = [], cleared = [];
  const teams = Object.create(Teams.prototype);
  teams.host = {
    threads: new Map([['L', L], ['E1', E1], ['E2', E2], ['R', R]]), projects: () => [{ id: 'P', path: '/proyecto' }],
    accountsById: new Map(), agents: new Map(), settings: { maxAgents: 8 }, state: { settings: {} },
    _rt: rt, _renewLimit: () => 400_000, _switchSoon: () => false, _compact: () => false, _modelName: () => 'modelo',
    _startTurn: (t, text, x, meta) => { started.push({ to: t.id, label: meta?.from?.label, prompt: meta?.prompt ?? text }); rt(t).isRunning = true; },
    _append: (t, it) => notices.push({ to: t.id, text: it.text }), _changed() {}, _uuid: (() => { let n = 0; return () => `u${++n}`; })(),
    _clearLimitTimers: (t) => { cleared.push(t.id); rt(t).pendingRelay = null; rt(t).resumeAt = null; },
    log() {}, _saveState() {}, _saveThread() {}, _broadcastSnapshot() {},
  };
  const team = {
    id: 'T1', projectId: 'P', goal: 'Objetivo', status: 'active', auto: 0, held: [], findings: [],
    milestones: [{ id: 1, text: 'Primera escena', done: false }],
    members: [
      { threadId: 'L', role: 'orchestrator', name: 'Orquestador' },
      { threadId: 'E1', role: 'executor', name: 'Ejecutor 1' },
      { threadId: 'E2', role: 'executor', name: 'Ejecutor 2' },
      { threadId: 'R', role: 'researcher', name: 'Investigador' },
    ],
  };
  Object.defineProperty(teams, 'list', { value: [team] });
  const [lead, e1, e2, researcher] = team.members;
  // What the orchestrator is told: a message delivered to it now, or a note that goes with its next one.
  const toLead = () => started.filter((s) => s.to === 'L');
  return { teams, team, lead, e1, e2, researcher, rt, started, notices, cleared, toLead, threads: teams.host.threads };
}

test('a paused executor gets no task: the orchestrator hears who it can use, and nothing goes on the board', async () => {
  const { teams, team, lead, e1, e2, started, toLead, notices } = stand();
  await teams.update('T1', { members: [{ threadId: 'E2', paused: true }] });
  assert.equal(isPaused(e2), true);
  assert.ok(notices.some((n) => n.to === 'E2' && /En pausa: el equipo no le da nada hasta que lo reanudes/.test(n.text)), 'its thread says so');
  assert.equal(started.length, 0, 'pausing starts no turn: the orchestrator reads it with its next message');
  assert.match(team.notes.join('\n'), /Ejecutor 2 está EN PAUSA: el usuario lo ha parado para ahorrar cuota.*Disponibles: Ejecutor 1, Investigador\./);

  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 2', body: 'compila el APK' });
  assert.deepEqual(teams.ledger.tasks('T1'), [], 'no task on the board for it');
  assert.ok(!started.some((s) => s.to === 'E2'), 'it got nothing');
  const said = toLead().at(-1).prompt;
  assert.match(said, /No he dado la tarea a Ejecutor 2: está EN PAUSA \(lo ha parado el usuario para ahorrar cuota\)\. Usa a uno de los disponibles: Ejecutor 1, Investigador\./);
  assert.match(said, /Ejecutor 2 está EN PAUSA/, 'the note about the pause goes with it');
  assert.equal(team.outbox.at(-1).result, 'paused');
  assert.equal(team.notes.length, 0);

  // Who it counts on, every time it hears from the team, and in its instructions.
  const status = teams._status(team, lead);
  assert.match(status, /Ejecutor 2 EN PAUSA: lo ha parado el usuario para ahorrar cuota; no le des órdenes/);
  assert.match(status, /Disponibles: 2 de 3 \(Ejecutor 1, Investigador\); en pausa: Ejecutor 2\./);
  assert.match(teams._status(team, e1), /Ejecutor 2 EN PAUSA/, 'the others see it too');
  const brief = preamble(teams.host, team, lead);
  assert.match(brief, /- Ejecutor 2 \(agente\) · EN PAUSA: el usuario lo ha parado para ahorrar cuota; no le des órdenes/);
  assert.match(brief, /Un agente EN PAUSA lo ha parado el usuario para ahorrar cuota/);

  // The one still available gets its task as always.
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'compila el APK' });
  assert.equal(started.at(-1).to, 'E1');
  assert.equal(teams.ledger.tasks('T1').length, 1);
});

test('paused mid-turn: it finishes that turn, and what waited for it is not given (the orchestrator hears)', async () => {
  const { teams, team, lead, e1, rt, started, threads, notices } = stand();
  const E1 = threads.get('E1');
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'primera tarea' });
  assert.equal(rt(E1).isRunning, true);
  // While it works, a researcher's report for it is queued, and an order waits for the end of its turn.
  E1.queued.push({ id: 'q1', text: 'informe del investigador para ti', team: true }, { id: 'q2', text: 'lo que escribió el usuario' });
  team.outbox.push({ id: 99, type: 'investigar', to: 'Ejecutor 1', what: 'x', at: 1, result: 'queued', queueId: 'q1', shown: true });
  e1.parked = { text: 'segunda tarea', from: { name: 'Orquestador' }, at: 1, outId: 98 };
  team.outbox.push({ id: 98, type: 'tarea', to: 'Ejecutor 1', what: 'segunda', at: 1, result: 'parked', shown: true });
  const before = started.length;

  teams.setPaused(team, e1, true);
  assert.equal(rt(E1).isRunning, true, 'its turn is not cut');
  assert.equal(started.length, before);
  assert.deepEqual(E1.queued.map((q) => q.id), ['q2'], 'what you wrote to it stays; the team\'s is taken out');
  assert.equal(e1.parked, null);
  assert.deepEqual(team.outbox.filter((e) => e.id >= 98).map((e) => [e.id, e.result, e.shown]), [[99, 'paused', false], [98, 'paused', false]]);
  const note = team.notes.join('\n');
  assert.match(note, /Acaba el turno que tiene en marcha y te llega su informe; después, nada más\./);
  assert.match(note, /Su tarea T1 sigue a su nombre en el tablero: si no puede esperar a que vuelva, páusala o dásela a otro\./);
  assert.match(note, /No le llegó lo que tenía esperando: «informe del investigador para ti» \| «segunda tarea»\./);
  assert.ok(notices.some((n) => n.to === 'E1' && /acaba el turno que tiene en marcha/.test(n.text)));
  assert.match(teams._outboxNews(team).join('\n'), /segunda.*no entregada: está en pausa/);
  assert.match(teams._status(team, lead), /Ejecutor 1 EN PAUSA al acabar su turno \(no le des órdenes\); ahora trabajando/);

  // Nothing from the team reaches it, whoever sends it; an answer to a question of its open turn still does.
  assert.equal(teams._deliver(team, e1, 'hola', { name: 'Relevo', role: 'relevo', label: 'aviso' }), 'paused');
});

test('paused, it starts no turn of its own: no handoff note when idle, no relaunch after a restart; renewing it yourself still works', () => {
  const { teams, team, e2, rt, started, threads } = stand();
  const E2 = threads.get('E2');
  rt(E2).context.used = 450_000;
  teams.setPaused(team, e2, true);
  E2.renewIdle = true;
  assert.equal(teams.renewIdle(E2), false);
  assert.equal(teams.renewIfFull(E2), false);
  assert.equal(started.length, 0);
  // After a restart, what it had in the background isn't relaunched: the orchestrator hears instead.
  e2.waitingFor = ['compilación del APK'];
  teams.afterRestart();
  assert.equal(started.length, 0);
  assert.match(team.notes.at(-1), /paró lo que Ejecutor 2 tenía en segundo plano \(compilación del APK\)\. Está en pausa/);
  // You ask for it: it is yours to spend.
  E2.renewWanted = true;
  assert.equal(teams.renewNow(E2), true);
  assert.equal(started.at(-1).label, 'traspaso');
});

test('paused while out of quota: it no longer moves to another model or carries on by itself', () => {
  const { teams, team, e1, rt, cleared, threads } = stand();
  const E1 = threads.get('E1');
  rt(E1).pendingRelay = { accountId: 'X', at: 1 };
  teams.setPaused(team, e1, true);
  assert.deepEqual(cleared, ['E1']);
  // And a limit hit later (in the turn it was finishing) follows no plan.
  const said = [];
  const host = {
    _rt: () => rt(E1), settings: { limitPlan: { mode: 'mostQuota' } }, _account: () => null, _clearLimitTimers() {},
    teams: { memberOf: () => e1 }, _append: (t, it) => said.push(it.text), _changed() {},
    _planTarget: () => { throw new Error('no plan for a paused agent'); }, _waitForQuota: () => { throw new Error('no wait'); },
  };
  Host.prototype._onLimit.call(host, E1);
  assert.match(said[0], /En pausa: no pasa a otro modelo ni sigue solo cuando vuelva su cuota/);
});

test('resumed: available again; the orchestrator hears at once only if it had no one else to work', async () => {
  const { teams, team, lead, e1, e2, researcher, started, toLead } = stand();
  teams.setPaused(team, e2, true);
  teams.setPaused(team, e2, false);
  assert.equal(isPaused(e2), false);
  assert.equal(toLead().length, 0, 'others were working: no turn for this');
  assert.match(team.notes.at(-1), /Ejecutor 2 vuelve a estar disponible: el usuario lo ha reanudado\./);
  assert.equal(teams.setPaused(team, e2, false), false, 'already available: nothing changes');

  // Everyone paused: the orchestrator is told nobody is left, and waking one tells it at once.
  for (const m of [e1, e2, researcher]) teams.setPaused(team, m, true);
  assert.match(team.notes.at(-1), /No queda nadie disponible para trabajar/);
  teams._order(team, lead, { type: 'investigar', body: 'busca un port de referencia' });
  assert.match(toLead().at(-1).prompt, /No he dado la investigación a Investigador: está EN PAUSA.*No queda nadie disponible/);
  const turns = toLead().length;
  started.length && (teams.host._rt(teams.host.threads.get('L')).isRunning = false);
  await teams.update('T1', { members: [{ threadId: 'E1', paused: false }] });
  assert.equal(toLead().length, turns + 1);
  assert.match(toLead().at(-1).prompt, /Ejecutor 1 vuelve a estar disponible.*Era el único agente disponible: mira qué hay pendiente y repártelo\./s);
});

test('the orchestrator cannot be paused: nothing in the change is applied', async () => {
  const { teams, team, lead, e1 } = stand();
  await assert.rejects(teams.update('T1', { members: [{ threadId: 'E1', paused: true }, { threadId: 'L', paused: true }] }), /El orquestador no se puede poner en pausa: pausa el equipo entero/);
  assert.equal(isPaused(e1), false);
  assert.equal(isPaused(lead), false);
  assert.equal(team.notes, undefined);
});
