// agy gets the message on stdin, whatever its length: as an argument, a long one doesn't fit a Windows command line.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AntigravitySession, stepTitle, parseModels, fixedEffort, antigravityEnv, AGY_COMPACT_AT, ensureLeanAgent, leanAgentText, LEAN_AGENT,
  ensureFullAccessSettings, FULL_ACCESS_SETTINGS } from '../lib/antigravity.mjs';

// What agy 1.5 printed for three turns of one conversation and one after a restart (ids and text changed):
// a model call's usage on its agent_response step, the conversation's running totals on the result, and the
// prompt cache in neither input_tokens nor total_tokens.
const usage = (input, cache, output, thinking = 0) => ({ input_tokens: input, output_tokens: output, thinking_tokens: thinking, cache_read_tokens: cache, total_tokens: input + output });
const call = (i, u, conversation = 'c1') => ({ event: 'step_update', step_update: { conversation_id: conversation, step_index: i, state: 'DONE', step_type: 'agent_response', usage: u } });
const result = (u) => ({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: 'ok', usage: u } });
const TURNS = [
  [{ event: 'init', conversation_id: 'c1' }, call(3, usage(9981, 0, 32, 30)), result(usage(9981, 0, 32, 30))],
  [call(6, usage(2291, 7932, 23, 21)), result(usage(12272, 7932, 55, 51))],
  // Two model calls around two tools, and a subagent's call, which has a conversation of its own.
  [call(9, usage(2309, 8174, 272, 167)), call(10, usage(50_000, 0, 10), 'sub'), call(12, usage(2390, 8434, 130, 59)), result(usage(16971, 24540, 457, 277))],
  // Resumed after a restart: no earlier result in this process, so the turn is its model calls added up.
  [call(15, usage(2400, 8600, 100)), result(usage(19371, 33140, 557))],
  // An older agy, resumed, with no usage on its steps: that first result only sets the baseline.
  [result(usage(21000, 42000, 600))],
];

