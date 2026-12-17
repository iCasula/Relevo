// Teams: an orchestrator handing out work, an executor asking it a question, and a researcher reporting to
// both, on the whole host with the echo agent (RELEVO_FAKE_AGENT=1). The echo agent repeats each message,
// so a message with an order makes the orchestrator «give» that order.

import './spanish.mjs';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { connectCompanion } from '../lib/transport.mjs';
import { parseOrders, unknownOrders, withoutOrders, findMember } from '../lib/team.mjs';
import { parsePairingLink, Client, applySnapshotPatch } from '../ui/state.mjs';

/** The host sends patches after the first snapshot: the tests read each one as the whole snapshot it makes. */
let lastSnapshot = null, patches = 0;
function wholeSnapshot(msg) {
  if (msg.snapshotPatch) { patches++; msg = { snapshot: { _0: applySnapshotPatch(lastSnapshot, msg.snapshotPatch._0) } }; }
  if (msg.snapshot) lastSnapshot = msg.snapshot._0;
  return msg;
}

const SCRIPT = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'relevo-host.mjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-team-'));
const port = 41000 + Math.floor(Math.random() * 8000);
const env = {
  ...process.env, RELEVO_HOST_DATA: path.join(dir, 'data'), RELEVO_PROJECTS: path.join(dir, 'projects'), RELEVO_PORT: String(port),
  RELEVO_FAKE_AGENT: '1', RELEVO_SUPERVISE: '0', RELEVO_ENV_FILE: path.join(dir, 'none.env'), RELEVO_SWITCH_AFTER_JOB: '2',
};
let service, peer, snapshot, team, lead;
const demo = () => snapshot.projects.find((p) => p.name === 'demo').id;
const inbox = [], waiters = [];

function next(predicate, timeout = 15_000) {
  const i = inbox.findIndex(predicate);
  if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
  return new Promise((resolve, reject) => {
    const w = { predicate, resolve: (msg) => { clearTimeout(w.timer); resolve(msg); } };
    waiters.push(w);
    w.timer = setTimeout(() => {
      if (waiters.includes(w)) waiters.splice(waiters.indexOf(w), 1);
      const recent = inbox.filter((m) => m.threadPatch).slice(-4).map((m) => JSON.stringify(m.threadPatch._0.upserts.map((x) => [x.kind, x.from?.name, x.text?.slice(0, 80)]))).join('\n');
      reject(new Error(`timed out waiting for a message; latest:\n${recent}`));
    }, timeout);
  });
}
let n = 0;
function request(name, body) {
  const requestId = `T${++n}`;
  peer.send({ [name]: { ...body, requestId } });
  return next((m) => m.reply?.requestId === requestId).then((m) => m.reply);
}
/** A message in the orchestrator's thread from a team member. */
const fromMember = (name, label) => (m) => m.threadPatch?._0.id === lead
  && m.threadPatch._0.upserts.some((x) => x.kind === 'user' && (x.from?.name === name && x.from?.label === label || x.text?.includes(`[${name} · ${label}]`)));
const itemOf = (msg, name) => msg.threadPatch._0.upserts.find((x) => x.kind === 'user' && (x.from?.name === name || x.text?.includes(`[${name} ·`)));
/** The orchestrator's first turn is over: as a patch, or in the full thread if it ended before subscribing. */
const firstDone = (id) => (m) => (m.thread?._0.id === id && !m.thread._0.runtime.isRunning && m.thread._0.items.some((i) => i.kind === 'assistant'))
  || (m.threadPatch?._0.id === id && !m.threadPatch._0.runtime.isRunning && m.threadPatch._0.upserts.some((i) => i.kind === 'assistant' && i.usage));
const idle = (m) => m.threadPatch?._0.id === lead && !m.threadPatch._0.runtime.isRunning && !m.threadPatch._0.runtime.queued?.length;

before(async () => {
  fs.mkdirSync(path.join(dir, 'projects', 'demo'), { recursive: true });
  const repo = path.join(dir, 'projects', 'repo');
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, 'README.md'), 'repo\n');
  for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'init']]) execFileSync('git', args, { cwd: repo });
  service = spawn(process.execPath, [SCRIPT, 'serve'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`host didn't start:\n${out}`)), 20_000);
    service.stdout.on('data', (d) => { out += d; if (out.includes('listening on')) { clearTimeout(timer); resolve(); } });
    if (process.env.TEAM_LOG) for (const s of [service.stdout, service.stderr]) s.on('data', (d) => fs.appendFileSync(process.env.TEAM_LOG, d));
  });
  const info = parsePairingLink(execFileSync(process.execPath, [SCRIPT, 'pair'], { env }).toString().trim());
  peer = await connectCompanion({ host: '127.0.0.1', port, serverId: info.serverId, secret: Buffer.from(info.key, 'base64url') });
  peer.on('message', (data) => {
    const msg = wholeSnapshot(JSON.parse(data.toString('utf8')));
    const w = waiters.find((x) => x.predicate(msg));
    if (w) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg); } else inbox.push(msg);
  });
  peer.send(Client.hello('Test'));
  snapshot = (await next((m) => m.snapshot)).snapshot._0;
});

after(() => {
  peer?.close();
  service?.kill();
  setTimeout(() => fs.rmSync(dir, { recursive: true, force: true }), 500).unref();
});

test('a tag only named in a code span is not an order and does not swallow the real ones', () => {
  const text = 'Le paso la consulta formal con `<relevo:pedir>` mientras seguimos con `p181`.\n<relevo:registro>F3 aparcado</relevo:registro>\n<relevo:pedir>¿Autorizas la excepción? Usa `<relevo:pedir quitar="7"/>` si no.</relevo:pedir>';
  assert.deepEqual(parseOrders(text), [{ type: 'registro', to: null, body: 'F3 aparcado' }, { type: 'pedir', to: null, body: '¿Autorizas la excepción? Usa `<relevo:pedir quitar="7"/>` si no.' }]);
  assert.equal(withoutOrders(text), 'Le paso la consulta formal con `<relevo:pedir>` mientras seguimos con `p181`.');
  assert.deepEqual(parseOrders('Cierra con ``<relevo:cerrar tarea="3"/>`` cuando acabe.'), []);
});

test('a code block inside an order reaches whoever it is for, whole; a tag shown in one is still no order', () => {
  const F = '```';
  const order = (body) => `<relevo:tarea para="Ejecutor 2" hito="189">\n${body}\n</relevo:tarea>`;
  const command = `Repite la prueba:\n\n${F}bash\npython3 gate.py --run /a --lib-dir "/b c"\n${F}\n\nEntrega el estado.`;
  const text = `Lanzo.\n\n${order(command)}\n\n<relevo:registro>lanzada</relevo:registro>`;
  assert.deepEqual(parseOrders(text).map((o) => [o.type, o.body]), [['tarea', command], ['registro', 'lanzada']]);
  assert.equal(withoutOrders(text), 'Lanzo.');
  assert.deepEqual(unknownOrders(text), []);
  // Two blocks in one, with a blank line, backticks and indentation kept.
  const two = `${F}sh\nif x; then\n\n    echo \`date\`\nfi\n${F}\ny\n${F}json\n{ "a": 1 }\n${F}`;
  assert.equal(parseOrders(order(two))[0].body, two);
  // An example inside the order's block: part of the text, never another order nor the end of this one.
  const example = `Termina así:\n${F}xml\n<relevo:pregunta>¿A o B?</relevo:pregunta>\n</relevo:tarea>\n<relevo:encargar a="x">y</relevo:encargar>\n${F}\nNada más.`;
  assert.deepEqual(parseOrders(order(example)).map((o) => [o.type, o.body]), [['tarea', example]]);
  assert.deepEqual(unknownOrders(order(example)), []);
  assert.equal(withoutOrders(order(example)), '');
  // An order that is itself an example stays one, also right before a real one or beside a code span.
  const shown = `${F}xml\n${order('haz x')}\n${F} y \`<relevo:fin>\` <relevo:registro>r</relevo:registro>`;
  assert.deepEqual(parseOrders(shown).map((o) => o.type), ['registro']);
  // A block nobody closed takes what comes after it, as it always has, and nothing before.
  const open = `<relevo:registro>antes</relevo:registro>\n${F}bash\nmake\n<relevo:registro>dentro</relevo:registro>`;
  assert.deepEqual(parseOrders(open).map((o) => o.body), ['antes']);
});

test('orders are read outside code blocks and members found by name', () => {
  const text = 'Plan:\n<relevo:tarea para="Ejecutor 2">haz el login</relevo:tarea>\n```xml\n<relevo:fin>no</relevo:fin>\n```\n<relevo:investigar>librerías OAuth</relevo:investigar>';
  assert.deepEqual(parseOrders(text), [{ type: 'tarea', to: 'Ejecutor 2', body: 'haz el login' }, { type: 'investigar', to: null, body: 'librerías OAuth' }]);
  assert.equal(withoutOrders('Listo.\n<relevo:pregunta>¿A o B?</relevo:pregunta>'), 'Listo.');
  const t = { members: [{ name: 'Orquestador', role: 'orchestrator' }, { name: 'Ejecutor 1', role: 'executor' }, { name: 'Ejecutor 2', role: 'executor' }, { name: 'Investigador', role: 'researcher' }] };
  assert.equal(findMember(t, 'ejecutor2')?.name, 'Ejecutor 2');
  assert.equal(findMember(t, '1')?.name, 'Ejecutor 1');
  assert.equal(findMember(t, 'investigador')?.name, 'Investigador');
  assert.equal(findMember(t, 'Ejecutor 3'), null);
});

