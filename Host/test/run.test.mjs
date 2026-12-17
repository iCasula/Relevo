// Commands Relevo runs itself, with no agent: the orchestrator's <relevo:ejecutar> (one command per line, in turn,
// the first failure stops the rest, what came of each goes back to it) and the check a task runs when its executor
// reports it done (<relevo:comprobar>), whose result goes with the report. What the guard would hold runs nothing.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { commandLines, runMinutes, refusal, shellFor, runLines, runText, checkText, tailOf, sourceText, sourceRefusal, RUN_MAX_LINES } from '../lib/run.mjs';
import { sourceAsync } from '../lib/gitops.mjs';
import { Teams, parseOrders, projectFolder } from '../lib/team.mjs';

const unix = process.platform !== 'win32';

test('an order\'s commands: one per line, without prompts, comments or blank lines', () => {
  assert.deepEqual(commandLines('$ python tools/ftp.py put out/a.nro /switch/\n\n# then the listing\n> python tools/ftp.py ls /switch\nPS V:\\p> git status --short'),
    ['python tools/ftp.py put out/a.nro /switch/', 'python tools/ftp.py ls /switch', 'git status --short']);
  assert.deepEqual(commandLines('```sh\nmake check\n```'), ['make check'], 'a code fence around them is no command');
  assert.equal(runMinutes(undefined), 20);
  assert.equal(runMinutes('45'), 45);
  assert.equal(runMinutes('500'), 120, 'two hours at most');
  assert.equal(runMinutes('', 10), 10);
  assert.deepEqual(parseOrders('<relevo:ejecutar en="Ejecutor 1" tiempo="30">make</relevo:ejecutar>')[0], { type: 'ejecutar', to: null, body: 'make', attrs: { en: 'Ejecutor 1', tiempo: '30' } });
  assert.deepEqual(parseOrders('<relevo:comprobar quitar/>')[0], { type: 'comprobar', to: null, body: '', attrs: { quitar: true } });
});

test('an order to run commands may carry them in a code block', () => {
  const [o] = parseOrders('<relevo:ejecutar>\n```powershell\n# primero\npython tools/x.py\ngit status\n```\n</relevo:ejecutar>');
  assert.deepEqual(commandLines(o.body), ['python tools/x.py', 'git status']);
});

test('what the guard would hold for someone to decide is not run', () => {
  const roots = ['/work/p'];
  assert.equal(refusal(['python tools/check.py out/t12', 'git log -1'], { roots, cwd: '/work/p', platform: 'linux' }), null);
  const no = refusal(['ls', 'rm -rf /work/p'], { roots, cwd: '/work/p', platform: 'linux' });
  assert.equal(no.line, 'rm -rf /work/p');
  assert.ok(no.reason);
});

test('PowerShell on Windows gets the line encoded, with its own exit code; sh elsewhere', () => {
  const ps = shellFor('python tools/x.py "a b"', 'win32');
  assert.equal(ps.bin, 'powershell.exe');
  const script = Buffer.from(ps.args.at(-1), 'base64').toString('utf16le');
  assert.match(script, /& \{\npython tools\/x\.py "a b"\n\}/);
  assert.match(script, /exit \$global:LASTEXITCODE/);
  assert.match(script, /UTF8Encoding/);
  assert.deepEqual(shellFor('make', 'darwin'), { bin: '/bin/sh', args: ['-c', 'make'] });
});