test('Antigravity: a turn counts what the model read from its prompt cache, and each model call says the context', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-agy-'));
  const turnsFile = path.join(dir, 'turns.json');
  const counter = path.join(dir, 'n');
  fs.writeFileSync(turnsFile, JSON.stringify(TURNS));
  fs.writeFileSync(counter, '0');
  const bin = path.join(dir, 'agy');
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
process.stdin.resume();
process.stdin.on('end', () => {
  const n = Number(fs.readFileSync(${JSON.stringify(counter)}, 'utf8'));
  fs.writeFileSync(${JSON.stringify(counter)}, String(n + 1));
  for (const e of JSON.parse(fs.readFileSync(${JSON.stringify(turnsFile)}, 'utf8'))[n]) console.log(JSON.stringify(e));
});
`, { mode: 0o755 });
  const turn = async (s) => {
    const got = { tokens: [], context: [] };
    const onTokens = (u) => got.tokens.push(u);
    const onContext = (used, window) => got.context.push([used, window]);
    s.on('tokens', onTokens); s.on('context', onContext);
    const done = new Promise((resolve) => s.once('turnFinished', resolve));
    s.send('hola');
    await done;
    s.off('tokens', onTokens); s.off('context', onContext);
    return got;
  };
  const s = new AntigravitySession({ bin, cwd: dir, env: process.env, model: 'gemini-4-hydrogen-medium', mode: 'full' });
  let got = await turn(s);
  assert.deepEqual(got.tokens, [{ tokens: 10013, cacheShare: 0, cost: null, conversationTotal: 10013 }]);
  assert.deepEqual(got.context, [[10013, null]]);
  got = await turn(s);
  // 2,291 new tokens and 7,932 reread from the cache: 10,246, not the 2,314 total_tokens says.
  assert.equal(got.tokens[0].tokens, 2291 + 7932 + 23);
  assert.equal(got.tokens[0].cacheShare, 7932 / (2291 + 7932 + 23));
  assert.deepEqual(got.context, [[2291 + 7932 + 23, null]]);
  got = await turn(s);
  assert.equal(got.tokens[0].tokens, (2309 + 8174 + 272) + (2390 + 8434 + 130), 'both model calls, the subagent apart');
  assert.deepEqual(got.context.map((c) => c[0]), [2309 + 8174 + 272, 2390 + 8434 + 130], 'not the subagent\'s');

  const resumed = new AntigravitySession({ bin, cwd: dir, env: process.env, model: 'gemini-4-hydrogen-medium', mode: 'full', resumeId: 'c1' });
  got = await turn(resumed);
  assert.equal(got.tokens[0].tokens, 2400 + 8600 + 100);
  assert.equal(got.tokens[0].conversationTotal, 19371 + 33140 + 557);
  const older = new AntigravitySession({ bin, cwd: dir, env: process.env, model: 'gemini-4-hydrogen-medium', mode: 'full', resumeId: 'c1' });
  got = await turn(older);
  assert.deepEqual(got.tokens, [], 'nothing to tell this turn from the ones before');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('agy compacts a conversation at 200 k tokens unless the host sets its own threshold', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-agy-home-'));
  assert.equal(AGY_COMPACT_AT, '200K');
  assert.equal(antigravityEnv({ PATH: '/usr/bin' }, home, false).AGY_CLI_AUTO_COMPACT_OVERRIDE, '200K');
  assert.equal(antigravityEnv({ PATH: '/usr/bin' }, home, true).AGY_CLI_AUTO_COMPACT_OVERRIDE, '200K');
  assert.equal(antigravityEnv({ PATH: '/usr/bin', AGY_CLI_AUTO_COMPACT_OVERRIDE: '120K' }, home, false).AGY_CLI_AUTO_COMPACT_OVERRIDE, '120K');
  fs.rmSync(home, { recursive: true, force: true });
});

test('agy reads a message that starts with a slash as text, runs as Relevo\'s agent unless it refuses it, and compacts on request', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-agy-'));
  const log = path.join(dir, 'runs.jsonl');
  // A stand-in agy: writes down each run's arguments and message. With REFUSE_AGENT set it fails like agy 1.5 does
  // when an agent names a tool it doesn't have; /compact gives a checkpoint, as the real one does.
  const bin = path.join(dir, 'agy');
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const args = process.argv.slice(2);
  const message = JSON.parse(input.trim()).message.content;
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, message }) + '\\n');
  if (process.env.REFUSE_AGENT && args.includes('--agent')) {
    process.stderr.write('Error: failed to construct executor: failed to resolve components: unknown component: tool "browser_click" not found in registry\\n');
    process.exit(1);
  }
  // With COMPACT_AS_TEXT it hands /compact to the model, as an agy seen on Windows did: an answer, no checkpoint.
  if (message === '/compact' && process.env.COMPACT_AS_TEXT) console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'c1', step_index: 1, state: 'DONE', step_type: 'agent_response', text: 'No puedo ejecutar /compact.' } }));
  else if (message === '/compact') console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'c1', step_index: 4, state: 'DONE', step_type: 'checkpoint' } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: message === '/compact' ? '' : 'ok' } }));
});
`, { mode: 0o755 });
  const runs = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  // Runs one turn and gives back the notices it brought.
  const turn = async (s, start) => {
    const notices = [];
    const onNotice = (n) => notices.push(n);
    s.on('notice', onNotice);
    const done = new Promise((resolve) => s.once('turnFinished', resolve));
    start();
    await done;
    s.off('notice', onNotice);
    return notices;
  };

  const s = new AntigravitySession({ bin, cwd: dir, env: process.env, model: 'gemini-4-neon-medium', mode: 'full', agent: 'relevo' });
  await turn(s, () => s.send('/usage es lo que mira el usuario'));
  let [run] = runs();
  assert.equal(run.message, '/usage es lo que mira el usuario');
  assert.ok(run.args.includes('--disable-slash-commands'), 'a message that starts with a slash is not a command');
  assert.deepEqual(run.args.slice(run.args.indexOf('--agent'), run.args.indexOf('--agent') + 2), ['--agent', 'relevo']);

  const compacted = [];
  s.on('compacted', (c) => compacted.push(c));
  const notices = await turn(s, () => s.compact());
  run = runs()[1];
  assert.equal(run.message, '/compact');
  assert.ok(!run.args.includes('--disable-slash-commands'), 'its own /compact goes as a command');
  assert.deepEqual(compacted, [{ ok: true }]);
  assert.deepEqual(notices, [], 'a compaction it asked for is not news');

  // An agy that answers /compact instead of running it compacted nothing, whatever the turn says.
  const asText = new AntigravitySession({ bin, cwd: dir, env: { ...process.env, COMPACT_AS_TEXT: '1' }, model: 'gemini-4-neon-medium', mode: 'full', agent: 'relevo' });
  const said = [];
  asText.on('compacted', (c) => said.push(c));
  await turn(asText, () => asText.compact());
  assert.deepEqual(said, [{ ok: false, asText: true }]);

  // A newer agy that doesn't build the agent: the same turn again with agy's own, once, and a notice.
  fs.rmSync(log);
  const refusing = new AntigravitySession({ bin, cwd: dir, env: { ...process.env, REFUSE_AGENT: '1' }, model: 'gemini-4-neon-medium', mode: 'full', agent: 'relevo' });
  const failures = [];
  refusing.on('failure', (f) => failures.push(f));
  const texts = [];
  refusing.on('textFinal', (_, text) => texts.push(text));
  const refused = await turn(refusing, () => refusing.send('hola'));
  const [first, second] = runs();
  assert.ok(first.args.includes('--agent'));
  assert.ok(!second.args.includes('--agent'), 'it goes on without Relevo\'s agent');
  assert.equal(second.message, 'hola');
  assert.deepEqual(texts, ['ok']);
  assert.deepEqual(failures, []);
  assert.equal(refused.length, 1);
  assert.match(refused[0], /agente de Relevo con menos herramientas \(Error: failed to construct executor.*\): sigue con el suyo/);
  await turn(refusing, () => refusing.send('otra'));
  assert.ok(!runs()[2].args.includes('--agent'), 'and stays without it');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('Relevo\'s agent for agy is written where agy finds the global ones, unless the host asks for all its tools', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-agy-home-'));
  assert.equal(ensureLeanAgent(home, { RELEVO_AGY_ALL_TOOLS: '1' }), null);
  assert.ok(!fs.existsSync(path.join(home, '.gemini')));
  assert.equal(ensureLeanAgent(home, {}), LEAN_AGENT);
  const file = path.join(home, '.gemini', 'config', 'agents', `${LEAN_AGENT}.md`);
  const text = fs.readFileSync(file, 'utf8');
  assert.equal(text, leanAgentText());
  assert.match(text, /^---\nname: relevo\n/);
  assert.match(text, /tools: \[run_command, .*view_file.*\]/);
  assert.ok(!/browser|generate_image/.test(text), 'without the browser and image tools');
  assert.equal(ensureLeanAgent(null, {}), null);
  fs.rmSync(home, { recursive: true, force: true });
});