test('a team starts with the orchestrator working on the goal', async () => {
  const claude = snapshot.accounts.find((a) => a.kind === 'claude'), codex = snapshot.accounts.find((a) => a.kind === 'codex');
  const r = await request('createTeam', { team: {
    projectId: demo(), goal: 'Añadir login con OAuth',
    orchestrator: { accountId: claude.id }, executors: [{ accountId: codex.id }], researcher: { accountId: claude.id, model: 'haiku' },
  } });
  assert.ok(r.ok, r.error);
  lead = r.threadId;
  const snap = (await next((m) => m.snapshot?._0.hostTeams?.length)).snapshot._0;
  team = snap.hostTeams[0];
  assert.deepEqual(team.members.map((m) => [m.role, m.name]), [['orchestrator', 'Orquestador'], ['executor', 'Ejecutor'], ['researcher', 'Investigador']]);
  assert.equal(snap.threads.find((t) => t.id === lead).team.role, 'orchestrator');
  peer.send(Client.subscribe(lead));
  const first = await next((m) => m.thread?._0.id === lead);
  assert.equal(first.thread._0.items.find((i) => i.kind === 'user').text, 'Añadir login con OAuth');
  await next(idle);
});

test("an executor's question goes to the orchestrator, and its answer back to the executor", async () => {
  peer.send(Client.send(lead, '<relevo:tarea para="Ejecutor">pregunta qué color usar</relevo:tarea>'));
  const asked = await next(fromMember('Ejecutor', 'pregunta'));
  assert.match(itemOf(asked, 'Ejecutor').text, /¿Qué color prefieres\?[\s\S]*Rojo · Azul/);
  await next(idle);
  peer.send(Client.send(lead, '<relevo:respuesta para="Ejecutor">Azul</relevo:respuesta>'));
  const report = await next(fromMember('Ejecutor', 'informe'));
  assert.match(itemOf(report, 'Ejecutor').text, /pregunta qué color usar/, 'the executor carried on and reported');
  await next(idle);
});

test("the researcher's report reaches the orchestrator and the executor it was for", async () => {
  peer.send(Client.send(lead, '<relevo:investigar para="Ejecutor">busca una librería de OAuth</relevo:investigar>'));
  const report = await next(fromMember('Investigador', 'informe de investigación'));
  const text = itemOf(report, 'Investigador').text;
  assert.match(text, /busca una librería de OAuth/);
  assert.match(text, /También enviado a Ejecutor/);
});

test('pausing holds the messages between agents until the team is resumed', async () => {
  await next(idle, 20_000);
  assert.ok((await request('teamAction', { teamId: team.id, action: 'pause' })).ok);
  peer.send(Client.send(lead, '<relevo:tarea para="Ejecutor">haz algo</relevo:tarea>'));
  const held = await next((m) => m.snapshot?._0.hostTeams?.[0]?.heldList?.some((x) => /haz algo/.test(x.text)));
  assert.equal(held.snapshot._0.hostTeams[0].status, 'paused');
  const item = held.snapshot._0.hostTeams[0].heldList.find((x) => /haz algo/.test(x.text));
  assert.equal(item.to, 'Ejecutor');
  assert.match(item.text, /haz algo/);
  // Resuming doesn't send what was held: you review it, one by one.
  assert.ok((await request('teamAction', { teamId: team.id, action: 'resume' })).ok);
  // (Snapshots from before the pause may still be waiting in the inbox: this one is active *and* still holds it.)
  await next((m) => { const x = m.snapshot?._0.hostTeams?.[0]; return x?.status === 'active' && x.heldList.some((y) => y.id === item.id); });
  assert.ok((await request('teamHeld', { teamId: team.id, id: item.id, action: 'send' })).ok);
  await next((m) => m.snapshot?._0.hostTeams?.[0] && !m.snapshot._0.hostTeams[0].heldList.some((x) => x.id === item.id));
  await next(fromMember('Ejecutor', 'informe'), 20_000);
  // Whatever else was held (a report that arrived during the pause) is dropped here, to start the next test clean.
  if ((await request('teamHeld', { teamId: team.id, id: '*', action: 'discard' })).ok) await next((m) => m.snapshot?._0.hostTeams?.[0]?.held === 0);
});

test("a held order you drop never goes out, and the orchestrator is told; a pause shows in what it's told", async () => {
  await next(idle, 20_000);
  assert.ok((await request('teamAction', { teamId: team.id, action: 'pause' })).ok);
  peer.send(Client.send(lead, '<relevo:tarea para="Ejecutor">tarea vieja</relevo:tarea>'));
  const snap = (await next((m) => m.snapshot?._0.hostTeams?.[0]?.heldList?.some((x) => /tarea vieja/.test(x.text)))).snapshot._0;
  const item = snap.hostTeams[0].heldList.find((x) => /tarea vieja/.test(x.text));
  assert.ok((await request('teamHeld', { teamId: team.id, id: item.id, action: 'discard' })).ok);
  await next(idle, 20_000);
  // Its next message carries the pause and what you dropped (the echo agent repeats its prompt).
  peer.send(Client.send(lead, 'hola'));
  const reply = await next((m) => m.threadPatch?._0.id === lead && m.threadPatch._0.upserts.some((i) => i.kind === 'assistant' && /EN PAUSA/.test(i.text ?? '') && /hola/.test(i.text ?? '')), 20_000);
  assert.match(reply.threadPatch._0.upserts.find((i) => i.kind === 'assistant').text, /descartado tu mensaje retenido para Ejecutor: «tarea vieja/);
  assert.ok((await request('teamAction', { teamId: team.id, action: 'resume' })).ok);
});

test('a coordinator joins a thread that already did work: the thread becomes the executor', async () => {
  peer.send(Client.newThread(demo(), 'J1'));
  const old = (await next((m) => m.created?.requestId === 'J1')).created.threadId;
  peer.send(Client.subscribe(old));
  peer.send(Client.send(old, 'traduce los textos del menú principal'));
  await next((m) => m.threadPatch?._0.id === old && !m.threadPatch._0.runtime.isRunning && m.threadPatch._0.upserts.some((i) => i.kind === 'assistant' && i.usage));
  const claude = snapshot.accounts.find((a) => a.kind === 'claude');
  const r = await request('createTeam', { team: { threadId: old, goal: 'Traducir el juego entero', orchestrator: { accountId: claude.id, notes: 'Gasta poco' }, executors: [], researcher: null } });
  assert.ok(r.ok, r.error);
  const snap = (await next((m) => m.snapshot?._0.threads.find((t) => t.id === old)?.team)).snapshot._0;
  assert.deepEqual(snap.threads.find((t) => t.id === old).team.role, 'executor');
  const joined = snap.hostTeams.find((x) => x.members.some((m) => m.threadId === old));
  assert.deepEqual(joined.members.map((m) => m.role), ['orchestrator', 'executor']);
  // The orchestrator starts from a brief of the thread (the echo agent repeats it).
  lead = r.threadId;
  peer.send(Client.subscribe(lead));
  const first = await next((m) => m.threadPatch?._0.id === lead && m.threadPatch._0.upserts.some((i) => i.kind === 'assistant' && i.usage));
  const echo = first.threadPatch._0.upserts.find((i) => i.kind === 'assistant').text;
  assert.match(echo, /ya lleva trabajo hecho[\s\S]*<objetivo>\ntraduce los textos del menú principal/);
  // And its orders reach the old thread.
  if (!idle(first)) await next(idle);
  peer.send(Client.send(lead, '<relevo:tarea para="Ejecutor">sigue con los diálogos</relevo:tarea>'));
  await next(fromMember('Ejecutor', 'informe'));
});

test('worktrees in a folder without git: the executors share it instead of the team failing', async () => {
  const claude = snapshot.accounts.find((a) => a.kind === 'claude');
  const r = await request('createTeam', { team: {
    projectId: demo(), goal: 'Dos ejecutores sin git', worktrees: true,
    orchestrator: { accountId: claude.id }, executors: [{ accountId: claude.id }, { accountId: claude.id }], researcher: null,
  } });
  assert.ok(r.ok, r.error);
  peer.send(Client.subscribe(r.threadId));
  const t = (await next((m) => m.thread?._0.id === r.threadId)).thread._0;
  assert.ok(t.items.some((i) => i.kind === 'notice' && /Sin worktrees/.test(i.text)));
  assert.ok(t.items.some((i) => i.kind === 'user' && i.text === 'Dos ejecutores sin git'), 'the orchestrator started');
});