test('lines run in turn and the first that fails stops the rest; the log has all they printed', { skip: !unix }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-run-'));
  const log = path.join(dir, 'logs', '1.log');
  const res = await runLines(['echo uno', 'printf "a\\nb\\n"; echo mal >&2; exit 3', 'echo nunca'], { cwd: dir, logFile: log });
  assert.equal(res.steps.length, 2);
  assert.equal(res.failed, 1);
  assert.deepEqual(res.steps.map((s) => s.code), [0, 3]);
  assert.match(res.steps[1].output, /a\nb\n/);
  assert.match(res.steps[1].output, /mal/, 'stderr too');
  const text = fs.readFileSync(log, 'utf8');
  assert.match(text, /\$ echo uno\nuno\n\[código 0/);
  assert.match(text, /\[código 3/);
  assert.doesNotMatch(text, /nunca/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a run past its time is stopped', { skip: !unix }, async () => {
  const t0 = Date.now();
  const res = await runLines(['sleep 5', 'echo after'], { cwd: os.tmpdir(), minutes: 0.005 });
  assert.ok(Date.now() - t0 < 4000, 'not the whole sleep');
  assert.equal(res.timedOut, true);
  assert.equal(res.steps[0].code, null);
  assert.equal(res.failed, 0);
});

test('what the orchestrator reads: how each command ended, the last lines, what did not run and the log', () => {
  const job = { id: 7, lines: ['python ftp.py put a.nro', 'python ftp.py ls /switch', 'python ftp.py get log'], cwd: '/work/p', minutes: 20 };
  const res = { ms: 47_000, failed: 1, timedOut: false, aborted: false, steps: [
    { line: job.lines[0], code: 0, ms: 45_000, output: Array.from({ length: 10 }, (_, i) => `bloque ${i}`).join('\n') },
    { line: job.lines[1], code: 1, ms: 2_000, output: 'Connection refused\r\n' },
  ] };
  const text = runText(job, res, '/work/p/.relevo/ejecuciones/7.log');
  assert.match(text, /^Ejecución n\.º 7 \(en \/work\/p\): falla el 2\.º de 3, en 47 s\./);
  assert.match(text, /1\. bien \(45 s\): python ftp\.py put a\.nro\n```\n…\nbloque 7\nbloque 8\nbloque 9\n```/, 'three lines of one that went well');
  assert.match(text, /2\. FALLA con código 1 \(2,0 s\): python ftp\.py ls \/switch\n```\nConnection refused\n```/);
  assert.match(text, /No se ejecutaron: python ftp\.py get log/);
  assert.match(text, /Log entero: \/work\/p\/\.relevo\/ejecuciones\/7\.log$/);
  const ok = runText({ ...job, lines: [job.lines[0]] }, { ms: 800, failed: null, steps: [{ line: job.lines[0], code: 0, ms: 800, output: '' }] }, null);
  assert.equal(ok, 'Ejecución n.º 7 (en /work/p): el comando ha ido bien, en 0,8 s.\n1. bien (0,8 s): python ftp.py put a.nro\n(sin salida)');
  assert.equal(tailOf('\x1b[32m50%\r100%\x1b[0m\nlisto'), '100%\nlisto', 'colours and a progress line as it was left');
});

test("a task's check, as its report carries it", () => {
  const pass = checkText(12, { ms: 3_000, failed: null, steps: [{ line: 'python gate.py out/t12', code: 0, ms: 3_000, output: 'PASS 4/4\n' }] }, null, null);
  assert.equal(pass, '(Comprobación de Relevo al terminar T12: bien, en 3,0 s: python gate.py out/t12\n```\nPASS 4/4\n```)');
  const fail = checkText(12, { ms: 3_000, failed: 0, steps: [{ line: 'python gate.py out/t12', code: 2, ms: 3_000, output: 'FAIL: falta el NRO\n' }] }, '/p/.relevo/ejecuciones/T12-comprobacion.log', '/p/.relevo/worktrees/t12');
  assert.match(fail, /^\(Comprobación de Relevo al terminar T12, en \/p\/\.relevo\/worktrees\/t12: FALLA con código 2 en «python gate\.py out\/t12», en 3,0 s\. No des la tarea por buena sin mirarlo\.\n```\nFAIL: falta el NRO\n```\nLog entero: .*T12-comprobacion\.log\)$/);
});

// MARK: - In a team

function stand() {
  const L = { id: 'L', title: 'Orquestador', queued: [], items: [], projectPath: '/work/p' };
  const E = { id: 'E', title: 'Ejecutor 1', queued: [], items: [], projectPath: '/work/p/.relevo/worktrees/t1', worktree: { path: '/work/p/.relevo/worktrees/t1', repo: '/work/p', branch: 't1-x' }, team: { id: 'T1', role: 'executor', name: 'Ejecutor 1' } };
  const F = { id: 'F', title: 'Ejecutor 4', queued: [], items: [], projectPath: '/work/p', team: { id: 'T1', role: 'executor', name: 'Ejecutor 4' } };
  const delivered = [], notices = [], ran = [];
  const teams = Object.create(Teams.prototype);
  teams.host = {
    threads: new Map([['L', L], ['E', E], ['F', F]]), projects: () => [],
    _rt: () => ({ isRunning: false, approvals: new Map(), backgroundTasks: [] }),
    _append: (th, it) => notices.push(it.text), _changed() {}, _uuid: () => 'u', log() {}, _saveState() {}, _broadcastSnapshot() {}, _renewLimit: () => 400_000,
  };
  const team = {
    id: 'T1', projectId: 'P', goal: 'Objetivo', status: 'active', auto: 0, held: [], findings: [],
    milestones: [{ id: 1, text: 'Primera escena', done: false }],
    members: [{ threadId: 'L', role: 'orchestrator', name: 'Orquestador' }, { threadId: 'E', role: 'executor', name: 'Ejecutor 1' }, { threadId: 'F', role: 'executor', name: 'Ejecutor 4' }],
  };
  Object.defineProperty(teams, 'list', { value: [team] });
  teams._deliver = (tm, m, text, from) => { delivered.push({ to: m.name, text, from }); return 'sent'; };
  // Each run waits until the test lets it end: { lines, opts, end(res) }.
  teams._runner = (lines, opts) => new Promise((end) => ran.push({ lines, opts, end }));
  // No repository here unless a test gives one: { cwd → what gitops.sourceAsync would say }.
  teams._source = async () => null;
  const passed = (lines) => ({ ms: 1000, failed: null, timedOut: false, aborted: false, steps: lines.map((line) => ({ line, code: 0, ms: 500, output: 'ok\n' })) });
  return { teams, team, delivered, notices, ran, passed, L, E, F, lead: team.members[0], exec: team.members[1], uploader: team.members[2] };
}
const tick = () => new Promise((r) => setImmediate(r));

test('ejecutar: Relevo runs the commands with no agent and tells the orchestrator what came of them', async () => {
  const { teams, team, delivered, notices, ran, passed, lead } = stand();
  teams._order(team, lead, { type: 'ejecutar', to: null, body: 'python tools/ftp.py put-batch out/t9/manifest.json\npython tools/ftp.py ls /switch' });
  await tick();
  assert.equal(ran.length, 1);
  assert.deepEqual(ran[0].lines, ['python tools/ftp.py put-batch out/t9/manifest.json', 'python tools/ftp.py ls /switch']);
  assert.equal(ran[0].opts.cwd, '/work/p', 'in the project folder');
  assert.equal(ran[0].opts.minutes, 20);
  assert.equal(ran[0].opts.env.GIT_TERMINAL_PROMPT, '0');
  assert.match(notices.at(-1), /Relevo ejecuta los 2 comandos de la orden n\.º 1/);
  assert.equal(delivered.length, 0, 'nothing to tell until it ends');
  assert.equal(teams._running(team), true);
  ran[0].end(passed(ran[0].lines));
  await tick(); await tick();
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].to, 'Orquestador');
  assert.equal(delivered[0].from.label, 'ejecución');
  assert.match(delivered[0].text, /^Ejecución n\.º 1 \(en \/work\/p\): los 2 comandos han ido bien/);
  assert.equal(teams._running(team), false);
  assert.deepEqual(team.runsOpen, []);
});

