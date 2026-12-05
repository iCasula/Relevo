// The team's branches and worktrees: executors may open one per task (t12-…), Relevo ties it to its task, takes
// it away when the task closes with everything integrated, integrates it when the orchestrator says so, and tells
// what's out of hand. The rest of the repository's branches are never touched. A real git repository in a temp
// folder; Teams methods on a small stand-in host.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { Teams, taskOfRef, keptRef } from '../lib/team.mjs';
import * as gitops from '../lib/gitops.mjs';

Object.assign(process.env, { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.invalid' });

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function repo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-git-')));
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'inicio');
  return dir;
}

/** A task worktree as an executor would make it, with `commits` commits in it. */
function taskWorktree(dir, name, commits = 1) {
  const wt = path.join(dir, '.relevo', 'worktrees', name);
  git(dir, 'worktree', 'add', '-q', wt, '-b', name);
  for (let i = 0; i < commits; i++) {
    fs.writeFileSync(path.join(wt, `${name.replace(/\//g, "_")}-${i}.txt`), `${i}\n`);
    git(wt, 'add', '.');
    git(wt, 'commit', '-q', '-m', `${name} ${i}`);
  }
  return wt;
}

function stand(projectPath) {
  const L = { id: 'L', title: 'Orquestador', queued: [], items: [] };
  const E = { id: 'E', title: 'Ejecutor 1', queued: [], items: [] };
  const delivered = [], notices = [];
  const teams = Object.create(Teams.prototype);
  teams.host = {
    threads: new Map([['L', L], ['E', E]]), projects: () => [{ id: 'P', path: projectPath }],
    _rt: () => ({ isRunning: false, approvals: new Map(), backgroundTasks: [] }),
    _append: (th, it) => notices.push(it.text), _changed() {}, _uuid: () => 'u', log() {}, _saveState() {}, _broadcastSnapshot() {},
  };
  const team = {
    id: 'T1', projectId: 'P', goal: 'Objetivo', status: 'active', auto: 0, held: [], findings: [], milestones: [],
    members: [{ threadId: 'L', role: 'orchestrator', name: 'Orquestador' }, { threadId: 'E', role: 'executor', name: 'Ejecutor 1' }],
  };
  Object.defineProperty(teams, 'list', { value: [team] });
  teams._deliver = (tm, m, text, from) => { delivered.push({ to: m.name, text, from }); return 'sent'; };
  const task = (text) => teams.ledger.addTask(team.id, { owner: 'Ejecutor 1', text, state: 'en curso', by: 'Orquestador' });
  return { teams, team, delivered, notices, lead: team.members[0], task };
}

const branches = (dir) => git(dir, 'branch', '--format=%(refname:short)').split('\n').filter(Boolean).sort();

test('a branch or worktree names its task: t12-audio, relevo/T12, tarea-12', () => {
  for (const [name, id] of [['t12-audio', 12], ['relevo/T12', 12], ['tarea-12_x', 12], ['feature/t3', 3], ['T44', 44], ['main', null], ['test', null], ['t12x', null], ['relevo/3fa2b1c0', null]]) assert.equal(taskOfRef(name), id, name);
});