test('editing a team keeps its threads and tells the orchestrator what changed', async () => {
  const s0 = (await next((m) => m.snapshot?._0.hostTeams?.some((x) => x.goal === 'Dos ejecutores sin git' && x.members.length === 3))).snapshot._0;
  const t = s0.hostTeams.find((x) => x.goal === 'Dos ejecutores sin git');
  const [lead2, ex1, ex2] = t.members;
  const codex = s0.accounts.find((a) => a.kind === 'codex');
  const r = await request('updateTeam', { teamId: t.id, changes: {
    goal: 'Dos ejecutores sin git, ahora con investigador',
    members: [{ threadId: ex1.threadId, accountId: codex.id, model: 'default', notes: 'Solo traducciones' }],
    remove: [ex2.threadId],
    add: { researcher: { accountId: codex.id, model: 'default' } },
  } });
  assert.ok(r.ok, r.error);
  const snap = (await next((m) => m.snapshot?._0.hostTeams?.find((x) => x.id === t.id)?.members.some((m) => m.role === 'researcher'))).snapshot._0;
  const after = snap.hostTeams.find((x) => x.id === t.id);
  assert.equal(after.goal, 'Dos ejecutores sin git, ahora con investigador');
  assert.deepEqual(after.members.map((m) => m.role), ['orchestrator', 'executor', 'researcher']);
  assert.equal(after.members[1].notes, 'Solo traducciones');
  assert.equal(after.members[1].accountId, codex.id);
  assert.ok(snap.threads.some((x) => x.id === ex2.threadId && !x.team), 'the removed executor stays as a normal thread');
  const news = await next((m) => m.threadPatch?._0.id === lead2.threadId && m.threadPatch._0.upserts.some((i) => i.kind === 'user' && i.from?.label === 'cambios en el equipo'), 20_000);
  const text = news.threadPatch._0.upserts.find((i) => i.from?.label === 'cambios en el equipo').text;
  assert.match(text, /Nuevo objetivo:[\s\S]*Solo traducciones[\s\S]*pasa a Codex[\s\S]*ha salido del equipo[\s\S]*Se une el Investigador/);
});

test("an order for a busy executor waits as pending, comes back with its report, and goes if not replaced", async () => {
  const claude = snapshot.accounts.find((a) => a.kind === 'claude');
  const r = await request('createTeam', { team: { projectId: demo(), goal: 'Cola', orchestrator: { accountId: claude.id }, executors: [{ accountId: claude.id }], researcher: null } });
  assert.ok(r.ok, r.error);
  const boss = r.threadId;
  peer.send(Client.subscribe(boss));
  await next(firstDone(boss));
  // The executor gets busy (a question waiting for its answer)…
  peer.send(Client.send(boss, '<relevo:tarea para="Ejecutor">pregunta algo</relevo:tarea>'));
  await next((m) => m.threadPatch?._0.id === boss && m.threadPatch._0.upserts.some((i) => i.from?.label === 'pregunta'));
  await next((m) => m.threadPatch?._0.id === boss && !m.threadPatch._0.runtime.isRunning && !m.threadPatch._0.runtime.queued?.length);
  // …so a normal order for it isn't queued: it's kept pending, and the orchestrator is told.
  peer.send(Client.send(boss, '<relevo:tarea para="Ejecutor">haz A</relevo:tarea>'));
  await next((m) => m.threadPatch?._0.id === boss && m.threadPatch._0.upserts.some((i) => i.kind === 'notice' && /Pendiente para Ejecutor/.test(i.text)));
  const snap = (await next((m) => m.snapshot?._0.hostTeams?.some((x) => x.goal === 'Cola'))).snapshot._0;
  const exId = snap.hostTeams.find((x) => x.goal === 'Cola').members.find((m) => m.role === 'executor').threadId;
  peer.send(Client.subscribe(exId));
  const ex = (await next((m) => m.thread?._0.id === exId)).thread._0;
  assert.equal(ex.runtime.queued?.length ?? 0, 0, 'nothing waiting for the executor');
  // Once it answers and finishes, its report reaches the orchestrator with the pending order beside it…
  const q = ex.items.find((i) => i.kind === 'approval' && !i.resolution);
  peer.send(Client.answer(exId, q.id, { [q.questions[0].question]: 'Azul' }));
  peer.send(Client.subscribe(boss));
  const report = await next((m) => m.threadPatch?._0.id === boss && m.threadPatch._0.upserts.some((i) => i.from?.label === 'informe'));
  assert.match(report.threadPatch._0.upserts.find((i) => i.from?.label === 'informe').text, /Pendiente para Ejecutor[\s\S]*haz A/);
  // …and the orchestrator gives it nothing else in that reply, so the pending order goes as it was.
  await next((m) => m.threadPatch?._0.id === boss && m.threadPatch._0.upserts.some((i) => i.kind === 'notice' && /Entregas: tarea → Ejecutor|orden pendiente/.test(i.text ?? '')) || m.snapshot?._0.hostTeams?.find((x) => x.goal === 'Cola')?.members.find((x) => x.role === 'executor')?.task?.text === 'haz A', 20_000);
});

test('orders: para= among other attributes, and integrar de=', () => {
  assert.deepEqual(parseOrders('<relevo:respuesta para="Ejecutor 1" force="true">x</relevo:respuesta>'), [{ type: 'respuesta', to: 'Ejecutor 1', body: 'x', attrs: { para: 'Ejecutor 1', force: 'true' } }]);
  assert.deepEqual(parseOrders('<relevo:integrar de="Ejecutor 2"/>'), [{ type: 'integrar', to: 'Ejecutor 2', body: '' }]);
});

test("an answer to someone who didn't ask isn't delivered: it goes with its next task", async () => {
  const claude = snapshot.accounts.find((a) => a.kind === 'claude');
  const r = await request('createTeam', { team: { projectId: demo(), goal: 'Acuses', orchestrator: { accountId: claude.id }, executors: [{ accountId: claude.id }], researcher: null } });
  const boss = r.threadId;
  peer.send(Client.subscribe(boss));
  await next(firstDone(boss));
  peer.send(Client.send(boss, '<relevo:respuesta para="Ejecutor">Recibido, sigue así</relevo:respuesta>'));
  const saved = await next((m) => m.threadPatch?._0.id === boss && m.threadPatch._0.upserts.some((i) => i.kind === 'notice' && /Respuesta guardada para la próxima tarea de Ejecutor/.test(i.text)));
  void saved;
  peer.send(Client.send(boss, '<relevo:tarea para="Ejecutor">haz C</relevo:tarea>'));
  const fromEx = (i) => i.kind === 'user' && (i.from?.name === 'Ejecutor' || i.text?.includes('[Ejecutor · informe]'));
  const report = await next((m) => m.threadPatch?._0.id === boss && m.threadPatch._0.upserts.some(fromEx));
  assert.match(report.threadPatch._0.upserts.find(fromEx).text, /Notas anteriores del Orquestador: Recibido, sigue así[\s\S]*haz C/);
});

test('an answer to a blocked executor goes at once, even after it chatted with you', async () => {
  const claude = snapshot.accounts.find((a) => a.kind === 'claude');
  const r = await request('createTeam', { team: { projectId: demo(), goal: 'Atascos', orchestrator: { accountId: claude.id }, executors: [{ accountId: claude.id }], researcher: null } });
  const boss = r.threadId;
  peer.send(Client.subscribe(boss));
  await next(firstDone(boss));
  peer.send(Client.send(boss, '<relevo:tarea para="Ejecutor">Rebase parado.\nESTADO: bloqueado\nEl rebase se ha parado en un conflicto.</relevo:tarea>'));
  await next((m) => m.threadPatch?._0.id === boss && m.threadPatch._0.upserts.some((i) => i.kind === 'user' && i.from?.name === 'Ejecutor'), 20_000);
  const ex = snapshot.threads.find((t) => t.team?.id === r.teamId && t.team.role === 'executor')
    ?? lastSnapshot.threads.find((t) => t.team?.id === r.teamId && t.team.role === 'executor');
  // You say hello to it: its answer has no status line, and it stays blocked.
  peer.send(Client.subscribe(ex.id));
  await next((m) => m.thread?._0.id === ex.id);
  peer.send(Client.send(ex.id, 'hola'));
  await next((m) => m.threadPatch?._0.id === ex.id && !m.threadPatch._0.runtime.isRunning && m.threadPatch._0.upserts.some((i) => i.kind === 'assistant' && i.usage));
  peer.send(Client.subscribe(boss));
  await next((m) => m.thread?._0.id === boss);
  peer.send(Client.send(boss, '<relevo:respuesta para="Ejecutor">Aborta el rebase</relevo:respuesta>'));
  const receipt = await next((m) => m.threadPatch?._0.id === boss && m.threadPatch._0.upserts.some((i) => i.kind === 'notice' && /respuesta → Ejecutor/.test(i.text)));
  assert.match(receipt.threadPatch._0.upserts.find((i) => /respuesta → Ejecutor/.test(i.text)).text, /entregada/);
  assert.ok(patches > 0, 'the snapshot travels as patches after the first one');
});