test("ejecutar: in an executor's worktree, one order after another, and never what the guard would hold", async () => {
  const { teams, team, delivered, notices, ran, passed, lead } = stand();
  teams._order(team, lead, { type: 'ejecutar', to: null, body: 'make check', attrs: { en: 'Ejecutor 1', tiempo: '45' } });
  teams._order(team, lead, { type: 'ejecutar', to: null, body: 'make upload' });
  await tick();
  assert.equal(ran.length, 1, 'the second waits for the first');
  assert.equal(ran[0].opts.cwd, '/work/p/.relevo/worktrees/t1');
  assert.equal(ran[0].opts.minutes, 45);
  assert.match(notices.at(-1), /La ejecución n\.º 2 espera a que acabe la anterior/);
  ran[0].end(passed(['make check']));
  await tick(); await tick();
  assert.equal(ran.length, 2);
  assert.equal(ran[1].opts.cwd, '/work/p');
  ran[1].end(passed(['make upload']));
  await tick(); await tick();
  assert.deepEqual(delivered.map((d) => d.text.split(':')[0]), ['Ejecución n.º 1 (en /work/p/.relevo/worktrees/t1)', 'Ejecución n.º 2 (en /work/p)']);
  // Held by the guard: nothing runs, and the orchestrator hears who can do it.
  delivered.length = 0;
  teams._order(team, lead, { type: 'ejecutar', to: null, body: 'ls\nrm -rf /work/p/out' });
  await tick();
  assert.equal(ran.length, 2);
  assert.match(delivered[0].text, /^No he ejecutado nada: «rm -rf \/work\/p\/out» tendría que decidirlo/);
  // Too many, someone unknown, a member without a worktree.
  teams._order(team, lead, { type: 'ejecutar', to: null, body: Array.from({ length: RUN_MAX_LINES + 1 }, (_, i) => `echo ${i}`).join('\n') });
  assert.match(delivered.at(-1).text, /son 13 comandos y caben 12/);
  teams._order(team, lead, { type: 'ejecutar', to: null, body: 'ls', attrs: { en: 'Ejecutor 9' } });
  assert.match(delivered.at(-1).text, /«Ejecutor 9» no es nadie del equipo/);
  teams._order(team, lead, { type: 'ejecutar', to: null, body: 'ls', attrs: { en: 'Ejecutor 4' } });
  assert.match(delivered.at(-1).text, /Ejecutor 4 no trabaja en un worktree propio/);
  await tick();
  assert.equal(ran.length, 2);
});

test('an orchestrator you set to read-only runs no command, neither now nor as a check', async () => {
  const { teams, team, delivered, ran, L, E, lead } = stand();
  teams._order(team, lead, { type: 'comprobar', to: null, body: 'make check' });
  L.mode = 'plan';
  teams._order(team, lead, { type: 'ejecutar', to: null, body: 'python tools/ftp.py ls /switch' });
  await tick();
  assert.equal(ran.length, 0);
  assert.match(delivered.at(-1).text, /tu hilo está en modo solo lectura/);
  teams._order(team, lead, { type: 'comprobar', to: null, body: 'make other' });
  assert.match(delivered.at(-1).text, /^No la he guardado: tu hilo está en modo solo lectura/);
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'construye' });
  delivered.length = 0;
  teams.onTurnFinished(E, { text: 'ESTADO: hecho (T1)\nHecho.', messages: ['ESTADO: hecho (T1)\nHecho.'] });
  assert.equal(delivered.filter((d) => d.to === 'Orquestador').length, 1, 'its report goes at once, unchecked');
  assert.equal(ran.length, 0);
});

test('comprobar: a task reported done is checked where its executor worked, and the report goes with the result', async () => {
  const { teams, team, delivered, notices, ran, E, lead, exec } = stand();
  teams._order(team, lead, { type: 'comprobar', to: null, body: 'python tools/gate.py out/t{tarea}' });
  assert.deepEqual(team.check.lines, ['python tools/gate.py out/t{tarea}']);
  assert.equal(team.check.minutes, 10);
  assert.match(notices.at(-1), /Cada tarea se comprueba al terminarla: python tools\/gate\.py out\/t\{tarea\}/);
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'construye la B' });
  assert.equal(exec.taskId, 1);
  delivered.length = 0;
  const report = 'ESTADO: hecho (T1)\nB construida.';
  teams.onTurnFinished(E, { text: report, messages: [report] });
  await tick();
  assert.equal(delivered.filter((d) => d.to === 'Orquestador').length, 0, 'the report waits for the check');
  assert.match(notices.at(-1), /Relevo comprueba T1 antes de pasar el informe/);
  assert.equal(ran.length, 1);
  assert.deepEqual(ran[0].lines, ['python tools/gate.py out/t1'], '{tarea} is the task');
  assert.equal(ran[0].opts.cwd, '/work/p/.relevo/worktrees/t1', 'in its worktree');
  assert.equal(teams._running(team), true);
  ran[0].end({ ms: 2000, failed: 0, timedOut: false, aborted: false, steps: [{ line: 'python tools/gate.py out/t1', code: 1, ms: 2000, output: 'FAIL: falta el NRO\n' }] });
  await tick(); await tick();
  const toLead = delivered.filter((d) => d.to === 'Orquestador');
  assert.equal(toLead.length, 1);
  assert.match(toLead[0].text, /^ESTADO: hecho \(T1\)\nB construida\./);
  assert.match(toLead[0].text, /\(Comprobación de Relevo al terminar T1, en \/work\/p\/\.relevo\/worktrees\/t1: FALLA con código 1 en «python tools\/gate\.py out\/t1».*No des la tarea por buena sin mirarlo\.\n```\nFAIL: falta el NRO\n```\)$/s);
  assert.equal(teams.ledger.task('T1', 1).state, 'hecha', 'still for the orchestrator to close');
});

