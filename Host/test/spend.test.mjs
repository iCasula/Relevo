// What a team's model calls carry and cost: every call of a turn rereads the whole session, so a team member's
// agent compacts inside a turn at a lower size and keeps command output and file reads shorter, a task adds up
// what its calls processed (the orchestrator hears when it grows past 5 M tokens, 10 M for an executor, or its agent
// compacts twice, and the report says what it cost), and an orchestrator waiting for your answer isn't woken to
// say so again.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Teams, TASK_SPEND_WARN, TASK_SPEND_WARN_EXECUTOR, TASK_COMPACT_WARN, TOOL_STALL, tokensShort, spendShort } from '../lib/team.mjs';
import { Host, TEAM_LIMITS } from '../lib/host.mjs';
import { ClaudeSession, classify } from '../lib/claude.mjs';
import { CodexSession } from '../lib/codex.mjs';
import { AntigravitySession } from '../lib/antigravity.mjs';
import { ACPSession } from '../lib/acp.mjs';
import { usageReport } from '../lib/usage.mjs';

test('a refused model is told apart from other failures', () => {
  assert.equal(classify("The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account."), 'badModel');
  assert.equal(classify('Error: model_not_found'), 'badModel');
  assert.equal(classify('The model `gpt-9` does not exist or you do not have access to it.'), 'badModel');
  assert.equal(classify('You have hit your usage limit for gpt-6.1-sol.'), 'limit', 'a limit stays a limit');
  assert.equal(classify('npm ERR! missing script: model'), 'other');
});

const agentEnv = (hostEnv, t, account) => Host.prototype._agentEnv.call({ config: { agentEnv: hostEnv } }, t, account);

test("a team member's Claude Code compacts inside a turn at 200 k and keeps output short; alone it keeps its own window", () => {
  const deepseek = { kind: 'api:deepseek', env: { ANTHROPIC_BASE_URL: 'https://api.example.com/anthropic' }, status: {} };
  const exec = { team: { id: 'X', role: 'executor', name: 'Ejecutor 1' } };
  const env = agentEnv({}, exec, deepseek);
  assert.equal(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, String(TEAM_LIMITS.compactWindow));
  assert.equal(env.BASH_MAX_OUTPUT_LENGTH, String(TEAM_LIMITS.commandOutput));
  assert.equal(env.CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS, String(TEAM_LIMITS.fileRead));
  assert.equal(env.ANTHROPIC_BASE_URL, deepseek.env.ANTHROPIC_BASE_URL, "the account's own environment stays");
  assert.equal(deepseek.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined, "the account's environment isn't changed");
  // The orchestrator too: what matters is the size of a call, whoever makes it.
  assert.equal(agentEnv({}, { team: { role: 'orchestrator' } }, { kind: 'claude', env: {} }).CLAUDE_CODE_AUTO_COMPACT_WINDOW, '200000');
  // A thread on its own, on a subscription: Claude Code's own choice.
  assert.equal(agentEnv({}, {}, { kind: 'claude', env: { A: '1' } }).CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined);
  // What the host's environment sets wins.
  const own = agentEnv({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: '500k', BASH_MAX_OUTPUT_LENGTH: '30000' }, exec, { kind: 'claude', env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '500k', BASH_MAX_OUTPUT_LENGTH: '30000' } });
  assert.equal(own.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '500k');
  assert.equal(own.BASH_MAX_OUTPUT_LENGTH, '30000');
});

test("Claude Code on a server of your own compacts inside a turn before the server's window, in a team or not", () => {
  const local = (contextWindow) => ({ kind: 'api:custom', env: {}, status: { contextWindow } });
  assert.equal(agentEnv({}, {}, local(131_072)).CLAUDE_CODE_AUTO_COMPACT_WINDOW, '131072');
  assert.equal(agentEnv({}, { team: { role: 'executor' } }, local(131_072)).CLAUDE_CODE_AUTO_COMPACT_WINDOW, '131072', 'the smaller of the two');
  assert.equal(agentEnv({}, { team: { role: 'executor' } }, local(262_144)).CLAUDE_CODE_AUTO_COMPACT_WINDOW, '200000');
  // Claude Code takes 100 k at least: a smaller server is left to the renewal between turns.
  assert.equal(agentEnv({}, {}, local(65_536)).CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined);
  // Not reached yet: nothing to go by.
  assert.equal(agentEnv({}, {}, local(undefined)).CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined);
});

