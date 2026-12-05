// agy gets the message on stdin, whatever its length: as an argument, a long one doesn't fit a Windows command line.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AntigravitySession, parseModels, fixedEffort } from '../lib/antigravity.mjs';

test('a 60k-character message reaches agy whole on stdin, not in its arguments', { skip: process.platform === 'win32' }, async () => {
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