test("comprobar: a task's own check, none for it, only some members', and taken away", async () => {
  const { teams, team, delivered, ran, E, F, lead } = stand();
  teams._order(team, lead, { type: 'comprobar', to: 'Ejecutor 1', body: 'make check', attrs: { para: 'Ejecutor 1' } });
  assert.deepEqual(team.check.for, ['Ejecutor 1']);
  // Ejecutor 4's tasks aren't checked: its report goes at once.
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 4', body: 'sube la B' });
  delivered.length = 0;
  teams.onTurnFinished(F, { text: 'ESTADO: hecho (T1)\nSubida.', messages: ['ESTADO: hecho (T1)\nSubida.'] });
  assert.equal(delivered.filter((d) => d.to === 'Orquestador').length, 1);
  assert.equal(ran.length, 0);
  // A task with comprobar="no": none either.
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'lee el log', attrs: { comprobar: 'no' } });
  delivered.length = 0;
  teams.onTurnFinished(E, { text: 'ESTADO: hecho (T2)\nLeído.', messages: ['ESTADO: hecho (T2)\nLeído.'] });
  assert.equal(delivered.filter((d) => d.to === 'Orquestador').length, 1);
  assert.equal(ran.length, 0);
  // Its own instead of the team's.
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'construye la C', attrs: { comprobar: 'python tools/gate.py out/t{tarea} --strict' } });
  teams.onTurnFinished(E, { text: 'ESTADO: hecho (T3)\nC.', messages: ['ESTADO: hecho (T3)\nC.'] });
  await tick();
  assert.deepEqual(ran[0].lines, ['python tools/gate.py out/t3 --strict']);
  // A check the guard would hold isn't kept; taken away, there's none.
  teams._order(team, lead, { type: 'comprobar', to: null, body: 'rm -rf /work/p/out' });
  assert.match(delivered.at(-1).text, /^No la he guardado: «rm -rf \/work\/p\/out»/);
  assert.deepEqual(team.check.lines, ['make check'], 'the one before stays');
  teams._order(team, lead, { type: 'comprobar', to: null, body: '', attrs: { quitar: true } });
  assert.equal(team.check, null);
  assert.equal(teams._checkFor(team, team.members[1], 9), null);
});

test('a run cut by a restart: the orchestrator reads so with its next message', () => {
  const { teams, team } = stand();
  team.runsOpen = [{ id: 4, what: 'python tools/ftp.py put-batch m.json', at: 1 }];
  teams._noteCutRuns();
  assert.deepEqual(team.runsOpen, []);
  assert.match(team.notes.at(-1), /^La ejecución n\.º 4 \(«python tools\/ftp\.py put-batch m\.json»\) se cortó porque Relevo se reinició mientras corría: no te llegó su resultado\./);
});

test('avisa="si falla": a run that went well wakes nobody and is kept; a failure, a refusal or a cut one is told at once', async () => {
  const { teams, team, delivered, notices, ran, passed, L, lead } = stand();
  L.team = { id: 'T1', role: 'orchestrator' };
  L.teamPrimed = true;
  const run = (body, attrs = { avisa: 'si falla' }) => teams._order(team, lead, { type: 'ejecutar', to: null, body, attrs });
  const settle = async () => { for (let i = 0; i < 4; i++) await tick(); };
  run('make upload'); await settle();
  assert.equal(team.runsOpen[0].quiet, true);
  ran[0].end(passed(['make upload'])); await settle();
  assert.equal(delivered.length, 0, 'no turn started');
  assert.deepEqual(team.runsKept.map((k) => k.id), [1]);
  assert.match(notices.at(-1), /La ejecución n\.º 1 ha ido bien: el orquestador la lee con su próximo mensaje/);
  assert.equal(teams._running(team), false);
  // It goes with the next turn, whoever starts it, and stays kept until the orchestrator answers.
  assert.deepEqual(teams.runsFor(L), [1]);
  assert.match(teams.promptPrefix(L, false), /^\(Relevo: esta ejecución que pediste con avisa="si falla" ha ido bien; no hace falta que contestes a esto\.\nEjecución n\.º 1 \(en \/work\/p\): el comando ha ido bien/);
  assert.equal(team.runsKept.length, 1, 'a turn that never got to read it loses nothing');
  // Another one ends meanwhile: reading the first leaves it there.
  run('make other'); await settle();
  ran[1].end(passed(['make other'])); await settle();
  teams.runsRead(L, [1]);
  assert.deepEqual(team.runsKept.map((k) => k.id), [2]);
  // Not into its handoff note's turn, nor to anyone else.
  lead.noteRequested = true;
  assert.equal(teams.runsFor(L), null);
  assert.doesNotMatch(teams.promptPrefix(L, false), /Ejecución/);
  lead.noteRequested = false;
  assert.equal(teams.runsFor(teams.host.threads.get('E')), null);
  // A failure, time running out, a stop and a refusal: at once.
  const bad = [
    [{ ms: 1, failed: 0, timedOut: false, aborted: false, steps: [{ line: 'x', code: 2, ms: 1, output: 'mal' }] }, /FALLA con código 2/],
    [{ ms: 1, failed: 0, timedOut: true, aborted: false, steps: [{ line: 'x', code: null, ms: 1, output: '', timedOut: true }] }, /se acabó el tiempo/],
    [{ ms: 1, failed: null, timedOut: false, aborted: true, steps: [] }, /se detuvo/],
  ];
  for (const [res, text] of bad) {
    run('make x'); await settle();
    ran.at(-1).end(res); await settle();
    assert.match(delivered.at(-1).text, text);
  }
  assert.equal(delivered.length, 3);
  run('rm -rf /work/p/out'); await settle();
  assert.match(delivered.at(-1).text, /^No he ejecutado nada/);
  assert.deepEqual(team.runsKept.map((k) => k.id), [2], 'none of them is kept');
  // Without it, or with avisa="siempre": as always.
  for (const attrs of [undefined, { avisa: 'siempre' }]) {
    const before = delivered.length;
    teams._order(team, lead, { type: 'ejecutar', to: null, body: 'make y', attrs }); await settle();
    ran.at(-1).end(passed(['make y'])); await settle();
    assert.equal(delivered.length, before + 1);
  }
});

test('many runs kept: the latest go whole, the rest in a line with their log', () => {
  const { teams, team, L, lead } = stand();
  L.team = { id: 'T1', role: 'orchestrator' };
  for (let id = 1; id <= 9; id++) teams._keepRun(team, lead, { id, lines: [`make paso-${id}`] }, `Ejecución n.º ${id} entera ${'x'.repeat(1400)}`, `/logs/${id}.log`);
  const text = teams._keptRunsText(team, lead);
  assert.ok(text.length < 8000, `${text.length} characters`);
  for (let id = 1; id <= 9; id++) assert.match(text, new RegExp(`Ejecución n\\.º ${id}`), 'none is missing');
  assert.match(text, /Ejecución n\.º 9 entera/);
  assert.match(text, /Ejecución n\.º 1: bien \(«make paso-1»\)\. Log entero: \/logs\/1\.log/);
});

test('a run it was to hear of only if it failed, cut by a restart: told at once, since silence would read as success', () => {
  const { teams, team, delivered } = stand();
  team.runsOpen = [{ id: 4, what: 'make upload', at: 1, started: true, quiet: true }, { id: 5, what: 'make ls', at: 1, started: false, quiet: true }, { id: 6, what: 'make z', at: 1, started: true }];
  teams._noteCutRuns();
  assert.deepEqual(team.runsOpen, []);
  assert.equal(team.notes.length, 1, 'the ordinary one waits for its next message, as before');
  assert.match(team.notes[0], /n\.º 6/);
  assert.equal(delivered.length, 0);
  teams.afterRestart();
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].text, /n\.º 4 \(«make upload»\) se cortó[\s\S]*n\.º 5 \(«make ls»\) no llegó a empezar/);
  teams.afterRestart();
  assert.equal(delivered.length, 1, 'once');
});