test('a closed task with everything integrated loses its branch and worktree; with work left, the orchestrator is told once', async () => {
  const dir = repo();
  const { teams, team, notices, task } = stand(dir);
  const t1 = task('implementa el GC');
  const t2 = task('prueba sin commits');
  const wt1 = taskWorktree(dir, 't1-gc', 2);
  const wt2 = taskWorktree(dir, 't2-prueba', 0);
  git(dir, 'branch', 'feature-del-usuario'); // not the team's: never listed nor touched
  const scan = await teams.gitScan(team);
  assert.deepEqual(scan.items.map((x) => [x.branch, x.task, x.ahead]).sort(), [['t1-gc', 1, 2], ['t2-prueba', 2, 0]]);
  assert.match(teams.boardText(team), /T1 Ejecutor 1 · en curso: implementa el GC \[rama t1-gc, 2 commits sin integrar, con worktree\]/);
  // Both close: T2 had nothing of its own and goes; T1 has two commits not in main and stays.
  teams.closeTasks(team, [t1.id, t2.id], 'verificada', 'ok', 'Orquestador');
  await teams.gitTidy(team);
  assert.equal(fs.existsSync(wt2), false);
  assert.equal(fs.existsSync(wt1), true);
  assert.deepEqual(branches(dir), ['feature-del-usuario', 'main', 't1-gc']);
  assert.match(notices.join('\n'), /retirados.*T2: worktree .*t2-prueba y rama t2-prueba/);
  assert.match(team.notes.join('\n'), /T1 está verificada, pero su rama t1-gc tiene 2 commits sin integrar: intégrala con <relevo:integrar tarea="1"\/>/);
  team.notes = [];
  await teams.gitTidy(team);
  assert.equal(team.notes?.length ?? 0, 0, 'told once');
  assert.match(fs.readFileSync(path.join(dir, '.relevo', 'tablero.md'), 'utf8'), /Git: rama t1-gc, 2 commits sin integrar/);
  assert.equal(teams.boardFor(team).git[0].task, 1);
});

test('<relevo:integrar tarea="1"/> merges the task branch into main and takes it away; with uncommitted changes, it refuses', async () => {
  const dir = repo();
  const { teams, team, delivered, lead, task } = stand(dir);
  task('implementa el GC');
  const wt = taskWorktree(dir, 't1-gc', 1);
  fs.writeFileSync(path.join(wt, 'a.txt'), 'cambiado\n');
  await assert.rejects(teams.integrateTask(team, 1), /1 cambio sin commit: pide a Ejecutor 1/);
  git(wt, 'commit', '-qam', 'más');
  teams._order(team, lead, { type: 'integrar', to: null, body: '', attrs: { tarea: '1' } });
  await new Promise((r) => setTimeout(r, 1500));
  assert.match(delivered.at(-1).text, /Integrado: la rama t1-gc de T1 \(2 commits\) está fusionada en main, y he retirado worktree .* y rama t1-gc/);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'cambiado\n');
  assert.deepEqual(branches(dir), ['main']);
  assert.equal(fs.existsSync(wt), false);
  assert.match(teams.searchText(team, 't1-gc'), /integrada en main/);
});

test('a warning git writes is not an uncommitted change (TORRE, 5-dic: a malformed safe.directory held back two integrations)', async () => {
  const dir = repo();
  const { teams, team, task } = stand(dir);
  task('implementa el GC');
  const wt = taskWorktree(dir, 't1-gc', 1);
  const config = path.join(dir, '..', `${path.basename(dir)}-gitconfig`);
  fs.writeFileSync(config, "[safe]\n\tdirectory = '*'\n\tdirectory = *\n");
  // Git reads safe.directory only for a repository someone else owns; its test switch makes it read it here.
  const env = { GIT_CONFIG_GLOBAL: config, GIT_TEST_ASSUME_DIFFERENT_OWNER: '1' };
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    assert.match(spawnSync('git', ['status', '--porcelain'], { cwd: wt, encoding: 'utf8' }).stderr, /safe\.directory/, 'git warns');
    assert.deepEqual(await gitops.leftovers(wt), { dirty: 0, ignored: [] });
    fs.writeFileSync(path.join(wt, 'a.txt'), 'cambiado\n');
    assert.equal(await gitops.dirtyCount(wt), 1, 'a real change still counts');
    git(wt, 'commit', '-qam', 'más');
    assert.match(await teams.integrateTask(team, 1), /Integrado: la rama t1-gc de T1 \(2 commits\) está fusionada en main/);
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  assert.deepEqual(branches(dir), ['main']);
});