test('in full access agy runs its commands outside its terminal sandbox, and an agy without that setting goes on in it', { skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-agy-'));
  const log = path.join(dir, 'runs.jsonl');
  // A stand-in agy: writes down each run's arguments and the settings file it got. With REFUSE_SETTINGS it fails as
  // an agy without the flag does.
  const bin = path.join(dir, 'agy');
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  const args = process.argv.slice(2);
  const i = args.indexOf('--settings');
  const settings = i >= 0 ? JSON.parse(fs.readFileSync(args[i + 1], 'utf8')) : null;
  fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, settings }) + '\\n');
  if (process.env.REFUSE_SETTINGS && i >= 0) { process.stderr.write('flag provided but not defined: -settings\\n'); process.exit(2); }
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: 'ok' } }));
});
`, { mode: 0o755 });
  const runs = () => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const turn = async (s, prompt) => {
    const notices = [];
    s.on('notice', (n) => notices.push(n));
    const done = new Promise((resolve) => s.once('turnFinished', resolve));
    s.send(prompt);
    await done;
    return notices;
  };
  const home = path.join(dir, 'home');
  const file = ensureFullAccessSettings(home);
  assert.equal(file, path.join(home, '.gemini', 'config', 'relevo-full-access.json'));
  assert.deepEqual(FULL_ACCESS_SETTINGS, { agentMode: '' }, 'agy\'s Default mode, not Auto');

  // Full access under the guard, as a team's agents run: the settings go with every run.
  const full = new AntigravitySession({ bin, cwd: dir, env: process.env, model: 'gemini-4-hydrogen-medium', mode: 'full', guarded: true, fullAccessSettings: file });
  await turn(full, 'hola');
  assert.deepEqual(runs()[0].settings, { agentMode: '' });
  assert.ok(!runs()[0].args.includes('--dangerously-skip-permissions'), 'the guard still sees what agy denies');
  // Another mode keeps agy's sandbox.
  const edits = new AntigravitySession({ bin, cwd: dir, env: process.env, model: 'gemini-4-hydrogen-medium', mode: 'autoEdit', fullAccessSettings: file });
  await turn(edits, 'hola');
  assert.ok(!runs()[1].args.includes('--settings'));

  // An agy without --settings: the same turn again without it, once, with a notice, and never again after.
  fs.rmSync(log);
  const old = new AntigravitySession({ bin, cwd: dir, env: { ...process.env, REFUSE_SETTINGS: '1' }, model: 'gemini-4-hydrogen-medium', mode: 'full', fullAccessSettings: file });
  const failures = [];
  old.on('failure', (f) => failures.push(f));
  const notices = await turn(old, 'hola');
  const [first, second] = runs();
  assert.ok(first.args.includes('--settings'));
  assert.ok(!second.args.includes('--settings'));
  assert.deepEqual(failures, []);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /no ha aceptado el ajuste que apaga su sandbox de terminal \(flag provided but not defined: -settings\)/);
  await turn(old, 'otra');
  assert.ok(!runs()[2].args.includes('--settings'), 'and stays without it');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a 60k-character message reaches agy whole on stdin, not in its arguments',{ skip: process.platform === 'win32' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-agy-'));
  const seen = path.join(dir, 'seen.json');
  // A stand-in agy: writes down its arguments and what it read, and answers like the real one.
  const bin = path.join(dir, 'agy');
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
let input = '';
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ args: process.argv.slice(2), input }));
  const msg = JSON.parse(input.trim());
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: 'recibido ' + msg.message.content.length } }));
});
`, { mode: 0o755 });
  const s = new AntigravitySession({ bin, cwd: dir, env: process.env, model: 'gemini-4-neon-medium', mode: 'full', resumeId: 'c0' });
  const texts = [];
  s.on('textFinal', (_, text) => texts.push(text));
  const prompt = `${'Traspaso largo. '.repeat(3800)}\n¿Seguimos con «el menú»? "comillas" & | > %PATH%`;
  const done = new Promise((resolve) => s.on('turnFinished', resolve));
  s.send(prompt);
  await done;
  const got = JSON.parse(fs.readFileSync(seen, 'utf8'));
  assert.ok(prompt.length > 60_000);
  assert.ok(!got.args.some((a) => a.includes('Traspaso largo')), 'not in the arguments');
  assert.deepEqual(got.args.slice(got.args.indexOf('--input-format'), got.args.indexOf('--input-format') + 2), ['--input-format', 'stream-json']);
  assert.ok(got.args.includes('--conversation') && got.args.includes('c0'), 'it resumes its conversation');
  assert.deepEqual(JSON.parse(got.input.trim()), { event: 'user', message: { content: prompt } });
  assert.deepEqual(texts, [`recibido ${prompt.length}`]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a model with its level in the id has no efforts to choose, and agy is never asked for another', { skip: process.platform === 'win32' }, async () => {
  // As `agy models` prints them: id, a tab, the name.
  const list = parseModels('gemini-4-neon-high\tGemini 4 Neon (High)\ngemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)\ngemini-pro-orchestrator-neon\tOrchestrator (Neon)\n');
  assert.deepEqual(list, [
    { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)', efforts: null, defaultEffort: 'high' },
    { id: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)', efforts: null, defaultEffort: 'xhigh' },
    { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', efforts: ['low', 'medium', 'high'] },
  ]);
  assert.equal(fixedEffort('default'), null);
  assert.equal(fixedEffort(''), null);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-agy-'));
  const seen = path.join(dir, 'seen.json');
  const bin = path.join(dir, 'agy');
  fs.writeFileSync(bin, `#!${process.execPath}
const fs = require('node:fs');
process.stdin.resume();
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: 'ok' } }));
});
`, { mode: 0o755 });
  const argsFor = async (model, effort) => {
    const s = new AntigravitySession({ bin, cwd: dir, env: process.env, model, effort, mode: 'full' });
    const done = new Promise((resolve) => s.on('turnFinished', resolve));
    s.send('hola');
    await done;
    return JSON.parse(fs.readFileSync(seen, 'utf8'));
  };
  // What broke a team: a task with esfuerzo="medio" for an agent on gemini-4-neon-high.
  const fixed = await argsFor('gemini-4-neon-high', 'medium');
  assert.ok(fixed.includes('gemini-4-neon-high'));
  assert.ok(!fixed.includes('--effort'), 'no --effort with a model that fixes its own');
  const free = await argsFor('gemini-pro-orchestrator-neon', 'medium');
  assert.deepEqual(free.slice(free.indexOf('--effort'), free.indexOf('--effort') + 2), ['--effort', 'medium']);
  fs.rmSync(dir, { recursive: true, force: true });
});