test('the watchdog leaves a team alone while Relevo runs something for it', async () => {
  const quiet = () => {
    const s = stand();
    s.L.items.push({ kind: 'assistant', text: 'Subo la tanda.', date: 100 });
    s.E.items.push({ kind: 'assistant', text: 'ESTADO: hecho (T1)\nListo.', date: 100 });
    s.F.items.push({ kind: 'assistant', text: 'ESTADO: hecho (T2)\nListo.', date: 100 });
    s.teams._attention = () => {};
    return s;
  };
  const running = quiet();
  running.teams._order(running.team, running.lead, { type: 'ejecutar', to: null, body: 'python tools/ftp.py put-batch m.json' });
  await tick();
  running.teams.watchIdle(100 + 3600);
  assert.equal(running.delivered.length, 0);
  // The same team with nothing running is nudged.
  const idle = quiet();
  idle.teams.watchIdle(100 + 3600);
  assert.equal(idle.delivered.length, 1);
});

const HEAD = '4b74d515a0c1e2f3a4b5c6d7e8f9a0b1c2d3e4f5';
const OTHER = '8ac35e8c3f00112233445566778899aabbccddee';

test('the code a folder had: its branch, commit and whether something was left uncommitted', () => {
  assert.equal(sourceText(null), null);
  assert.equal(sourceText({ branch: 'e1/t12-x', head: HEAD, changed: 0 }), 'rama e1/t12-x en 4b74d515a, sin cambios sin commit');
  assert.equal(sourceText({ branch: null, head: HEAD, changed: 3 }), 'sin rama (detached HEAD) en 4b74d515a, con 3 ficheros cambiados sin commit');
  assert.equal(sourceText({ branch: 'main', head: HEAD, changed: null }), 'rama main en 4b74d515a');
  // commit="…": exactly that commit, nothing changed over it.
  assert.equal(sourceRefusal('4b74d515a', { branch: 'e1/t12-x', head: HEAD, changed: 0, wanted: HEAD }, '/w'), null);
  assert.equal(sourceRefusal('integration/me1', { branch: 'e1/t12-x', head: HEAD, changed: 0, wanted: HEAD }, '/w'), null, 'a branch: its tip');
  assert.match(sourceRefusal('8ac35e8c3', { branch: 'e1/t12-x', head: HEAD, changed: 0, wanted: OTHER }, '/w'), /^\/w está en rama e1\/t12-x en 4b74d515a, sin cambios sin commit, no en 8ac35e8c3\./);
  assert.match(sourceRefusal('integration/me1', { branch: 'e1/t12-x', head: HEAD, changed: 0, wanted: OTHER }, '/w'), /no en integration\/me1 \(8ac35e8c3\)\./);
  assert.match(sourceRefusal('4b74d515a', { branch: 'e1/t12-x', head: HEAD, changed: 2, wanted: HEAD }, '/w'), /está en 4b74d515a, pero con 2 ficheros cambiados sin commit: no es exactamente ese commit/);
  assert.match(sourceRefusal('4b74d515a', { branch: 'e1/t12-x', head: HEAD, changed: null, wanted: HEAD }, '/w'), /git status no respondió/);
  assert.match(sourceRefusal('nada', { branch: 'main', head: HEAD, changed: 0, wanted: null }, '/w'), /git no conoce «nada»: si viene del remoto, falta un fetch/);
  assert.match(sourceRefusal('4b74d515a', null, '/w'), /^\/w no es un repositorio git/);
});