test("waiting for a background job doesn't wake the orchestrator; the result does", async () => {
  const claude = snapshot.accounts.find((a) => a.kind === 'claude');
  const r = await request('createTeam', { team: { projectId: demo(), goal: 'Fondo', orchestrator: { accountId: claude.id }, executors: [{ accountId: claude.id }], researcher: null } });
  const boss = r.threadId;
  peer.send(Client.subscribe(boss));
  await next(firstDone(boss));
  peer.send(Client.send(boss, '<relevo:tarea para="Ejecutor">segundo plano</relevo:tarea>'));
  const fromEx = (i) => i.kind === 'user' && (i.from?.name === 'Ejecutor' || i.text?.includes('[Ejecutor ·'));
  const report = await next((m) => m.threadPatch?._0.id === boss && m.threadPatch._0.upserts.some(fromEx), 20_000);
  const item = report.threadPatch._0.upserts.find(fromEx);
  assert.match(item.text, /Compilación terminada/, 'the first message it gets is the final report');
  assert.doesNotMatch(item.text, /sigue en segundo plano/, 'not the wait');
});

test('integrar merges an executor worktree without the orchestrator touching git', async () => {
  const claude = snapshot.accounts.find((a) => a.kind === 'claude');
  const repo = snapshot.projects.find((p) => p.name === 'repo').id;
  const r = await request('createTeam', { team: { projectId: repo, goal: 'Integrar', worktrees: true, orchestrator: { accountId: claude.id }, executors: [{ accountId: claude.id }, { accountId: claude.id }], researcher: null } });
  assert.ok(r.ok, r.error);
  const boss = r.threadId;
  peer.send(Client.subscribe(boss));
  await next(firstDone(boss));
  peer.send(Client.send(boss, '<relevo:integrar de="Ejecutor 2"/>'));
  const done = await next((m) => m.threadPatch?._0.id === boss && m.threadPatch._0.upserts.some((i) => i.from?.label === 'integración'), 20_000);
  assert.match(done.threadPatch._0.upserts.find((i) => i.from?.label === 'integración').text, /Integrado: la rama relevo\/\w+ de Ejecutor 2/);

  // One more executor later: its worktree is made without blocking the host, and it joins on its own branch.
  const teamId = snapshot.hostTeams.find((x) => x.goal === 'Integrar')?.id ?? (await next((m) => m.snapshot?._0.hostTeams?.some((x) => x.goal === 'Integrar'))).snapshot._0.hostTeams.find((x) => x.goal === 'Integrar').id;
  const u = await request('updateTeam', { teamId, changes: { worktrees: true, add: { executors: [{ accountId: claude.id }] } } });
  assert.ok(u.ok, u.error);
  const s3 = (await next((m) => m.snapshot?._0.hostTeams?.find((x) => x.id === teamId)?.members.length === 4)).snapshot._0;
  const third = s3.hostTeams.find((x) => x.id === teamId).members[3];
  assert.equal(third.name, 'Ejecutor 3');
  const news = await next((m) => m.threadPatch?._0.id === boss && m.threadPatch._0.upserts.some((i) => i.from?.label === 'cambios en el equipo'), 20_000);
  assert.match(news.threadPatch._0.upserts.find((i) => i.from?.label === 'cambios en el equipo').text, /Se une Ejecutor 3 \(.*en su worktree, rama relevo\/\w+\)/);
});

test("each role's fallback is its thread's out-of-quota plan, and only the orchestrator asking you something is flagged", async () => {
  const claude = snapshot.accounts.find((a) => a.kind === 'claude'), codex = snapshot.accounts.find((a) => a.kind === 'codex');
  const r = await request('createTeam', { team: {
    projectId: demo(), goal: 'Fallbacks', researcher: null,
    orchestrator: { accountId: claude.id, fallback: `${codex.id}|default` }, executors: [{ accountId: claude.id, fallback: 'wait' }],
  } });
  assert.ok(r.ok, r.error);
  const snap = (await next((m) => m.snapshot?._0.hostTeams?.some((x) => x.goal === 'Fallbacks'))).snapshot._0;
  const members = snap.hostTeams.find((x) => x.goal === 'Fallbacks').members;
  assert.equal(members[0].fallback, `${codex.id}|default`);
  assert.equal(members[1].fallback, 'wait');
  // Talking to you without the tag notifies nothing, and Relevo doesn't nag it about the tag either.
  peer.send(Client.subscribe(r.threadId));
  // With the tag it is flagged for you, with what it asks.
  peer.send(Client.send(r.threadId, '<relevo:pedir>Prueba el build en la consola</relevo:pedir>'));
  const flagged = (await next((m) => m.snapshot?._0.threads.find((t) => t.id === r.threadId)?.attention?.text === 'P1 · Prueba el build en la consola', 20_000)).snapshot._0;
  const first = flagged.threads.find((t) => t.id === r.threadId).attention;
  assert.equal(first.kind, 'pedir');
  // You answer: the flag goes.
  peer.send(Client.send(r.threadId, 'vale'));
  await next((m) => { const t = m.snapshot?._0.threads.find((x) => x.id === r.threadId); return t && (!t.attention || t.attention.at !== first.at); });
  // Edited afterwards.
  const r2 = await request('updateTeam', { teamId: snap.hostTeams.find((x) => x.goal === 'Fallbacks').id, changes: { members: [{ threadId: members[1].threadId, fallback: '' }] } });
  assert.ok(r2.ok, r2.error);
  await next((m) => m.snapshot?._0.hostTeams?.find((x) => x.goal === 'Fallbacks')?.members[1].fallback === '');
});

test("an orchestrator waiting on a timer sends its orders at once and stops waiting when a report arrives", async () => {
  const claude = snapshot.accounts.find((a) => a.kind === 'claude');
  const r = await request('createTeam', { team: { projectId: demo(), goal: 'Temporizador', orchestrator: { accountId: claude.id }, executors: [{ accountId: claude.id }], researcher: null } });
  const boss = r.threadId;
  peer.send(Client.subscribe(boss));
  await next(firstDone(boss));
  const sent = Date.now();
  peer.send(Client.send(boss, 'temporizador <relevo:tarea para="Ejecutor">haz T</relevo:tarea>'));
  const report = await next((m) => m.threadPatch?._0.id === boss && m.threadPatch._0.upserts.some((i) => i.kind === 'user' && (i.from?.name === 'Ejecutor' || i.text?.includes('[Ejecutor ·'))), 20_000);
  assert.ok(Date.now() - sent < 9_000, `the report arrived ${Date.now() - sent} ms later: the order or the report waited for the 12 s timer`);
  assert.match(report.threadPatch._0.upserts.find((i) => i.kind === 'user' && (i.from?.name === 'Ejecutor' || i.text?.includes('[Ejecutor ·'))).text, /haz T/);
});

test("a timer that names an agent isn't cut short by another agent's report", async () => {
  const claude = snapshot.accounts.find((a) => a.kind === 'claude');
  const r = await request('createTeam', { team: { projectId: demo(), goal: 'Temporizador con nombre', orchestrator: { accountId: claude.id }, executors: [{ accountId: claude.id }, { accountId: claude.id }], researcher: null } });
  const boss = r.threadId;
  peer.send(Client.subscribe(boss));
  await next(firstDone(boss));
  const sent = Date.now();
  peer.send(Client.send(boss, 'temporizador para revisar al Ejecutor 2 <relevo:tarea para="Ejecutor 1">haz U</relevo:tarea>'));
  await next((m) => m.threadPatch?._0.id === boss && m.threadPatch._0.upserts.some((i) => i.kind === 'user' && (i.from?.name === 'Ejecutor 1' || i.text?.includes('[Ejecutor 1 ·'))), 25_000);
  assert.ok(Date.now() - sent > 10_000, `Ejecutor 1's report cut the timer for Ejecutor 2 (${Date.now() - sent} ms)`);
});

test('renaming a member: its thread, the orders that name it (new and old name) and duplicates refused', async () => {
  const claude = snapshot.accounts.find((a) => a.kind === 'claude');
  const r = await request('createTeam', { team: { projectId: demo(), goal: 'Nombres', orchestrator: { accountId: claude.id }, executors: [{ accountId: claude.id }, { accountId: claude.id }], researcher: null } });
  assert.ok(r.ok, r.error);
  const boss = r.threadId;
  peer.send(Client.subscribe(boss));
  await next(firstDone(boss));
  const t0 = (await next((m) => m.snapshot?._0.hostTeams?.some((x) => x.goal === 'Nombres'))).snapshot._0.hostTeams.find((x) => x.goal === 'Nombres');
  const [, ex1, ex2] = t0.members;
  const dup = await request('updateTeam', { teamId: t0.id, changes: { members: [{ threadId: ex1.threadId, name: 'Ejecutor 2' }] } });
  assert.equal(dup.ok, false, 'two members with one name');
  const ok = await request('updateTeam', { teamId: t0.id, changes: { members: [{ threadId: ex1.threadId, name: 'Gráficos "GPU"' }, { threadId: ex2.threadId, fallback: 'wait' }] } });
  assert.ok(ok.ok, ok.error);
  const snap = (await next((m) => m.snapshot?._0.hostTeams?.find((x) => x.id === t0.id)?.members[1].name === 'Gráficos GPU')).snapshot._0;
  assert.equal(snap.threads.find((x) => x.id === ex1.threadId).team.name, 'Gráficos GPU');
  assert.match(snap.threads.find((x) => x.id === ex1.threadId).title, /^Gráficos GPU · /);
  // The orchestrator still using the old name reaches the same agent.
  peer.send(Client.send(boss, '<relevo:tarea para="Ejecutor 1">haz V</relevo:tarea>'));
  const report = await next((m) => m.threadPatch?._0.id === boss && m.threadPatch._0.upserts.some((i) => i.kind === 'user' && (i.from?.name === 'Gráficos GPU' || i.text?.includes('[Gráficos GPU ·'))), 25_000);
  assert.ok(report);
});

