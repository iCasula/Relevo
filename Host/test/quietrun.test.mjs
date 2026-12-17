// A command the orchestrator asks to hear of only if it fails (<relevo:ejecutar avisa="si falla">), on the whole host
// with the echo agent: the result of one that went well starts no turn, lives through a restart of the host, and goes
// with the orchestrator's next message; a failure still starts a turn at once.

import './spanish.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { connectCompanion } from '../lib/transport.mjs';
import { parsePairingLink, Client } from '../ui/state.mjs';

const SCRIPT = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'relevo-host.mjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-quiet-'));
const port = 41000 + Math.floor(Math.random() * 8000);
const env = {
  ...process.env, RELEVO_HOST_DATA: path.join(dir, 'data'), RELEVO_PROJECTS: path.join(dir, 'projects'), RELEVO_PORT: String(port),
  RELEVO_FAKE_AGENT: '1', RELEVO_SUPERVISE: '0', RELEVO_ENV_FILE: path.join(dir, 'none.env'),
};
let service, peer, snapshot, n = 0;
const replies = new Map();
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, check, timeout = 20_000) {
  for (const end = Date.now() + timeout; Date.now() < end; await wait(50)) { const v = check(); if (v) return v; }
  throw new Error(`timed out: ${what}`);
}
const stored = () => JSON.parse(fs.readFileSync(path.join(dir, 'data', 'state.json'), 'utf8'));
const teamOf = () => stored().teams[0];
const items = (id) => { for (const at of fs.readdirSync(path.join(dir, 'data'), { recursive: true })) if (String(at).endsWith(`${id}.json`)) return JSON.parse(fs.readFileSync(path.join(dir, 'data', String(at)), 'utf8')).items; return []; };

async function start() {
  service = spawn(process.execPath, [SCRIPT, 'serve'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  for (const s of [service.stdout, service.stderr]) s.on('data', (d) => { out += d; });
  await until(`the host starts\n${out}`, () => out.includes('listening on'));
  const info = parsePairingLink(execFileSync(process.execPath, [SCRIPT, 'pair'], { env }).toString().trim());
  peer = await connectCompanion({ host: '127.0.0.1', port, serverId: info.serverId, secret: Buffer.from(info.key, 'base64url') });
  peer.on('message', (data) => { const m = JSON.parse(data.toString('utf8')); if (m.snapshot) snapshot = m.snapshot._0; if (m.reply) replies.set(m.reply.requestId, m.reply); });
  peer.send(Client.hello('Test'));
  await until('the snapshot', () => snapshot);
}
async function stop() {
  peer?.close(); peer = null;
  const gone = new Promise((r) => service.once('exit', r));
  service.kill();
  await gone;
}
after(async () => { await stop().catch(() => {}); fs.rmSync(dir, { recursive: true, force: true }); });

test('a run that went well waits, through a restart, for the next message; one that fails comes at once', async () => {
  fs.mkdirSync(path.join(dir, 'projects', 'demo'), { recursive: true });
  await start();
  const claude = snapshot.accounts.find((a) => a.kind === 'claude'), codex = snapshot.accounts.find((a) => a.kind === 'codex');
  peer.send({ createTeam: { requestId: 'A', team: { projectId: snapshot.projects.find((p) => p.name === 'demo').id, goal: 'Publicar la web', orchestrator: { accountId: claude.id }, executors: [{ accountId: codex.id }] } } });
  const lead = (await until('the team', () => replies.get('A'))).threadId;
  const turns = () => items(lead).filter((i) => i.kind === 'user').length;
  const replied = () => items(lead).filter((i) => i.kind === 'assistant' && i.usage).length;
  await until('its first turn', () => replied() === 1);

  // The echo agent repeats the message, so the orchestrator «gives» the order.
  peer.send(Client.send(lead, '<relevo:ejecutar avisa="si falla">echo todo-en-orden</relevo:ejecutar>'));
  const kept = await until('the result is kept', () => teamOf().runsKept?.[0]);
  assert.match(kept.text, /el comando ha ido bien[\s\S]*todo-en-orden/);
  await until('the order\'s turn on disk', () => replied() === 2);
  await wait(2500);
  assert.equal(turns(), 2, 'no turn started for it');
  assert.deepEqual(teamOf().runsOpen, []);

  await stop();
  snapshot = null;
  await start();
  assert.equal(teamOf().runsKept.length, 1, 'still kept after the restart');
  await wait(3500); // what the host does on its own after a restart
  assert.equal(turns(), 2, 'nor does the restart start one');

  peer.send(Client.send(lead, '¿cómo vamos?'));
  const answer = await until('its answer', () => items(lead).filter((i) => i.kind === 'assistant' && i.usage)[2]);
  assert.match(answer.text, /esta ejecución que pediste con avisa="si falla" ha ido bien[\s\S]*Ejecución n\.º 1[\s\S]*todo-en-orden[\s\S]*¿cómo vamos\?/);
  await until('no longer kept', () => teamOf().runsKept.length === 0);
  peer.send(Client.send(lead, '¿y ahora?'));
  assert.doesNotMatch((await until('the next answer', () => items(lead).filter((i) => i.kind === 'assistant' && i.usage)[3])).text, /Ejecución n\.º 1/, 'once');

  peer.send(Client.send(lead, '<relevo:ejecutar avisa="si falla">echo roto; exit 3</relevo:ejecutar>'));
  await until('the failure starts a turn', () => items(lead).some((i) => i.kind === 'user' && i.from?.label === 'ejecución' && /FALLA con código 3/.test(i.text)));
});