const hasGit = spawnSync('git', ['--version']).status === 0;
test('where a real folder stands: tracked changes count, a build\'s new files do not', { skip: !hasGit }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-src-'));
  try {
    const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
    git('init', '-q', '-b', 'trabajo');
    fs.writeFileSync(path.join(dir, 'a.c'), 'int a;\n');
    git('add', 'a.c'); git('commit', '-q', '-m', 'a');
    const head = git('rev-parse', 'HEAD').stdout.trim();
    assert.deepEqual(await sourceAsync(dir), { branch: 'trabajo', head, changed: 0 });
    fs.writeFileSync(path.join(dir, 'out.nro'), 'x');
    assert.equal((await sourceAsync(dir)).changed, 0, 'an untracked output is not a change to the sources');
    fs.writeFileSync(path.join(dir, 'a.c'), 'int b;\n');
    const now = await sourceAsync(dir, head.slice(0, 9));
    assert.equal(now.changed, 1);
    assert.equal(now.wanted, head);
    assert.equal((await sourceAsync(dir, 'trabajo')).wanted, head, 'a branch gives its tip');
    assert.equal((await sourceAsync(dir, 'no-existe')).wanted, null);
    assert.equal((await sourceAsync(dir, '--output=x')).wanted, null, 'never an option to git');
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-nogit-'));
    try { assert.equal(await sourceAsync(bare), null, 'outside a repository'); } finally { fs.rmSync(bare, { recursive: true, force: true }); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('ejecutar with commit=: runs only over exactly that code, and every result says what code it ran over', async () => {
  const { teams, team, delivered, ran, passed, lead } = stand();
  const at = { '/work/p/.relevo/worktrees/t1': { branch: 't1-x', head: HEAD, changed: 0 } };
  teams._source = async (cwd, want) => {
    const s = at[cwd];
    return s && want ? { ...s, wanted: { '4b74d515a': HEAD, 'integration/me1': OTHER }[want] ?? null } : s ?? null;
  };
  teams._order(team, lead, { type: 'ejecutar', to: null, body: 'python build/build_nro.py --variant B', attrs: { en: 'Ejecutor 1', commit: 'integration/me1' } });
  await tick(); await tick();
  assert.equal(ran.length, 0, 'not at that commit: nothing runs');
  assert.match(delivered.at(-1).text, /^Ejecución n\.º 1: no he ejecutado nada\. \/work\/p\/\.relevo\/worktrees\/t1 está en rama t1-x en 4b74d515a, sin cambios sin commit, no en integration\/me1 \(8ac35e8c3\)\./);
  assert.equal(teams._running(team), false);
  assert.deepEqual(team.runsOpen, []);
  teams._order(team, lead, { type: 'ejecutar', to: null, body: 'python build/build_nro.py --variant B', attrs: { en: 'Ejecutor 1', commit: '4b74d515a' } });
  await tick();
  assert.equal(ran.length, 1);
  ran[0].end(passed(ran[0].lines));
  await tick(); await tick();
  assert.match(delivered.at(-1).text, /^Ejecución n\.º 2 \(en \/work\/p\/\.relevo\/worktrees\/t1, rama t1-x en 4b74d515a, sin cambios sin commit\): el comando ha ido bien/);
  // Uncommitted work over the right commit isn't that commit.
  at['/work/p/.relevo/worktrees/t1'].changed = 4;
  teams._order(team, lead, { type: 'ejecutar', to: null, body: 'python build/build_nro.py --variant B', attrs: { en: 'Ejecutor 1', commit: '4b74d515a' } });
  await tick(); await tick();
  assert.equal(ran.length, 1);
  assert.match(delivered.at(-1).text, /pero con 4 ficheros cambiados sin commit/);
  teams._order(team, lead, { type: 'ejecutar', to: null, body: 'ls', attrs: { commit: '--all' } });
  assert.match(delivered.at(-1).text, /^No he ejecutado nada: en commit="…" va un commit/);
  teams._order(team, lead, { type: 'ejecutar', to: null, body: 'ls', attrs: { commit: true } });
  assert.match(delivered.at(-1).text, /^No he ejecutado nada: en commit="…" va un commit/);
  assert.equal(ran.length, 1);
});

test("a task's check says on what code it ran: a task done with its work uncommitted shows", async () => {
  const { teams, team, delivered, ran, passed, E, lead } = stand();
  teams._source = async (cwd) => (cwd === '/work/p/.relevo/worktrees/t1' ? { branch: 't1-x', head: HEAD, changed: 2 } : null);
  teams._order(team, lead, { type: 'comprobar', to: null, body: 'python tools/gate.py out/t{tarea}' });
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'construye la B' });
  delivered.length = 0;
  teams.onTurnFinished(E, { text: 'ESTADO: hecho (T1)\nB construida.', messages: ['ESTADO: hecho (T1)\nB construida.'] });
  await tick();
  ran[0].end(passed(ran[0].lines));
  await tick(); await tick();
  assert.match(delivered.find((d) => d.to === 'Orquestador').text, /\(Comprobación de Relevo al terminar T1, en \/work\/p\/\.relevo\/worktrees\/t1, rama t1-x en 4b74d515a, con 2 ficheros cambiados sin commit: bien, en 1,0 s:/);
});

test('en= a folder of the project: a worktree no member has as its own, never one outside the project', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-proj-'));
  const away = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-away-'));
  try {
    const shared = path.join(root, '.relevo', 'worktrees', 't3794-integration-me1');
    fs.mkdirSync(shared, { recursive: true });
    fs.writeFileSync(path.join(root, 'notes.txt'), 'x');
    fs.symlinkSync(away, path.join(root, 'fuera'));
    assert.deepEqual(projectFolder(root, '.relevo/worktrees/t3794-integration-me1'), { path: shared });
    assert.deepEqual(projectFolder(root, shared), { path: shared }, 'absolute, inside');
    assert.equal(projectFolder(root, '../x').error, 'outside');
    assert.equal(projectFolder(root, away).error, 'outside');
    assert.equal(projectFolder(root, 'fuera').error, 'outside', 'not through a link either');
    assert.equal(projectFolder(root, 'no/existe').error, 'missing');
    assert.equal(projectFolder(root, 'notes.txt').error, 'missing', 'a file is no folder');

    const { teams, team, delivered, ran, passed, L, lead } = stand();
    L.projectPath = root;
    teams._source = async (cwd, want) => (cwd === shared ? { branch: 'integration/me1', head: OTHER, changed: 0, ...(want ? { wanted: want === 'integration/me1' ? OTHER : null } : {}) } : null);
    teams._order(team, lead, { type: 'ejecutar', to: null, body: 'python build/build_nro.py --variants async --jobs 12', attrs: { en: '.relevo/worktrees/t3794-integration-me1', commit: 'integration/me1' } });
    await tick(); await tick();
    assert.equal(ran.length, 1);
    assert.equal(ran[0].opts.cwd, shared);
    ran[0].end(passed(ran[0].lines));
    await tick(); await tick();
    assert.match(delivered.at(-1).text, /^Ejecución n\.º 1 \(en .*t3794-integration-me1, rama integration\/me1 en 8ac35e8c3, sin cambios sin commit\): el comando ha ido bien/);
    teams._order(team, lead, { type: 'ejecutar', to: null, body: 'ls', attrs: { en: '../' } });
    assert.match(delivered.at(-1).text, /^No he ejecutado nada: «\.\.\/» está fuera del proyecto/);
    teams._order(team, lead, { type: 'ejecutar', to: null, body: 'ls', attrs: { en: 'Ejecutor 7' } });
    assert.match(delivered.at(-1).text, /^No he ejecutado nada: «Ejecutor 7» no es nadie del equipo \(Orquestador, Ejecutor 1, Ejecutor 4\) ni una carpeta que exista en el proyecto/);
    teams._order(team, lead, { type: 'ejecutar', to: null, body: 'ls', attrs: { en: true } });
    assert.match(delivered.at(-1).text, /^No he ejecutado nada: en en="…" va un miembro/);
    // A member's name still means its worktree.
    teams._order(team, lead, { type: 'ejecutar', to: null, body: 'ls', attrs: { en: 'Ejecutor 1' } });
    await tick(); await tick();
    assert.equal(ran.length, 2);
    assert.equal(ran[1].opts.cwd, '/work/p/.relevo/worktrees/t1');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(away, { recursive: true, force: true });
  }
});

test('a long order (pesada="sí") goes in a queue of its own: an upload never waits behind a build', async () => {
  const { teams, team, delivered, notices, ran, passed, lead } = stand();
  teams._order(team, lead, { type: 'ejecutar', to: null, body: 'python build/build_nro.py --variants async', attrs: { pesada: 'sí' } });
  teams._order(team, lead, { type: 'ejecutar', to: null, body: 'python tools/sw2_ftp put-batch out/t9/manifest.json' });
  await tick();
  assert.deepEqual(ran.map((x) => x.lines[0]), ['python build/build_nro.py --variants async', 'python tools/sw2_ftp put-batch out/t9/manifest.json'], 'both at once');
  // A second long one waits for the first; a second short one for the short one.
  teams._order(team, lead, { type: 'ejecutar', to: null, body: 'qemu-run.sh', attrs: { larga: true } });
  assert.match(notices.at(-1), /La ejecución larga n\.º 3 espera a que acabe la larga anterior/);
  teams._order(team, lead, { type: 'ejecutar', to: null, body: 'python tools/sw2_ftp ls /switch', attrs: { pesada: 'no' } });
  assert.match(notices.at(-1), /La ejecución n\.º 4 espera a que acabe la anterior/);
  await tick();
  assert.equal(ran.length, 2);
  ran[1].end(passed(ran[1].lines));
  await tick(); await tick();
  assert.equal(ran.length, 3);
  assert.equal(ran[2].lines[0], 'python tools/sw2_ftp ls /switch', 'the short queue moves while the build runs');
  assert.match(delivered.at(-1).text, /^Ejecución n\.º 2 /);
  ran[0].end(passed(ran[0].lines));
  await tick(); await tick();
  assert.equal(ran.length, 4);
  assert.equal(ran[3].lines[0], 'qemu-run.sh');
  assert.equal(teams._running(team), true);
  ran[2].end(passed(ran[2].lines)); ran[3].end(passed(ran[3].lines));
  await tick(); await tick();
  assert.equal(teams._running(team), false);
  assert.deepEqual(team.runsOpen, []);
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('a heavy task (pesada="sí") and a long order never go at once: the long order waits for the task', async () => {
  const { teams, team, delivered, notices, ran, E, lead } = stand();
  teams._heavyPollMs = 5;
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'compila la B', attrs: { pesada: 'sí' } });
  assert.equal(delivered.filter((d) => d.to === 'Ejecutor 1').length, 1, 'nothing heavy going on: it goes at once');
  assert.deepEqual(team.heavyTasks, [1]);
  teams._order(team, lead, { type: 'ejecutar', to: null, body: 'qemu-run.sh B.nro', attrs: { pesada: 'sí' } });
  assert.match(notices.at(-1), /La ejecución larga n\.º 1 espera a que acabe T1 de Ejecutor 1/);
  teams._order(team, lead, { type: 'ejecutar', to: null, body: 'python tools/sw2_ftp ls /switch' });
  await wait(30);
  assert.deepEqual(ran.map((x) => x.lines[0]), ['python tools/sw2_ftp ls /switch'], 'the short one runs; the long one waits for T1');
  teams.onTurnFinished(E, { text: 'ESTADO: hecho (T1)\nB compilada.', messages: ['ESTADO: hecho (T1)\nB compilada.'] });
  await wait(30);
  assert.equal(ran.length, 2);
  assert.equal(ran[1].lines[0], 'qemu-run.sh B.nro');
});

test('a heavy task while a long order runs is kept, the orchestrator is told, and it goes when the order ends', async () => {
  const { teams, team, delivered, notices, ran, passed, lead } = stand();
  teams._heavyPollMs = 5;
  teams._order(team, lead, { type: 'ejecutar', to: null, body: 'python build/build_nro.py --variants async', attrs: { pesada: 'sí' } });
  await tick();
  assert.equal(ran.length, 1);
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'pasa el banco PC a la B', attrs: { pesada: 'sí' } });
  assert.equal(delivered.filter((d) => d.to === 'Ejecutor 1').length, 0, 'kept');
  assert.equal(team.heavyWaiting.length, 1);
  assert.match(team.notes.at(-1), /^Tu tarea pesada para Ejecutor 1 \(«pasa el banco PC a la B»\) espera a que acabe lo pesado que va antes.*no la repitas\.$/);
  assert.match(notices.at(-1), /La tarea pesada para Ejecutor 1 espera a que acabe lo pesado que va antes/);
  // Not an urgent one: that steps in now.
  teams._order(team, lead, { type: 'urgente', to: 'Ejecutor 4', body: 'para el banco', attrs: { pesada: 'sí' } });
  assert.equal(delivered.filter((d) => d.to === 'Ejecutor 4').length, 1);
  ran[0].end(passed(ran[0].lines));
  await wait(30);
  const given = delivered.filter((d) => d.to === 'Ejecutor 1');
  assert.equal(given.length, 0, 'not while the urgent heavy one of Ejecutor 4 goes on');
  teams.onTurnFinished(teams.host.threads.get('F'), { text: 'ESTADO: hecho (T1)\nParado.', messages: ['ESTADO: hecho (T1)\nParado.'] });
  await wait(30);
  assert.equal(delivered.filter((d) => d.to === 'Ejecutor 1').length, 1);
  assert.match(delivered.find((d) => d.to === 'Ejecutor 1').text, /pasa el banco PC a la B/);
  assert.deepEqual(team.heavyWaiting, []);
  assert.equal(teams._running(team), false);
});