test('out of hand: one without a task, two for one task, more worktrees than executors; you take one away from the board', async () => {
  const dir = repo();
  const { teams, team, task } = stand(dir);
  task('a'); task('b'); task('c');
  taskWorktree(dir, 't1-a', 0);
  taskWorktree(dir, 't1-a-bis', 0);
  taskWorktree(dir, 't2-b', 0);
  taskWorktree(dir, 't3-c', 0);
  const loose = path.join(path.dirname(dir), `${path.basename(dir)}-experimento`);
  git(dir, 'worktree', 'add', '-q', loose, '-b', 'experimento');
  fs.writeFileSync(path.join(loose, 'nuevo.txt'), 'x\n');
  git(dir, 'branch', 't99-vieja');
  await teams.gitTidy(team);
  const said = team.notes.join('\n');
  assert.match(said, /T1 tiene 2 ramas o worktrees \(t1-a, t1-a-bis\)/);
  assert.match(said, /hay 4 worktrees de tareas abiertas .*máximo 2/);
  assert.match(said, /rama experimento.* no es de ninguna tarea/);
  assert.match(said, /rama t99-vieja.* no es de ninguna tarea/);
  // From the board: what loses nothing goes at once; otherwise it says what would be lost.
  const asked = await teams.gitRemove(team.id, { repo: dir, branch: 'experimento', path: loose });
  assert.deepEqual([asked.needsForce, asked.dirty, asked.ahead], [true, 1, 0]);
  assert.equal(fs.existsSync(loose), true);
  const done = await teams.gitRemove(team.id, { repo: dir, branch: 'experimento', path: loose, force: true });
  assert.equal(done.removed.length, 2);
  assert.equal(fs.existsSync(loose), false);
  assert.match(team.notes.at(-1), /El usuario ha retirado worktree .* y rama experimento/);
  await assert.rejects(teams.gitRemove(team.id, { repo: dir, branch: 'main', path: dir, force: true }), /ya no está \(o no es del equipo\)/);
  assert.deepEqual((await teams.gitRemove(team.id, { repo: dir, branch: 't99-vieja', path: null })).removed, ['rama t99-vieja']);
  const clean = taskWorktree(dir, 't2-limpio', 0);
  assert.equal((await teams.gitRemove(team.id, { repo: dir, branch: 't2-limpio', path: clean })).needsForce, true, 'a folder: always confirmed by you');
  assert.equal(fs.existsSync(clean), true);
});

test("a worktree Relevo made for a thread is not the team's to tidy", async () => {
  const dir = repo();
  const { teams, team } = stand(dir);
  const wt = path.join(dir, '..', `${path.basename(dir)}-hilo`);
  git(dir, 'worktree', 'add', '-q', wt, '-b', 'relevo/abc123');
  teams.host.threads.get('E').worktree = { path: wt, branch: 'relevo/abc123', base: 'main', repo: dir };
  assert.deepEqual((await teams.gitScan(team)).items, []);
});

test('build outputs (what git ignores) are never deleted on their own: the worktree waits for you, who see its files and size', async () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, '.gitignore'), 'build/\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'ignora build');
  const { teams, team, notices, task } = stand(dir);
  const t1 = task('compila');
  const wt = taskWorktree(dir, 't1-compila', 0);
  fs.mkdirSync(path.join(wt, 'build'));
  fs.writeFileSync(path.join(wt, 'build', 'juego.apk'), 'x'.repeat(5000));
  teams.closeTasks(team, [t1.id], 'verificada', 'ok', 'Orquestador');
  await teams.gitTidy(team);
  assert.equal(fs.existsSync(path.join(wt, 'build', 'juego.apk')), true);
  assert.match(notices.join('\n'), /T1: su worktree .* está integrado y listo para retirar, pero tiene 1 ficheros o carpetas que git ignora \(build\/\)/);
  assert.equal(team.notes?.length ?? 0, 0, 'the orchestrator is not bothered with it');
  assert.equal(teams.boardFor(team).git[0].ready, 1);
  const asked = await teams.gitRemove(team.id, { repo: dir, branch: 't1-compila', path: wt });
  assert.equal(asked.needsForce, true);
  assert.deepEqual(asked.ignored, ['build/']);
  assert.ok(asked.stats.files >= 3 && asked.stats.bytes >= 5000, 'its files and size, to confirm');
  assert.ok(asked.stats.first.some((f) => f.endsWith('juego.apk')) || asked.stats.last.some((f) => f.endsWith('juego.apk')));
  assert.deepEqual((await teams.gitRemove(team.id, { repo: dir, branch: 't1-compila', path: wt, force: true })).removed.length, 2);
  assert.equal(fs.existsSync(wt), false);
});