test('an Antigravity executor or researcher compacts at 150 k; the orchestrator and a thread alone keep 200 k', () => {
  const agy = { kind: 'gemini', env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '200K' } };
  assert.equal(agentEnv({}, { team: { role: 'executor' } }, agy).AGY_CLI_AUTO_COMPACT_OVERRIDE, TEAM_LIMITS.agyCompactAt);
  assert.equal(agentEnv({}, { team: { role: 'researcher' } }, agy).AGY_CLI_AUTO_COMPACT_OVERRIDE, '150K');
  assert.equal(agentEnv({}, { team: { role: 'orchestrator' } }, agy), agy.env);
  assert.equal(agentEnv({}, {}, agy), agy.env);
  assert.equal(agentEnv({ AGY_CLI_AUTO_COMPACT_OVERRIDE: '300K' }, { team: { role: 'executor' } }, { ...agy, env: { AGY_CLI_AUTO_COMPACT_OVERRIDE: '300K' } }).AGY_CLI_AUTO_COMPACT_OVERRIDE, '300K', "the host's own value wins");
  // Codex and the rest: as they are.
  const codex = { kind: 'codex', env: { CODEX_HOME: '/x' } };
  assert.equal(agentEnv({}, { team: { role: 'executor' } }, codex), codex.env);
});

test("Claude Code counts a model call once, though it comes as one message per content block", () => {
  const s = new ClaudeSession({ bin: 'claude', cwd: '/tmp', env: {} });
  const calls = [];
  s.on('context', (used, window, call) => calls.push([used, call]));
  const usage = { input_tokens: 10, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 0, output_tokens: 500 };
  const message = (id, content) => JSON.stringify({ type: 'assistant', message: { id, usage, content } });
  s._line(message('msg_1', [{ type: 'thinking', thinking: 'x' }]));
  s._line(message('msg_1', [{ type: 'text', text: 'Voy a compilar.' }]));
  s._line(message('msg_2', [{ type: 'text', text: 'Listo.' }]));
  assert.deepEqual(calls, [[90_510, true], [90_510, false], [90_510, true]]);
});

/** Teams methods on a small stand-in host: an orchestrator and an executor with a task on the board. */
function stand() {
  const L = { id: 'L', title: 'Orquestador', queued: [], items: [], team: { id: 'T1', role: 'orchestrator', name: 'Orquestador' } };
  const E = { id: 'E', title: 'Ejecutor 1', queued: [], items: [], team: { id: 'T1', role: 'executor', name: 'Ejecutor 1' } };
  const delivered = [];
  const teams = Object.create(Teams.prototype);
  teams.host = {
    threads: new Map([['L', L], ['E', E]]), projects: () => [],
    _rt: () => ({ isRunning: false, approvals: new Map(), backgroundTasks: [] }),
    _append() {}, _changed() {}, _uuid: () => 'u', log() {}, _saveState() {}, _broadcastSnapshot() {}, _renewLimit: () => 400_000,
  };
  const team = {
    id: 'T1', projectId: 'P', goal: 'Objetivo', status: 'active', auto: 0, held: [], findings: [],
    milestones: [{ id: 1, text: 'Primera escena', done: false }],
    members: [{ threadId: 'L', role: 'orchestrator', name: 'Orquestador' }, { threadId: 'E', role: 'executor', name: 'Ejecutor 1' }],
  };
  Object.defineProperty(teams, 'list', { value: [team] });
  teams._deliver = (tm, m, text, from) => { delivered.push({ to: m.name, text, from }); return 'sent'; };
  return { teams, team, delivered, L, E, lead: team.members[0], exec: team.members[1] };
}