test('decisions: the orchestrator keeps them, every agent hears them, and they survive a fresh session', async () => {
  const claude = snapshot.accounts.find((a) => a.kind === 'claude');
  const r = await request('createTeam', { team: { projectId: demo(), goal: 'Decisiones', orchestrator: { accountId: claude.id }, executors: [{ accountId: claude.id }], researcher: null } });
  assert.ok(r.ok, r.error);
  const boss = r.threadId;
  peer.send(Client.subscribe(boss));
  await next(firstDone(boss));
  // The echo orchestrator repeats this: a decision and a task in one reply.
  peer.send(Client.send(boss, '<relevo:decision>Usamos SQLite como referencia para FTS</relevo:decision> <relevo:tarea para="Ejecutor">haz W</relevo:tarea>'));
  const team = (await next((m) => m.snapshot?._0.hostTeams?.find((x) => x.goal === 'Decisiones')?.decisions?.length === 1)).snapshot._0.hostTeams.find((x) => x.goal === 'Decisiones');
  assert.equal(team.decisions[0].text, 'Usamos SQLite como referencia para FTS');
  // The executor's report comes back; the decision went in its first message (its preamble).
  await next((m) => m.threadPatch?._0.id === boss && m.threadPatch._0.upserts.some((i) => i.kind === 'user' && (i.from?.name === 'Ejecutor' || i.text?.includes('[Ejecutor ·'))), 25_000);
  // You add one and withdraw it.
  const add = await request('teamDecisions', { teamId: team.id, add: 'Sin audio por ahora' });
  assert.ok(add.ok, add.error);
  const dup = await request('teamDecisions', { teamId: team.id, add: 'sin  audio por ahora' });
  assert.equal(dup.ok, false);
  const rm = await request('teamDecisions', { teamId: team.id, remove: '2' });
  assert.ok(rm.ok, rm.error);
  await next((m) => { const x = m.snapshot?._0.hostTeams?.find((y) => y.id === team.id); return x && x.decisions.length === 1 && x.decisions[0].id === 1; });
});