test('a task branch merged into an integration branch (integration/app) counts as integrated, and goes when its task closes', async () => {
  const dir = repo();
  const { teams, team, task } = stand(dir);
  const t1 = task('arregla el GC');
  git(dir, 'branch', 'integration/app');
  const wt = taskWorktree(dir, 'e1/t1-gc', 1);
  git(dir, 'worktree', 'add', '-q', path.join(dir, '.relevo', 'int'), 'integration/app');
  git(path.join(dir, '.relevo', 'int'), 'merge', '-q', '--no-ff', '-m', 'integra T1', 'e1/t1-gc');
  const it = (await teams.gitScan(team)).items.find((x) => x.branch === 'e1/t1-gc');
  assert.deepEqual([it.task, it.ahead, it.into], [1, 0, 'integration/app']);
  assert.match(teams.boardText(team), /rama e1\/t1-gc, integrada en integration\/app/);
  teams.closeTasks(team, [t1.id], 'verificada', 'ok', 'Orquestador');
  await teams.gitTidy(team);
  assert.equal(fs.existsSync(wt), false);
  assert.equal(branches(dir).includes('e1/t1-gc'), false);
  assert.equal(branches(dir).includes('integration/app'), true);
});

test("an older branch that happens to carry a task's number (t8-… from before the board) is not that task's", async () => {
  const dir = repo();
  const { teams, team, task } = stand(dir);
  git(dir, 'branch', 'e2/t1-vieja');
  const t1 = task('nueva');
  teams.ledger.updateTask(team.id, t1.id, {});
  // The task is newer than the branch: pretend it was created an hour after.
  const real = teams.ledger.task.bind(teams.ledger);
  teams.ledger.task = (tm, id) => { const x = real(tm, id); return x ? { ...x, created: x.created + 3600 } : x; };
  const it = (await teams.gitScan(team)).items.find((x) => x.branch === 'e2/t1-vieja');
  assert.equal(it.task, null);
  teams.closeTasks(team, [t1.id], 'verificada', 'ok', 'Orquestador');
  await teams.gitTidy(team);
  assert.equal(branches(dir).includes('e2/t1-vieja'), true, 'never taken away as T1');
});

test("a task's branch cut today from an old commit is that task's: nobody hears it is «de ninguna tarea»", async () => {
  const dir = repo();
  const { teams, team, task } = stand(dir);
  // The commit the work starts from is months old (a control build's sources); the branch is made now.
  fs.writeFileSync(path.join(dir, 'viejo.txt'), 'x\n');
  git(dir, 'add', '.');
  execFileSync('git', ['commit', '-q', '-m', 'base antigua'], { cwd: dir, env: { ...process.env, GIT_AUTHOR_DATE: '2026-01-01T00:00:00', GIT_COMMITTER_DATE: '2026-01-01T00:00:00' } });
  const t1 = task('corrige la propiedad del perfil');
  git(dir, 'branch', 'e1/t1-profile-owner');
  const it = (await teams.gitScan(team)).items.find((x) => x.branch === 'e1/t1-profile-owner');
  assert.equal(it.task, t1.id);
  assert.ok(it.made > Date.now() / 1000 - 600, 'made when the branch was, not when its commit was');
  await teams.gitTidy(team);
  assert.doesNotMatch((team.notes ?? []).join('\n'), /no es de ninguna tarea/);
});