test('a task adds up what its model calls processed: the orchestrator hears at 10 M of an executor and each time it doubles', () => {
  const { teams, team, delivered, L, E, lead, exec } = stand();
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'implementa el arreglo de la marca de generación' });
  assert.equal(exec.taskId, 1);
  delivered.length = 0;
  // 49 calls of 200 k: 9.8 M, nothing yet.
  for (let i = 0; i < 49; i++) teams.onModelCall(E, 200_000);
  assert.equal(delivered.length, 0);
  teams.onModelCall(E, 200_000);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].to, 'Orquestador');
  assert.equal(delivered[0].from.label, 'vigilante');
  assert.match(delivered[0].text, /la tarea T1 de Ejecutor 1 va por 10,0 M tokens en 50 llamadas al modelo \(unos 200 k por llamada/);
  // It asks whether the task moves on; it doesn't ask to close it or split it.
  assert.match(delivered[0].text, /mira si avanza/);
  assert.doesNotMatch(delivered[0].text, /que cierre con lo que tenga|tareas más pequeñas/);
  assert.match(delivered[0].text, /<relevo:urgente para="Ejecutor 1">/);
  for (let i = 0; i < 49; i++) teams.onModelCall(E, 200_000);
  assert.equal(delivered.length, 1, 'once until it doubles');
  teams.onModelCall(E, 200_000);
  assert.equal(delivered.length, 2);
  assert.match(delivered[1].text, /va por 20,0 M tokens en 100 llamadas/);
  // The orchestrator has no task: nothing is added to one, and nobody is warned.
  teams.onModelCall(L, 50_000_000);
  assert.equal(lead.spend, undefined);
  assert.equal(delivered.length, 2);
  // A new task starts from zero.
  exec.taskId = 2;
  teams.onModelCall(E, 1_000);
  assert.deepEqual([exec.spend.task, exec.spend.tokens, exec.spend.calls], [2, 1_000, 1]);
  assert.equal(TASK_SPEND_WARN_EXECUTOR, 10_000_000);
});

test('a researcher has no builds to pay for: the orchestrator hears at 5 M', () => {
  const { teams, delivered, E, exec } = stand();
  exec.role = 'researcher';
  exec.taskId = 1;
  for (let i = 0; i < 24; i++) teams.onModelCall(E, 200_000);
  assert.equal(delivered.length, 0);
  teams.onModelCall(E, 200_000);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].text, /va por 5,0 M tokens en 25 llamadas/);
  assert.equal(TASK_SPEND_WARN, 5_000_000);
});

test("an agent that compacts twice in one task: the orchestrator hears at once, whatever the task has cost", () => {
  const { teams, team, delivered, L, E, lead, exec } = stand();
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'diagnostica el cuelgue del modo asíncrono' });
  delivered.length = 0;
  for (let i = 0; i < 12; i++) teams.onModelCall(E, 120_000);
  teams.onSelfCompact(E);
  assert.equal(delivered.length, 0, 'once is ordinary');
  teams.onSelfCompact(E);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].to, 'Orquestador');
  assert.equal(delivered[0].from.label, 'vigilante');
  assert.match(delivered[0].text, /Ejecutor 1 ha compactado su contexto 2 veces en la tarea T1 \(va por 1,4 M tokens en 12 llamadas al modelo\)/);
  assert.match(delivered[0].text, /lee ficheros o logs enteros/);
  // Reading less comes first; the task is cut only if it doesn't move on.
  assert.match(delivered[0].text, /que lea solo por rangos y resúmenes, y que siga\. Solo si no avanza, que pare/);
  assert.match(delivered[0].text, /<relevo:urgente para="Ejecutor 1">/);
  teams.onSelfCompact(E);
  assert.equal(delivered.length, 1, 'once until it doubles');
  teams.onSelfCompact(E);
  assert.equal(delivered.length, 2);
  assert.match(delivered[1].text, /4 veces en la tarea T1/);
  // The orchestrator's own compactions count nothing; nor a paused team's.
  teams.onSelfCompact(L);
  assert.equal(lead.spend, undefined);
  // A new task starts from zero, with no cost to say before its first call.
  exec.taskId = 2;
  teams.onSelfCompact(E);
  team.status = 'paused';
  teams.onSelfCompact(E);
  assert.equal(delivered.length, 2, 'a paused team hears nothing');
  team.status = 'active';
  assert.deepEqual([exec.spend.task, exec.spend.compactions, exec.spend.tokens], [2, 2, 0]);
  exec.spend.compactWarnAt = TASK_COMPACT_WARN;
  teams.onSelfCompact(E);
  assert.match(delivered[2].text, /3 veces en la tarea T2\. Suele ser/, 'no cost before its first call');
  assert.equal(TASK_COMPACT_WARN, 2);
});