test('Antigravity compacting by itself is a notice and counts for a team task; one Relevo asked for is neither', () => {
  const s = new AntigravitySession({ bin: 'agy', cwd: '/', env: {}, model: 'gemini-4-hydrogen-high', mode: 'full' });
  const events = [];
  for (const e of ['notice', 'selfCompacted']) s.on(e, (x) => events.push([e, x]));
  s._step({ step_index: 7, state: 'DONE', step_type: 'checkpoint' });
  assert.deepEqual(events, [['notice', 'Antigravity ha compactado el contexto'], ['selfCompacted', undefined]]);
  events.length = 0;
  s.compacting = true;
  s._step({ step_index: 8, state: 'DONE', step_type: 'checkpoint' });
  assert.deepEqual(events, []);
});

test("an Antigravity step says its command, search or file: agy names them its own way (CommandLine, Query, AbsolutePath)", () => {
  const s = new AntigravitySession({ bin: 'agy', cwd: '/', env: {}, model: 'gemini-4-hydrogen-high', mode: 'full' });
  const started = [];
  s.on('toolStarted', (key, name, title, input) => started.push({ name, title, input }));
  // As agy sends it: the step running, then done.
  const step = (state) => ({ step_index: 2, state, step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'echo hola-relevo', Cwd: '/tmp' } } });
  s._step(step('ACTIVE'));
  s._step(step('DONE'));
  assert.equal(started[0].title, 'echo hola-relevo', 'the command, not «run_command»');
  assert.equal(started[0].input.command, 'echo hola-relevo', 'it counts as a command, like any agent\'s');
  assert.equal(started[0].input.Cwd, '/tmp', 'the rest of its parameters stay');
  assert.equal(stepTitle({ Query: 'envSetNextLoad', SearchPath: '/opt' }), 'envSetNextLoad');
  assert.equal(stepTitle({ AbsolutePath: '/src/main.c', StartLine: 1 }), '/src/main.c');
  assert.equal(stepTitle({ TargetFile: 'a.c', CodeContent: 'x' }), 'a.c');
  assert.equal(stepTitle({ command: 'make' }), 'make');
  assert.equal(stepTitle({ Action: 'list' }), null, 'none that says it: the tool\'s name');
  assert.equal(stepTitle(null), null);
});