test("a heavy task's check is heavy too; a member waiting isn't building; a stuck one isn't waited for forever", async () => {
  const { teams, team, ran, passed, E, lead } = stand();
  teams._heavyPollMs = 5;
  teams._order(team, lead, { type: 'comprobar', to: null, body: 'python tools/gate_nro.py out/t{tarea}/B.nro --trace off' });
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'compila la B', attrs: { pesada: 'sí' } });
  teams.onTurnFinished(E, { text: 'ESTADO: hecho (T1)\nListo.', messages: ['ESTADO: hecho (T1)\nListo.'] });
  await tick();
  assert.equal(ran.length, 1, 'its check runs');
  teams._order(team, lead, { type: 'ejecutar', to: null, body: 'qemu-run.sh', attrs: { pesada: 'sí' } });
  await wait(30);
  assert.equal(ran.length, 1, 'the long order waits for the check');
  ran[0].end(passed(ran[0].lines));
  await wait(30);
  assert.equal(ran.length, 2);

  const w = stand();
  w.teams._heavyPollMs = 5;
  w.teams._order(w.team, w.lead, { type: 'tarea', to: 'Ejecutor 1', body: 'compila', attrs: { pesada: 'sí' } });
  w.teams._setTask(w.exec, 'esperando');
  w.teams._order(w.team, w.lead, { type: 'ejecutar', to: null, body: 'qemu-run.sh', attrs: { pesada: 'sí' } });
  await wait(20);
  assert.equal(w.ran.length, 1, 'its executor waits for an answer: nothing heavy goes on');

  const s = stand();
  s.teams._heavyPollMs = 5;
  s.teams._heavyWaitMs = 20;
  s.teams._order(s.team, s.lead, { type: 'tarea', to: 'Ejecutor 1', body: 'compila', attrs: { pesada: true } });
  s.teams._order(s.team, s.lead, { type: 'ejecutar', to: null, body: 'qemu-run.sh', attrs: { pesada: 'sí' } });
  await wait(80);
  assert.equal(s.ran.length, 0);
  assert.match(s.delivered.at(-1).text, /^Ejecución n\.º 1: no he ejecutado nada\. T1 de Ejecutor 1 es pesada y sigue en curso tras 0,0 s de espera/);
});

test('through a restart: a kept heavy task still goes, and an order that was waiting is told as never started', async () => {
  const { teams, team, delivered } = stand();
  teams._heavyPollMs = 5;
  team.heavyWaiting = [{ id: 'k1', order: { type: 'tarea', to: 'Ejecutor 1', body: 'compila la C', attrs: { pesada: 'sí' } }, at: 1 }];
  team.runsOpen = [{ id: 7, what: 'build C', at: 1, started: true }, { id: 8, what: 'qemu C', at: 1, started: false }];
  teams._noteCutRuns();
  teams._resumeHeavyWaiting();
  assert.match(team.notes.at(-2), /^La ejecución n\.º 7 \(«build C»\) se cortó porque Relevo se reinició mientras corría/);
  assert.match(team.notes.at(-1), /^La ejecución n\.º 8 \(«qemu C»\) no llegó a empezar: Relevo se reinició mientras esperaba su turno/);
  await wait(40);
  assert.equal(delivered.filter((d) => d.to === 'Ejecutor 1').length, 1);
  assert.deepEqual(team.heavyWaiting, []);
  assert.deepEqual(team.heavyTasks, [1]);
});