test('a fresh orchestrator session gets the decisions, the board and the last reports', async () => {
  const { preamble } = await import('../lib/team.mjs');
  const host = {
    threads: new Map([['L', { projectPath: '/p' }], ['E', { projectPath: '/p' }]]),
    accountsById: new Map(), projects: () => [], _modelName: () => 'm', _rt: () => ({ approvals: new Map() }),
    teams: { _status: () => 'Estado del equipo: Ejecutor libre', boardText: () => 'Tablero, tareas abiertas (1):\n- T3 Ejecutor · en curso: menú\n', logText: () => '', lastAuditText: () => '' },
  };
  const team = { goal: 'G', decisions: [{ id: 1, text: 'Usamos SQLite' }], members: [
    { threadId: 'L', role: 'orchestrator', name: 'Orquestador' },
    { threadId: 'E', role: 'executor', name: 'Ejecutor', lastReport: { text: 'ESTADO: hecho, menú carga', at: 0 } },
  ] };
  const fresh = preamble(host, team, team.members[0], true);
  assert.match(fresh, /#1 Usamos SQLite/);
  assert.match(fresh, /Estado del equipo: Ejecutor libre/);
  assert.match(fresh, /T3 Ejecutor · en curso/);
  assert.match(fresh, /Ejecutor \(.*\): ESTADO: hecho, menú carga/);
  assert.doesNotMatch(preamble(host, team, team.members[0], false), /Último informe/);
  assert.match(preamble(host, team, team.members[1]), /#1 Usamos SQLite/);
});

test('milestones and the research library: kept from the orders, editable, and the spend of each agent today', async () => {
  const claude = snapshot.accounts.find((a) => a.kind === 'claude');
  const r = await request('createTeam', { team: { projectId: demo(), goal: 'Hitos', orchestrator: { accountId: claude.id }, executors: [{ accountId: claude.id }], researcher: { accountId: claude.id } } });
  assert.ok(r.ok, r.error);
  const boss = r.threadId;
  peer.send(Client.subscribe(boss));
  await next(firstDone(boss));
  peer.send(Client.send(boss, '<relevo:hito>Arranca el binario</relevo:hito> <relevo:hito>Menú visible</relevo:hito> <relevo:hecho>1</relevo:hecho> <relevo:investigar>SQLite y FTS</relevo:investigar>'));
  const teamOf = (m) => m.snapshot?._0.hostTeams?.find((x) => x.goal === 'Hitos');
  const t1 = teamOf(await next((m) => teamOf(m)?.milestones?.length === 2 && teamOf(m).milestones[0].done && teamOf(m).findings?.length === 1, 25_000));
  assert.equal(t1.milestones[1].done, false);
  assert.equal(t1.findings[0].topic, 'SQLite y FTS');
  assert.ok(t1.members[0].today?.tokens > 0, 'the orchestrator spent tokens today');
  const tg = await request('teamMemory', { teamId: t1.id, kind: 'milestone', toggle: '2' });
  assert.ok(tg.ok, tg.error);
  await next((m) => teamOf(m)?.milestones?.[1]?.done === true);
  const rm = await request('teamMemory', { teamId: t1.id, kind: 'finding', remove: '1' });
  assert.ok(rm.ok, rm.error);
  await next((m) => teamOf(m)?.findings?.length === 0);
});

test('a long background job gets its agent asked to check it, once per period', async () => {
  const { Teams, BG_CHECK } = await import('../lib/team.mjs');
  const sent = [];
  const rt = { isRunning: false, approvals: new Map(), backgroundTasks: [{ id: 'b1', description: 'QEMU run', startedAt: 0 }] };
  const ctx = {
    host: { threads: new Map([['E', {}]]), _rt: () => rt },
    list: [{ status: 'active', members: [{ threadId: 'E', role: 'executor', name: 'Ejecutor' }] }],
    _deliver: (team, member, text, from) => sent.push({ member: member.name, text, from }),
  };
  Teams.prototype.watchBackground.call(ctx, BG_CHECK - 10);
  assert.equal(sent.length, 0, 'too early');
  Teams.prototype.watchBackground.call(ctx, BG_CHECK + 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /QEMU run/);
  assert.equal(sent[0].from.label, 'comprobación');
  Teams.prototype.watchBackground.call(ctx, BG_CHECK + 60);
  assert.equal(sent.length, 1, 'not again right away');
  Teams.prototype.watchBackground.call(ctx, 2 * BG_CHECK + 2);
  assert.equal(sent.length, 2, 'again after another period');
});

test('the guard: in full access a safe step goes on by itself, a recursive deletion waits', async () => {
  const claude = snapshot.accounts.find((a) => a.kind === 'claude');
  const made = await request('createTeam', { team: { projectId: demo(), goal: 'Guardarraíl', orchestrator: { accountId: claude.id }, executors: [{ accountId: claude.id }], researcher: null, mode: 'full' } });
  assert.ok(made.ok, made.error);
  const t = (await next((m) => m.snapshot?._0.hostTeams?.some((x) => x.goal === 'Guardarraíl'))).snapshot._0.hostTeams.find((x) => x.goal === 'Guardarraíl');
  assert.equal(t.guard, true, 'on by default');
  const exec = t.members[1].threadId;
  peer.send(Client.subscribe(exec));
  await next((m) => m.thread?._0.id === exec);
  peer.send(Client.setMode(exec, 'full'));
  // «permiso» asks to run «echo hola»: under the guard, full access answers it at once, no card.
  peer.send(Client.send(exec, 'permiso para echo'));
  await next((m) => m.threadPatch?._0.id === exec && m.threadPatch._0.upserts.some((i) => i.kind === 'tool' && i.toolState === 'done'), 20_000);
  // «borra todo» asks for rm -rf: it waits for you, with the reason.
  peer.send(Client.send(exec, 'borra todo'));
  const card = await next((m) => m.threadPatch?._0.id === exec && m.threadPatch._0.upserts.some((i) => i.kind === 'approval' && /Relevo lo ha detenido: borrado recursivo/.test(i.title ?? '')), 20_000);
  const item = card.threadPatch._0.upserts.find((i) => i.kind === 'approval');
  peer.send(Client.approve(exec, item.id, 'deny'));
});

test("what an agent says reaches the orchestrator even with an older job still listed in the background", async () => {
  const claude = snapshot.accounts.find((a) => a.kind === 'claude');
  const r = await request('createTeam', { team: { projectId: demo(), goal: 'Fondo antiguo', orchestrator: { accountId: claude.id }, executors: [{ accountId: claude.id }], researcher: null } });
  const boss = r.threadId;
  peer.send(Client.subscribe(boss));
  await next(firstDone(boss));
  peer.send(Client.send(boss, '<relevo:tarea para="Ejecutor">fondo antiguo</relevo:tarea>'));
  await next((m) => m.threadPatch?._0.id === boss && m.threadPatch._0.upserts.some((i) => i.kind === 'user' && /Sin cambios respecto a mi informe/.test(i.text ?? '')), 20_000);
});

test('a report that ends with a question reaches the orchestrator as a question', async () => {
  const claude = snapshot.accounts.find((a) => a.kind === 'claude');
  const r = await request('createTeam', { team: { projectId: demo(), goal: 'Informe con pregunta', orchestrator: { accountId: claude.id }, executors: [{ accountId: claude.id }], researcher: null } });
  const boss = r.threadId;
  peer.send(Client.subscribe(boss));
  await next(firstDone(boss));
  peer.send(Client.send(boss, '<relevo:tarea para="Ejecutor">ESTADO: hecho\nRama lista.\n<relevo:pregunta>¿De dónde restauro el volcado?</relevo:pregunta></relevo:tarea>'));
  await next((m) => m.threadPatch?._0.id === boss && m.threadPatch._0.upserts.some((i) => i.kind === 'user' && /De dónde restauro el volcado/.test(i.text ?? '')), 20_000);
});

test("a turn that ends with a model change waiting still reports to the orchestrator", async () => {
  const claude = snapshot.accounts.find((a) => a.kind === 'claude'), codex = snapshot.accounts.find((a) => a.kind === 'codex');
  const r = await request('createTeam', { team: { projectId: demo(), goal: 'Cambio pendiente', orchestrator: { accountId: claude.id }, executors: [{ accountId: claude.id }], researcher: null } });
  const boss = r.threadId;
  peer.send(Client.subscribe(boss));
  await next(firstDone(boss));
  const team = (await next((m) => m.snapshot?._0.hostTeams?.some((x) => x.goal === 'Cambio pendiente'))).snapshot._0.hostTeams.find((x) => x.goal === 'Cambio pendiente');
  const exec = team.members[1].threadId;
  // «segundo plano» keeps it busy a moment; the switch asked meanwhile waits for the turn.
  peer.send(Client.send(boss, '<relevo:tarea para="Ejecutor">segundo plano</relevo:tarea>'));
  await new Promise((res) => setTimeout(res, 300));
  peer.send(Client.select(exec, codex.id, 'default'));
  await next((m) => m.threadPatch?._0.id === boss && m.threadPatch._0.upserts.some((i) => i.kind === 'user' && /Compilación terminada/.test(i.text ?? '')), 25_000);
  // Only then, with the agent fully idle, does it change model.
  await next((m) => m.snapshot?._0.threads.find((x) => x.id === exec)?.accountId === codex.id, 20_000);
});

test('after running out of quota and waiting, what an executor reports still reaches the orchestrator', async () => {
  const claude = snapshot.accounts.find((a) => a.kind === 'claude');
  const r = await request('createTeam', { team: { projectId: demo(), goal: 'Espera cuota', orchestrator: { accountId: claude.id }, executors: [{ accountId: claude.id, fallback: 'wait' }], researcher: null } });
  const boss = r.threadId;
  peer.send(Client.subscribe(boss));
  await next(firstDone(boss));
  const team = (await next((m) => m.snapshot?._0.hostTeams?.some((x) => x.goal === 'Espera cuota'))).snapshot._0.hostTeams.find((x) => x.goal === 'Espera cuota');
  const exec = team.members[1].threadId;
  peer.send(Client.send(boss, '<relevo:tarea para="Ejecutor">agota la cuota</relevo:tarea>'));
  await new Promise((res) => setTimeout(res, 1500)); // its turn ends at once on the limit
  // It never read the team's instructions that went with that first order: the next message carries them again.
  peer.send(Client.subscribe(exec));
  const lost = await next((m) => m.thread?._0.id === exec, 20_000);
  assert.ok(lost.thread._0.items.some((i) => i.kind === 'notice' && /No le han llegado las instrucciones del equipo/.test(i.text ?? '')));
  peer.send(Client.subscribe(boss)); // one thread at a time: back to the orchestrator's
  // The quota is back: it carries on by itself, and that turn is a report like any other.
  peer.send(Client.limitAction(exec, 'resumeNow'));
  await next((m) => m.threadPatch?._0.id === boss && m.threadPatch._0.upserts.some((i) => i.kind === 'user' && /Sigue con la tarea/.test(i.text ?? '')), 20_000);
  // And the next order's report too, also when it comes from the turn a background job wakes up.
  peer.send(Client.send(boss, '<relevo:tarea para="Ejecutor">segundo plano</relevo:tarea>'));
  await next((m) => m.threadPatch?._0.id === boss && m.threadPatch._0.upserts.some((i) => i.kind === 'user' && /Compilación terminada/.test(i.text ?? '')), 25_000);
});

test('a permission the guard holds goes to the orchestrator, which allows, denies or passes it on to you', async () => {
  const claude = snapshot.accounts.find((a) => a.kind === 'claude');
  // Earlier tests leave agents at work: room for this team's two.
  assert.ok((await request('setSettings', { settings: { maxAgents: 8 } })).ok);
  const made = await request('createTeam', { team: { projectId: demo(), goal: 'Copias del equipo', orchestrator: { accountId: claude.id }, executors: [{ accountId: claude.id }], researcher: null, mode: 'full' } });
  assert.ok(made.ok, made.error);
  const t = (await next((m) => m.snapshot?._0.hostTeams?.some((x) => x.goal === 'Copias del equipo'))).snapshot._0.hostTeams.find((x) => x.goal === 'Copias del equipo');
  assert.equal(t.leadApproves, true, 'on by default');
  const [boss, exec] = [t.members[0].threadId, t.members[1].threadId];
  // One thread at a time: look at one until what it shows passes.
  const see = (id, pass) => { peer.send(Client.subscribe(id)); return next((m) => (m.thread?._0.id === id && pass(m.thread._0.items, m.thread._0.runtime)) || (m.threadPatch?._0.id === id && pass(m.threadPatch._0.upserts, m.threadPatch._0.runtime)), 20_000); };
  const bossIdle = (also = () => true) => see(boss, (items, rt) => !rt.isRunning && !rt.queued?.length && also(items));
  const permit = (items) => items.find((x) => x.kind === 'user' && x.from?.label === 'permiso');
  const lastTool = (items) => items.filter((i) => i.kind === 'tool').at(-1);
  await bossIdle((items) => items.some((i) => i.kind === 'assistant'));

  // Allowed: the whole command reaches it, with why Relevo stopped it; it allows it once (not for the session).
  inbox.length = 0;
  peer.send(Client.send(exec, 'copia fuera'));
  const asked = await see(boss, (items) => permit(items));
  assert.match(permit(asked.thread?._0.items ?? asked.threadPatch._0.upserts).text, /cp build\/a\.bin \/opt\/fuera\/a\.bin[\s\S]*escribe fuera de la carpeta del proyecto[\s\S]*relevo:aprobar para="Ejecutor"/);
  await bossIdle();
  peer.send(Client.send(boss, '<relevo:aprobar para="Ejecutor"/>'));
  await see(exec, (items) => lastTool(items)?.output === 'copiado (allow)');
  await see(exec, (items) => items.some((i) => i.kind === 'approval' && i.resolution === 'Permitido por Orquestador') && items.some((i) => i.kind === 'notice' && i.text === 'Orquestador lo ha permitido'));
  await bossIdle();

  // Denied: the agent reads why.
  inbox.length = 0;
  peer.send(Client.send(exec, 'copia fuera'));
  await see(boss, (items) => permit(items));
  await bossIdle();
  peer.send(Client.send(boss, '<relevo:denegar para="Ejecutor">cópialo dentro de out/</relevo:denegar>'));
  const denied = await see(exec, (items) => /^Denegado/.test(lastTool(items)?.output ?? ''));
  assert.match(lastTool(denied.thread?._0.items ?? denied.threadPatch._0.upserts).output, /ha denegado esta acción: cópialo dentro de out\//);
  await bossIdle();

  // Passed on: it's yours, flagged in the sidebar; the orchestrator can no longer decide it.
  inbox.length = 0;
  peer.send(Client.send(exec, 'copia fuera'));
  await see(boss, (items) => permit(items));
  await bossIdle();
  peer.send(Client.send(boss, '<relevo:consultar para="Ejecutor">toca /opt</relevo:consultar>'));
  const flagged = await next((m) => m.snapshot?._0.threads?.some((x) => x.id === exec && x.attention?.kind === 'guard'), 20_000);
  assert.match(flagged.snapshot._0.threads.find((x) => x.id === exec).attention.text, /prefiere que lo decidas tú: toca \/opt/);
  await bossIdle();
  peer.send(Client.send(boss, '<relevo:aprobar para="Ejecutor"/>'));
  await see(boss, (items) => items.some((i) => i.kind === 'notice' && /aprobar → Ejecutor: no tenía ningún permiso esperando/.test(i.text ?? '')));
  const card = (await see(exec, (items) => items.some((i) => i.kind === 'approval' && !i.resolution && i.escalated))).thread._0.items.find((i) => i.kind === 'approval' && !i.resolution);
  peer.send(Client.approve(exec, card.id, 'deny'));
  await next((m) => m.snapshot?._0.threads?.some((x) => x.id === exec && !x.attention), 20_000);

  // A deletion goes to it too: it allows what clearly isn't needed; otherwise the agent looks for another way or
  // notes it in .relevo/borrados-pendientes.md for later.
  inbox.length = 0;
  peer.send(Client.send(exec, 'borra todo'));
  const del = await see(boss, (items) => items.some((x) => x.kind === 'user' && x.from?.label === 'permiso' && /rm -rf build/.test(x.text)));
  const ask = (del.thread?._0.items ?? del.threadPatch._0.upserts).filter((x) => x.kind === 'user' && x.from?.label === 'permiso').at(-1);
  assert.match(ask.text, /no se puede deshacer \(borrado recursivo \(rm -r\)\)[\s\S]*no se lo pases al usuario[\s\S]*borrados-pendientes\.md/);
  assert.doesNotMatch(ask.text, /relevo:consultar/);
  await see(exec, (items) => items.some((i) => i.kind === 'notice' && /^Borrado pasado a Orquestador/.test(i.text ?? '')));
  await bossIdle();
  peer.send(Client.send(boss, '<relevo:denegar para="Ejecutor">build tiene los binarios de la última prueba</relevo:denegar>'));
  const kept = await see(exec, (items) => /^Denegado/.test(lastTool(items)?.output ?? ''));
  assert.match(lastTool(kept.thread?._0.items ?? kept.threadPatch._0.upserts).output, /binarios de la última prueba\. Busca otra forma[\s\S]*borrados-pendientes\.md/);
  const project = snapshot.projects.find((p) => p.id === demo()).path;
  assert.match(fs.readFileSync(path.join(project, '.relevo', 'borrados-pendientes.md'), 'utf8'), /^# Borrados pendientes/);
  await bossIdle();
});

test("a forced push is yours alone, unless you let the team's orchestrator decide them", async () => {
  const t = lastSnapshot.hostTeams.find((x) => x.goal === 'Copias del equipo');
  assert.equal(t.leadForcePush, undefined, 'off unless you turn it on');
  const [boss, exec] = [t.members[0].threadId, t.members[1].threadId];
  const see = (id, pass) => { peer.send(Client.subscribe(id)); return next((m) => (m.thread?._0.id === id && pass(m.thread._0.items, m.thread._0.runtime)) || (m.threadPatch?._0.id === id && pass(m.threadPatch._0.upserts, m.threadPatch._0.runtime)), 20_000); };
  const bossIdle = () => see(boss, (items, rt) => !rt.isRunning && !rt.queued?.length);
  const lastTool = (items) => items.filter((i) => i.kind === 'tool').at(-1);
  // The snapshot with the change may arrive before the request's answer: look at the latest one.
  const shows = async (value) => { for (let i = 0; i < 100 && lastSnapshot.hostTeams.find((x) => x.id === t.id)?.leadForcePush !== value; i++) await new Promise((res) => setTimeout(res, 50)); assert.equal(lastSnapshot.hostTeams.find((x) => x.id === t.id)?.leadForcePush, value); };
  await bossIdle();

  // Off: it never reaches the orchestrator; the card waits for you in the agent's thread.
  inbox.length = 0;
  peer.send(Client.send(exec, 'fuerza push'));
  const held = await see(exec, (items) => items.some((i) => i.kind === 'approval' && !i.resolution && i.guard === 'git push --force'));
  const mine = (held.thread?._0.items ?? held.threadPatch._0.upserts).find((i) => i.kind === 'approval' && !i.resolution);
  assert.equal(mine.reviewBy, undefined);
  await next((m) => m.snapshot?._0.threads?.some((x) => x.id === exec && x.attention?.kind === 'guard'), 20_000);
  peer.send(Client.approve(exec, mine.id, 'deny'));
  await see(exec, (items, rt) => !rt.isRunning);

  // On: the orchestrator gets it, with advice about the branch it rewrites (not about deletions), and allows it.
  assert.ok((await request('setLeadForcePush', { teamId: t.id, on: true })).ok);
  await shows(true);
  inbox.length = 0;
  peer.send(Client.send(exec, 'fuerza push'));
  // It may reach the orchestrator together with the report of the turn you just denied («varios mensajes»).
  const permit = (x) => x.kind === 'user' && /\[Ejecutor · permiso\]|^Ejecutor quiere/.test(x.text ?? '') && /git push --force origin e1\/t1-tema/.test(x.text);
  const asked = await see(boss, (items) => items.some(permit));
  const ask = (asked.thread?._0.items ?? asked.threadPatch._0.upserts).filter(permit).at(-1);
  assert.match(ask.text, /reescribir una rama del remoto \(git push --force\)[\s\S]*la de trabajo de su tarea[\s\S]*relevo:consultar/);
  assert.doesNotMatch(ask.text, /borrados-pendientes/);
  await see(exec, (items) => items.some((i) => i.kind === 'notice' && /^Push forzado pasado a Orquestador/.test(i.text ?? '')));
  await bossIdle();
  peer.send(Client.send(boss, '<relevo:aprobar para="Ejecutor"/>'));
  await see(exec, (items) => lastTool(items)?.output === 'publicado');
  await bossIdle();

  // Back off: yours again.
  assert.ok((await request('setLeadForcePush', { teamId: t.id, on: false })).ok);
  await shows(undefined);
});

test('a task that reaches an agent together with a handoff keeps its header and its task number', async () => {
  const claude = snapshot.accounts.find((a) => a.kind === 'claude'), codex = snapshot.accounts.find((a) => a.kind === 'codex');
  const r = await request('createTeam', { team: { projectId: demo(), goal: 'Cabecera', orchestrator: { accountId: claude.id }, executors: [{ accountId: claude.id }], researcher: null } });
  assert.ok(r.ok, r.error);
  const boss = r.threadId;
  peer.send(Client.subscribe(boss));
  await next(firstDone(boss));
  const ex = lastSnapshot.hostTeams.find((x) => x.goal === 'Cabecera').members.find((m) => m.role === 'executor').threadId;
  const reportIn = (m) => m.threadPatch?._0.id === boss && m.threadPatch._0.upserts.some((i) => i.kind === 'user' && (i.from?.name === 'Ejecutor' || i.text?.includes('[Ejecutor ·')));
  peer.send(Client.send(boss, '<relevo:tarea para="Ejecutor">haz A</relevo:tarea>'));
  await next(reportIn, 25_000);
  // Another model takes the executor's thread: its next message goes with the handoff of what it did.
  peer.send(Client.subscribe(ex));
  peer.send(Client.select(ex, codex.id, 'default'));
  await next((m) => m.threadPatch?._0.id === ex && m.threadPatch._0.upserts.some((i) => i.kind === 'notice' && /→ Codex/.test(i.text)));
  peer.send(Client.send(boss, '<relevo:tarea para="Ejecutor">haz B</relevo:tarea>'));
  // The echo agent repeats its prompt: the handoff, then the task as the orchestrator's, with its number.
  const reply = (await next((m) => m.threadPatch?._0.id === ex && m.threadPatch._0.upserts.some((i) => i.kind === 'assistant' && i.usage && /haz B/.test(i.text)), 25_000))
    .threadPatch._0.upserts.find((i) => i.kind === 'assistant' && /haz B/.test(i.text));
  assert.match(reply.text, /<relevo_handoff>[\s\S]*Nuevo mensaje del equipo:\s*\[Orquestador · tarea T\d+\]\s*haz B/);
  assert.match(reply.text, /\(Tarea T\d+[^)]*empieza tu informe con «ESTADO: hecho \(T\d+\)»/);
  assert.doesNotMatch(reply.text, /Nuevo mensaje del usuario/);
});

test('you ask for an agent to start a fresh session now: it writes its note and is renewed, far from its limit', async () => {
  const ex = lastSnapshot.hostTeams.find((x) => x.goal === 'Cabecera').members.find((m) => m.role === 'executor').threadId;
  peer.send(Client.subscribe(ex));
  const r = await request('renewNow', { threadId: ex });
  assert.ok(r.ok, r.error);
  assert.equal(typeof r.started, 'boolean', 'at once, or when its turn ends');
  const renewed = (i) => i.kind === 'notice' && /Sesión renovada \(a petición tuya\)/.test(i.text);
  await next((m) => (m.threadPatch?._0.id === ex && m.threadPatch._0.upserts.some(renewed)) || (m.thread?._0.id === ex && m.thread._0.items.some(renewed)), 25_000);
  // Nothing left to renew until it works again.
  const again = await request('renewNow', { threadId: ex });
  assert.equal(again.ok, false);
  assert.match(again.error, /aún no tiene una sesión/);
  // The iPhone sends it without asking for a reply: it is told in a toast.
  peer.send({ renewNow: { threadId: ex, on: true } });
  assert.match((await next((m) => m.toast)).toast._0, /aún no tiene una sesión/);
});

test('orders that do not exist are read as the real ones are: outside code blocks and spans, opened and closed, never inside an order', async () => {
  const { unknownOrders } = await import('../lib/team.mjs');
  assert.deepEqual(unknownOrders('<relevo:encargar a="Investigador">busca</relevo:encargar>'), ['encargar']);
  assert.deepEqual(unknownOrders('<relevo:responder tarea="7">Azul</relevo:responder> <relevo:Responder a="Ejecutor 1">Rojo</relevo:responder> <relevo:difundir todos/>'), ['responder', 'difundir'], 'each name once, whatever its attributes, closed in itself too');
  assert.deepEqual(unknownOrders('<relevo:tarea para="Ejecutor 1">haz A</relevo:tarea> <relevo:decisión>B</relevo:decisión> <relevo:periodica cada="4h">C</relevo:periodica> <relevo:cerrar tarea="12"/>'), [], 'the real ones, with or without their accent');
  assert.deepEqual(unknownOrders('Así no:\n```xml\n<relevo:encargar a="Ejecutor 1">haz A</relevo:encargar>\n```'), [], 'a code block is not read');
  assert.deepEqual(unknownOrders('<relevo:tarea para="Ejecutor 1">no escribas <relevo:encargar>x</relevo:encargar></relevo:tarea>'), [], "what an order carries inside is that order's text");
  assert.deepEqual(unknownOrders('Ya no uso <relevo:encargar>, sino <relevo:tarea para="Ejecutor 1">.'), [], 'a name only mentioned is not an order');
  // A code span hides a tag from the parser (it is only named there), so from this too.
  assert.equal(parseOrders('`<relevo:fin>hecho</relevo:fin>`').length, 0);
  assert.deepEqual(unknownOrders('`<relevo:encargar a="Ejecutor 1">haz A</relevo:encargar>`'), []);
  assert.deepEqual(unknownOrders('No uses `<relevo:encargar>`: <relevo:registro>hecho</relevo:registro> y `</relevo:encargar>` tampoco.'), [], 'named in two spans, with a real order between them');
});

// Orders that don't exist: one team (with a researcher) for the tests below.
let inventing;
/** Relevo's notices to the orchestrator among a thread's items. */
const warnings = (items) => items.filter((i) => i.kind === 'user' && i.from?.name === 'Relevo' && i.from?.label === 'aviso');
const warned = (name) => (m) => m.threadPatch?._0.id === inventing && warnings(m.threadPatch._0.upserts).some((i) => i.text.includes(`<relevo:${name}>`));
const executorReport = (said) => (i) => i.kind === 'user' && (i.from?.name === 'Ejecutor' || i.text?.includes('[Ejecutor ·')) && said.test(i.text ?? '');
const reported = (said) => (m) => m.threadPatch?._0.id === inventing && m.threadPatch._0.upserts.some(executorReport(said));
/** The orchestrator's thread as it is now, whole. */
const wholeThread = () => { inbox.length = 0; peer.send(Client.subscribe(inventing)); return next((m) => m.thread?._0.id === inventing).then((m) => m.thread._0); };
/** The same once it has read `said` (the echo agent repeats what it reads) and is idle with nothing waiting. */
async function afterReading(said) {
  await next((m) => m.threadPatch?._0.id === inventing && !m.threadPatch._0.runtime.isRunning && !m.threadPatch._0.runtime.queued?.length
    && m.threadPatch._0.upserts.some((i) => i.kind === 'assistant' && i.usage && said.test(i.text ?? '')), 25_000);
  return wholeThread();
}

test('an order that does not exist: the orchestrator is told once that nothing was done with it, and which one to use', async () => {
  const claude = snapshot.accounts.find((a) => a.kind === 'claude');
  const r = await request('createTeam', { team: { projectId: demo(), goal: 'Órdenes que no existen', orchestrator: { accountId: claude.id }, executors: [{ accountId: claude.id }], researcher: { accountId: claude.id } } });
  assert.ok(r.ok, r.error);
  inventing = r.threadId;
  peer.send(Client.subscribe(inventing));
  await next(firstDone(inventing));
  peer.send(Client.send(inventing, '<relevo:encargar a="Investigador" sesion="limpia">busca una librería de OAuth</relevo:encargar>'));
  const told = await next(warned('encargar'), 20_000);
  assert.equal(warnings(told.threadPatch._0.upserts)[0].text,
    'La orden <relevo:encargar> no existe: usa <relevo:tarea para="…"> (o <relevo:investigar> si es para el investigador). No he hecho nada con ella y lo que llevaba dentro no le ha llegado a nadie.');
  // It reads the notice, which names orders without writing one: that is the end of it.
  assert.equal(warnings((await afterReading(/La orden <relevo:encargar> no existe/)).items).length, 1, 'told once');
  // One with no likely order behind it: the list of those there are (without the members' own, «pregunta»).
  peer.send(Client.send(inventing, '<relevo:difundir todos/>'));
  const listed = await next(warned('difundir'), 20_000);
  assert.equal(warnings(listed.threadPatch._0.upserts)[0].text,
    'La orden <relevo:difundir> no existe. No he hecho nada con ella y lo que llevaba dentro no le ha llegado a nadie. Las órdenes que hay: tarea, urgente, investigar, respuesta, integrar, fin, decision, descartar, hito, hecho, aprobar, denegar, consultar, pedir, cerrar, registro, buscar, fijar, soltar, pausar, reanudar, auditor, periodica, objetivo, ejecutar, comprobar.');
  const t = await afterReading(/La orden <relevo:difundir> no existe/);
  assert.equal(warnings(t.items).length, 2, 'once each');
  assert.ok(!t.items.some((i) => i.kind === 'notice' && /^Entregas/.test(i.text ?? '')), 'nothing went to anyone');
});

test('two orders that do not exist in one turn: one notice names both, each once, and the real order beside them goes', async () => {
  const before = warnings((await wholeThread()).items).length;
  peer.send(Client.send(inventing, [
    '<relevo:asignar a="Ejecutor" hito="3" sesion="limpia">haz A</relevo:asignar>',
    '<relevo:responder tarea="7">Azul</relevo:responder>',
    '<relevo:responder a="Ejecutor">Rojo</relevo:responder>',
    '<relevo:tarea para="Ejecutor">haz B</relevo:tarea>',
  ].join('\n')));
  const told = await next(warned('asignar'), 20_000);
  assert.equal(warnings(told.threadPatch._0.upserts)[0].text,
    'La orden <relevo:asignar> no existe: usa <relevo:tarea para="…"> (o <relevo:investigar> si es para el investigador). La orden <relevo:responder> no existe: usa <relevo:respuesta para="…">. No he hecho nada con ellas y lo que llevaban dentro no le ha llegado a nadie.');
  // Only the real task reached the executor: its report comes back.
  const back = (await next(reported(/haz B/), 25_000)).threadPatch._0.upserts.find(executorReport(/haz B/)).text;
  assert.doesNotMatch(back, /haz A|Azul|Rojo/);
  inbox.length = 0;
  assert.equal(warnings((await afterReading(/haz B/)).items).length, before + 1, 'one notice for the whole turn');
});

test('a turn with only real orders gets no notice', async () => {
  const before = warnings((await wholeThread()).items).length;
  peer.send(Client.send(inventing, '<relevo:registro>Login en marcha</relevo:registro> <relevo:tarea para="Ejecutor">haz C</relevo:tarea>'));
  await next(reported(/haz C/), 25_000);
  inbox.length = 0;
  assert.equal(warnings((await afterReading(/haz C/)).items).length, before, 'as many as before');
});

test('an order that does not exist inside a code block is not an order: no notice', async () => {
  const before = warnings((await wholeThread()).items).length;
  peer.send(Client.send(inventing, 'Así no se escribe:\n```xml\n<relevo:encargar a="Ejecutor">haz D</relevo:encargar>\n```\n<relevo:tarea para="Ejecutor">haz E</relevo:tarea>'));
  await next(reported(/haz E/), 25_000);
  inbox.length = 0;
  assert.equal(warnings((await afterReading(/haz E/)).items).length, before, 'as many as before');
});

test('an order that does not exist, written before waiting on a timer: the notice comes at once and cuts the wait, once', async () => {
  const before = warnings((await wholeThread()).items).length;
  const sent = Date.now();
  peer.send(Client.send(inventing, 'temporizador <relevo:delegar a="Ejecutor">haz F</relevo:delegar>'));
  await next(warned('delegar'), 20_000);
  assert.ok(Date.now() - sent < 9_000, `the notice arrived ${Date.now() - sent} ms later: it waited for the 12 s timer`);
  // Its turn was looked at twice (when the timer started, when it ended): told once all the same.
  assert.equal(warnings((await afterReading(/La orden <relevo:delegar> no existe/)).items).length, before + 1, 'one more, not two');
});