test("a task's branch cut from another task's branch: its own commits are told apart from the inherited ones, and the orchestrator hears when it is made", async () => {
  const dir = repo();
  const { teams, team, task } = stand(dir);
  const t1 = task('base del guardado');
  const t2 = task('nombres del guardado');
  const wt1 = taskWorktree(dir, 'e1/t1-base', 2);
  // The second task starts from the first one's branch, which nobody has integrated: nothing of its own yet.
  await new Promise((r) => setTimeout(r, 1100)); // the reflog tells which was made first, to the second
  git(wt1, 'branch', 'e1/t2-nombres');
  let it = (await teams.gitScan(team)).items.find((x) => x.branch === 'e1/t2-nombres');
  assert.deepEqual([it.ahead, it.own, it.from, it.fromTask], [2, 0, 'e1/t1-base', 1]);
  assert.equal((await teams.gitScan(team)).items.find((x) => x.branch === 'e1/t1-base').from, undefined, 'the older one is not cut from the newer');
  await teams.gitTidy(team);
  assert.match(team.notes.join('\n'), /la rama e1\/t2-nombres de T2 parte de e1\/t1-base \(T1\), que no está integrada, y no de main: hereda 2 commits que no son suyos[\s\S]*Integra antes T1, o que Ejecutor 1 la rehaga desde main/);
  team.notes = [];
  // It works on: one commit of its own over the two it inherits.
  const wt2 = path.join(dir, '.relevo', 'worktrees', 't2');
  git(dir, 'worktree', 'add', '-q', wt2, 'e1/t2-nombres');
  fs.writeFileSync(path.join(wt2, 'nombres.txt'), 'n\n');
  git(wt2, 'add', '.');
  git(wt2, 'commit', '-q', '-m', 'nombres');
  await teams.gitTidy(team);
  assert.equal(team.notes?.length ?? 0, 0, 'told once, when it was made');
  it = teams.boardFor(team).git.find((x) => x.branch === 'e1/t2-nombres');
  assert.deepEqual([it.ahead, it.own, it.from, it.fromTask], [3, 1, 'e1/t1-base', 1]);
  assert.match(teams.boardText(team), /rama e1\/t2-nombres, 1 commit propio sin integrar y 2 heredados de e1\/t1-base \(T1\)/);
  assert.match(teams.boardText(team), /rama e1\/t1-base, 2 commits sin integrar/);

  // T2 closes while T1 is still open: it can't go in alone, and Relevo says which one goes first.
  teams.closeTasks(team, [t2.id], 'verificada', 'ok', 'Orquestador');
  await teams.gitTidy(team);
  assert.match(team.notes.join('\n'), /T2 está verificada, pero su rama e1\/t2-nombres tiene 1 commit propio sin integrar y 2 heredados de e1\/t1-base \(T1\): no se puede integrar sola, porque arrastraría el trabajo de T1, que no está verificado\. Cierra o integra antes T1/);
  await assert.rejects(teams.integrateTask(team, t2.id), /lleva 2 commits heredados además de el suyo: integrarla metería el trabajo de T1, que no está verificado/);
  assert.equal(git(dir, 'rev-list', '--count', 'main'), '1', 'nothing went into main');

  // T1 verified too: integrating T2 brings both, and says so; then both branches are in main.
  teams.closeTasks(team, [t1.id], 'verificada', 'ok', 'Orquestador');
  assert.match(await teams.integrateTask(team, t2.id), /Integrado: la rama e1\/t2-nombres de T2 \(3 commits, con lo heredado de T1 \(ya verificado\)\) está fusionada en main/);
  assert.equal(fs.existsSync(path.join(dir, 'nombres.txt')), true);
  assert.equal((await teams.gitScan(team)).items.find((x) => x.branch === 'e1/t1-base')?.ahead ?? 0, 0);
});

test('integrating the lower task first leaves the upper one with only its own commits', async () => {
  const dir = repo();
  const { teams, team, task } = stand(dir);
  const t1 = task('base');
  task('encima');
  const wt1 = taskWorktree(dir, 't1-base', 2);
  await new Promise((r) => setTimeout(r, 1100));
  const wt2 = path.join(dir, '.relevo', 'worktrees', 't2-encima');
  git(wt1, 'worktree', 'add', '-q', wt2, '-b', 't2-encima');
  fs.writeFileSync(path.join(wt2, 'b.txt'), 'b\n');
  git(wt2, 'add', '.');
  git(wt2, 'commit', '-q', '-m', 'encima');
  teams.closeTasks(team, [t1.id], 'verificada', 'ok', 'Orquestador');
  await teams.integrateTask(team, t1.id);
  const it = (await teams.gitScan(team)).items.find((x) => x.branch === 't2-encima');
  assert.deepEqual([it.ahead, it.from], [1, undefined]);
  assert.match(teams.boardText(team), /rama t2-encima, 1 commit sin integrar/);
});

