// The parsers against what the real CLIs print (test/fixtures/cli, recorded byte for byte), not against what we
// remember them printing: a task effort that agy refuses reached a team before any test here knew agy refused it.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AntigravitySession, parseModels, fixedEffort } from '../lib/antigravity.mjs';
import { classify, resetFromText } from '../lib/claude.mjs';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'cli');
const read = (name) => fs.readFileSync(path.join(DIR, name), 'utf8');

test('recorded `agy models`: every model that names its level in the id offers no other', () => {
  const models = parseModels(read('agy-models.txt'));
  assert.ok(models.length >= 4, 'the listing parses');
  for (const m of models) {
    assert.match(m.id, /^[a-z0-9.-]+$/);
    const named = /\((Minimal|Low|Medium|High|XHigh|Max)\)\s*$/.exec(m.name)?.[1]?.toLowerCase() ?? null;
    // The level in the name and the one in the id are the same thing: what agy itself calls the model.
    assert.equal(fixedEffort(m.id), named, m.id);
    if (named) assert.deepEqual([m.efforts, m.defaultEffort], [null, named], m.id);
    else assert.deepEqual(m.efforts, ['low', 'medium', 'high'], m.id);
  }
});

test('recorded refusal: agy rejects --effort on those models, and Relevo never sends it', { skip: process.platform === 'win32' }, async () => {
  const rec = JSON.parse(read('agy-effort-conflict.json'));
  assert.equal(rec.status, 1);
  assert.match(rec.stderr, /conflicts with --effort=medium/);
  const refused = JSON.parse(rec.stdout.trim());
  assert.equal(refused.result.usage.total_tokens, 0, 'refused before any model call');
  // Not a quota or a sign-in problem: nothing relays or signs out because of it.
  assert.equal(classify(refused.result.error), 'other');

  // A stand-in that behaves as the recording says: the recorded refusal when asked for an effort on such a
  // model, a normal answer otherwise.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-agy-rec-'));
  const bin = path.join(dir, 'agy');
  fs.writeFileSync(bin, `#!${process.execPath}
const rec = ${JSON.stringify({ stdout: rec.stdout, stderr: rec.stderr, status: rec.status })};
const args = process.argv.slice(2);
const model = args[args.indexOf('--model') + 1] ?? '';
process.stdin.resume();
process.stdin.on('end', () => {
  if (args.includes('--effort') && /-(minimal|low|medium|high|xhigh|max)$/.test(model)) { process.stdout.write(rec.stdout); process.stderr.write(rec.stderr); process.exit(rec.status); }
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'c1', status: 'SUCCESS', response: 'ok' } }));
});
`, { mode: 0o755 });
  const turn = (model, effort) => new Promise((resolve) => {
    const s = new AntigravitySession({ bin, cwd: dir, env: process.env, model, effort, mode: 'full' });
    const got = { texts: [], failed: null };
    s.on('textFinal', (_, text) => got.texts.push(text));
    s.on('failed', (kind, message) => { got.failed = { kind, message }; });
    s.on('turnFinished', () => resolve(got));
    s.send('di ok');
  });
  // What a team did: a task with esfuerzo="medio" for an agent on a model with its own level.
  const ok = await turn(rec.args[1], 'medium');
  assert.deepEqual(ok.texts, ['ok']);
  assert.equal(ok.failed, null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('recorded quota error: it is a limit, with the time it comes back', () => {
  const line = read('agy-quota.txt').trim();
  assert.equal(classify(line), 'limit');
  const from = Date.UTC(2026, 11, 1, 12, 40, 13);
  assert.equal(resetFromText(line, from), from / 1000 + 3 * 3600 + 41 * 60 + 31);
});