test('the report of a task says what it cost', () => {
  const { teams, team, delivered, E, lead, exec } = stand();
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'construye la B y pásale las comprobaciones' });
  delivered.length = 0;
  for (let i = 0; i < 37; i++) teams.onModelCall(E, 41_000);
  const report = 'ESTADO: hecho (T1)\nB construida; check_nro y banco PC PASS.';
  teams.onTurnFinished(E, { text: report, messages: [report] });
  const toLead = delivered.find((d) => d.to === 'Orquestador');
  assert.ok(toLead, 'the report reaches the orchestrator');
  assert.match(toLead.text, /\(Tarea T1: hecha, a la espera de que la compruebes y la cierres con <relevo:cerrar tarea="1">\. Ha costado 1,5 M tokens en 37 llamadas al modelo\.\)/);
  assert.equal(exec.spend.task, 1);
  assert.equal(tokensShort(850_000), '850 k');
});

test('what a task cost comes with the part read from cache apart, in the warning, the compactions and the report', () => {
  const { teams, team, delivered, E, lead, exec } = stand();
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'implementa el arreglo de la marca de generación' });
  delivered.length = 0;
  for (let i = 0; i < 50; i++) teams.onModelCall(E, 200_000, 182_000);
  assert.match(delivered[0].text, /va por 10,0 M tokens en 50 llamadas al modelo: 9,1 M leídos de caché y 900 k nuevos \(unos 200 k por llamada/);
  teams.onSelfCompact(E); teams.onSelfCompact(E);
  assert.match(delivered[1].text, /\(va por 10,0 M tokens en 50 llamadas al modelo: 9,1 M leídos de caché y 900 k nuevos\)/);
  const report = 'ESTADO: hecho (T1)\nArreglado.';
  teams.onTurnFinished(E, { text: report, messages: [report] });
  assert.match(delivered.at(-1).text, /Ha costado 10,0 M tokens en 50 llamadas al modelo: 9,1 M leídos de caché y 900 k nuevos\.\)/);
  // An agent that doesn't say it, and a task begun before Relevo counted it: only the total, never a wrong split.
  exec.taskId = 2;
  teams.onModelCall(E, 1_000_000, 900_000);
  teams.onModelCall(E, 1_000_000);
  teams.onModelCall(E, 1_000_000, 900_000);
  assert.deepEqual([exec.spend.tokens, exec.spend.cached], [3_000_000, undefined]);
  assert.equal(spendShort(exec.spend), '3,0 M tokens en 3 llamadas al modelo');
  exec.spend = { task: 2, tokens: 4_000_000, calls: 20, warnAt: 10_000_000 };
  teams.onModelCall(E, 1_000_000, 900_000);
  assert.equal(spendShort(exec.spend), '5,0 M tokens en 21 llamadas al modelo');
});

test("the orchestrator's calls add up in the day's figure, with the rest of the team's, and warn nobody", () => {
  const { teams, team, delivered, L, E, lead } = stand();
  teams.host._spendToday = (t) => (t.id === 'L' ? { tokens: 300_000, cached: 200_000, cost: 0.4, estimated: true } : undefined);
  for (let i = 0; i < 100; i++) teams.onModelCall(L, 200_000, 190_000);
  teams.onModelCall(E, 50_000, 10_000); // no task on the board: still the team's
  assert.equal(delivered.length, 0);
  // More than what its turns said (turns that were stopped never say their total).
  assert.deepEqual(teams.todayOf(lead), { tokens: 20_000_000, cached: 19_000_000, calls: 100, cost: 0.4, estimated: true });
  assert.equal(teams.spendToday(team).tokens, 20_050_000);
  assert.match(teams.dailySummary(team), /Orquestador 20000k tokens \(19000k de ellos de caché, 100 llamadas al modelo, ≈ 0\.40 USD\) · Ejecutor 1 50k tokens \(10k de ellos de caché, 1 llamada al modelo\)/);
  // The turns said more (Relevo was updated in the middle of the day): theirs.
  teams.host._spendToday = () => ({ tokens: 90_000_000, cost: 1 });
  assert.deepEqual(teams.todayOf(lead), { tokens: 90_000_000, cost: 1 });
  // Another day starts from zero.
  lead.daySpend.day = 'Mon Jan 01 2024';
  teams.onModelCall(L, 10, 4);
  assert.deepEqual([lead.daySpend.tokens, lead.daySpend.cached, lead.daySpend.calls], [10, 4, 1]);
});