test('deliveries and backups are kept: not tidied, not taken away, and nobody hears about them', async () => {
  for (const b of ['entrega/133-savedata-names', 'entrega/t1620-save-telemetry', 'respaldo/20261201/master-wip', 'Entregas/9', 'release/1.2', 'backup/x']) assert.equal(keptRef(b), true, b);
  for (const b of ['t12-entrega', 'e1/t1627-delta134', 'integration/app', 'entrega', 'mi-entrega/t3', null]) assert.equal(keptRef(b), false, String(b));

  const dir = repo();
  const { teams, team, task } = stand(dir);
  const t1 = task('contrato de nombres');
  // As a team told «one branch per delivery» leaves them: with the task's number or without, with a worktree or
  // without, some with commits main doesn't have.
  const delivery = taskWorktree(dir, 'entrega/t1-normas', 1);
  fs.mkdirSync(path.join(delivery, 'build'));
  git(dir, 'branch', 'entrega/133-savedata-names');
  git(dir, 'branch', 'respaldo/20261201/master-wip');
  taskWorktree(dir, 'respaldo/20261201/e4-buffer', 1);
  // A task branch next to them is still the team's.
  taskWorktree(dir, 't1-trabajo', 0);

  assert.deepEqual((await teams.gitScan(team)).items.map((x) => x.branch), ['t1-trabajo']);
  await teams.gitTidy(team);
  assert.doesNotMatch((team.notes ?? []).join('\n'), /entrega|respaldo/);

  // The task closes: its own branch goes (nothing to integrate), the delivery and the backups stay, folders too.
  teams.closeTasks(team, [t1.id], 'verificada', 'ok', 'Orquestador');
  await teams.gitTidy(team);
  const left = branches(dir);
  assert.deepEqual(left, ['entrega/133-savedata-names', 'entrega/t1-normas', 'main', 'respaldo/20261201/e4-buffer', 'respaldo/20261201/master-wip']);
  assert.equal(fs.existsSync(delivery), true);
  assert.doesNotMatch((team.notes ?? []).join('\n'), /entrega|respaldo/);
  // Asked to integrate that task, Relevo doesn't reach for the delivery either.
  await assert.rejects(teams.integrateTask(team, t1.id));
  assert.equal(git(dir, 'rev-list', '--count', 'main..entrega/t1-normas'), '1');
});


test('many closed tasks with work left: one line with their numbers, said once however many branches there are (TORRE, 3-dic: 200 old branches came back every few minutes)', async () => {
  const dir = repo();
  const { teams, team, task } = stand(dir);
  const ids = [];
  for (let i = 0; i < 6; i++) { const t = task(`tarea vieja ${i}`); ids.push(t.id); taskWorktree(dir, `t${t.id}-vieja`, 1); }
  teams.closeTasks(team, ids, 'verificada', 'ok', 'Orquestador');
  await teams.gitTidy(team);
  const said = team.notes.join('\n');
  assert.match(said, new RegExp(`6 tareas cerradas tienen trabajo sin integrar en su rama o worktree \\(${ids.map((id) => `T${id}`).join(', ')}\\): el detalle está en el tablero`));
  assert.doesNotMatch(said, /está verificada, pero su rama/, 'not one by one');
  // What was said is remembered while it lasts, however much else there is: no cut by count.
  team.notes = [];
  team.gitWarned = [...team.gitWarned, ...Array.from({ length: 300 }, (_, i) => `cerrada|/otro|t${i}-ya-no-esta|1|0`)];
  await teams.gitTidy(team);
  assert.equal(team.notes?.length ?? 0, 0, 'not said again');
  assert.equal(team.gitWarned.length, 6, 'what is gone is forgotten');
  // A few: one by one, as before.
  const t7 = task('otra');
  taskWorktree(dir, `t${t7.id}-otra`, 2);
  teams.closeTasks(team, [t7.id], 'verificada', 'ok', 'Orquestador');
  await teams.gitTidy(team);
  assert.match(team.notes.join('\n'), new RegExp(`T${t7.id} está verificada, pero su rama t${t7.id}-otra tiene 2 commits sin integrar`));
});