test('each agent says how much of a model call came from its prompt cache', () => {
  const calls = (s) => { const got = []; s.on('context', (used, window, call, cached) => got.push([used, call, cached])); return got; };
  const claude = new ClaudeSession({ bin: 'claude', cwd: '/tmp', env: {} });
  const a = calls(claude);
  claude._line(JSON.stringify({ type: 'assistant', message: { id: 'm1', usage: { input_tokens: 10, cache_read_input_tokens: 90_000, output_tokens: 500 }, content: [] } }));
  assert.deepEqual(a, [[90_510, true, 90_000]]);
  const agy = new AntigravitySession({ bin: 'agy', cwd: '/tmp', env: {}, mode: 'full' });
  const b = calls(agy);
  agy.streamed = new Set();
  agy._step({ step_type: 'agent_response', state: 'DONE', step_index: 1, usage: { input_tokens: 2_000, cache_read_tokens: 80_000, output_tokens: 300 } });
  assert.deepEqual(b, [[82_300, true, 80_000]]);
  const codex = new CodexSession({ bin: 'codex', cwd: '/tmp', env: {} });
  const c = calls(codex);
  codex._notification('thread/tokenUsage/updated', { tokenUsage: { total: { inputTokens: 50_000, cachedInputTokens: 45_000, outputTokens: 100 }, last: { inputTokens: 50_000, cachedInputTokens: 45_000, outputTokens: 100 } } });
  assert.deepEqual(c, [[50_100, true, 45_000]], "Codex's input takes in its cached part");
});

test("an ACP agent's cached share is of the turn's total, so Usage doesn't count more cache than there was", async () => {
  const share = async (usage) => {
    const s = new ACPSession({ bin: 'x', args: [], cwd: '/tmp', env: {} });
    s.rpc = { request: async () => ({ result: { usage } }) };
    let got; s.on('tokens', (u) => { got = u; });
    await s._prompt('hola');
    return got;
  };
  // Its input leaves the cached part out: over the input the share was 9, nine times the turn's tokens.
  const u = await share({ totalTokens: 100_000, inputTokens: 10_000, cachedReadTokens: 90_000, outputTokens: 0 });
  assert.deepEqual(u, { tokens: 100_000, cacheShare: 0.9, cost: null });
  assert.equal((await share({ totalTokens: 10_000, inputTokens: 8_000, cachedReadTokens: 6_000, outputTokens: 2_000 })).cacheShare, 0.6, 'and where the input takes it in');
  assert.equal((await share({ inputTokens: 1_000, cachedReadTokens: 9_000, outputTokens: 0 })).cacheShare, 1, 'never past the whole');
  assert.equal((await share({ totalTokens: 100, inputTokens: 90, outputTokens: 10 })).cacheShare, null, "it doesn't say");
  const report = usageReport([{ id: 'T', items: [{ date: Date.now() / 1000, usage: u }] }], new Map());
  assert.equal(Math.round(report.total.cacheTokens), 90_000);
});

test("the watchdog leaves alone an orchestrator that asked you for something once the work ran out", () => {
  const delivered = [];
  // TORRE, 9-dic: the uploader reported at 200, the orchestrator asked you to test the batch (P100) and said it
  // waits, without a question mark; at 1,200 the watchdog woke it to say so again.
  const L = { id: 'L', title: 'Orquestador', queued: [], items: [{ kind: 'assistant', text: 'Esperando a que el usuario pruebe la tanda.', date: 205 }] };
  const E = { id: 'E', title: 'Ejecutor 4', queued: [], items: [{ kind: 'user', text: 'sube', date: 101 }, { kind: 'assistant', text: 'ESTADO: hecho (T9)\nSubida.', date: 200 }] };
  const teams = Object.create(Teams.prototype);
  teams.host = { threads: new Map([['L', L], ['E', E]]), _rt: () => ({ isRunning: false, approvals: new Map(), backgroundTasks: [] }), _append() {}, _changed() {}, _uuid: () => 'u', log() {}, _broadcastSnapshot() {} };
  teams._attention = () => {};
  const team = { status: 'active', auto: 0, held: [], asks: [{ id: 100, text: 'Prueba la tanda', by: 'Orquestador', at: 203, state: 'abierta' }], members: [{ threadId: 'L', role: 'orchestrator', name: 'Orquestador' }, { threadId: 'E', role: 'executor', name: 'Ejecutor 4' }] };
  teams._deliver = (tm, m, text) => { delivered.push(text); return 'sent'; };
  Object.defineProperty(teams, 'list', { value: [team] });
  teams.watchIdle(205 + 1000);
  assert.equal(delivered.length, 0, 'waiting for you, not stuck');
  // An ask left open from before the last work doesn't keep a stopped team quiet.
  E.items.push({ kind: 'user', text: 'otra', date: 300 }, { kind: 'assistant', text: 'ESTADO: hecho (T10)\nHecho.', date: 400 });
  teams.watchIdle(400 + 1000);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0], /lleva 17 min parado/);
});

test("a member's command that goes 10 min without ending or saying anything: the orchestrator hears once, with the command", () => {
  const { teams, team, delivered, L, E, lead } = stand();
  teams._order(team, lead, { type: 'tarea', to: 'Ejecutor 1', body: 'escribe el lanzador de tandas' });
  delivered.length = 0;
  const rt = new Map([['L', { isRunning: true, approvals: new Map() }], ['E', { isRunning: true, approvals: new Map(), turnUserItem: 'u1', lastOutputAt: 1010 }]]);
  teams.host._rt = (t) => rt.get(t.id);
  E.items.push({ id: 'u1', kind: 'user', text: 'Subtarea 1 del lanzador', date: 1000 },
    { id: 'c1', kind: 'tool', toolName: 'run_command', title: 'Get-ChildItem -Recurse V:/masseffect -Filter *.nro', toolState: 'running', date: 1010 });
  teams.watchCommands(1010 + TOOL_STALL - 1);
  assert.equal(delivered.length, 0, 'not yet');
  teams.watchCommands(1010 + TOOL_STALL + 5);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].to, 'Orquestador');
  assert.equal(delivered[0].from.label, 'vigilante');
  assert.match(delivered[0].text, /Ejecutor 1 lleva 10 min en la tarea T1 en un comando que no termina ni dice nada: «Get-ChildItem -Recurse V:\/masseffect -Filter \*\.nro»/);
  assert.match(delivered[0].text, /<relevo:urgente para="Ejecutor 1">/);
  teams.watchCommands(1010 + 3 * TOOL_STALL);
  assert.equal(delivered.length, 1, 'once per command');
  // The next command that hangs is told again.
  E.items.at(-1).toolState = 'failed';
  E.items.push({ id: 'c2', kind: 'tool', toolName: 'run_command', title: 'wsl -d Ubuntu -- make', toolState: 'running', date: 5000 });
  rt.get('E').lastOutputAt = 5000;
  teams.watchCommands(5000 + TOOL_STALL);
  assert.equal(delivered.length, 2);
  assert.match(delivered[1].text, /«wsl -d Ubuntu -- make»/);
  // Not while it asks for a permission (that has a rule of its own), nor when the command said something lately.
  E.items.push({ id: 'c3', kind: 'tool', toolName: 'run_command', title: 'git push', toolState: 'running', date: 9000 });
  rt.get('E').approvals = new Map([['p', {}]]);
  teams.watchCommands(9000 + 2 * TOOL_STALL);
  rt.get('E').approvals = new Map();
  rt.get('E').lastOutputAt = 9000 + 2 * TOOL_STALL - 10;
  teams.watchCommands(9000 + 2 * TOOL_STALL);
  assert.equal(delivered.length, 2);
  // Nor the orchestrator's own commands, nor a member whose turn isn't running.
  L.items.push({ id: 'c4', kind: 'tool', toolName: 'run_command', title: 'sleep 900', toolState: 'running', date: 1 });
  rt.get('E').isRunning = false;
  teams.watchCommands(9000 + 10 * TOOL_STALL);
  assert.equal(delivered.length, 2);
  assert.equal(TOOL_STALL, 600);
});

