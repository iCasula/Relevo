// The macOS installer (deploy/install-mac.sh): the real script and the real host with the echo agent, in a home of
// their own, with a stand-in `launchctl` that starts and stops the service. Nothing of this machine is touched.

import './spanish.mjs';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const skip = process.platform === 'win32';
const SCRIPT = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'deploy', 'install-mac.sh');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-mac-'));
const home = path.join(dir, 'home');
const stubs = path.join(dir, 'stubs');
// A folder that breaks careless quoting, in the shell and in the plist.
const base = path.join(home, "Ana's host & more");
const plist = path.join(home, 'Library', 'LaunchAgents', 'app.relevo.host.plist');
const link = path.join(home, '.local', 'bin', 'relevo-host');
const port = 41000 + Math.floor(Math.random() * 8000);
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(stubs);
const stub = (name, body) => fs.writeFileSync(path.join(stubs, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
stub('defaults', `printf '(\\n    "en-GB"\\n)\\n'`);
stub('scutil', 'echo "Ana\'s Mac"');
stub('launchctl', `
pid="$STAND/pid"
up() { [ -f "$pid" ] && kill -0 "$(cat "$pid")" 2>/dev/null; }
echo "$1" >> "$STAND/launchctl.log"
case "$1 $2" in
  print\\ gui/*/*) up ;;
  bootstrap*) RELEVO_FAKE_AGENT=1 RELEVO_SUPERVISE=1 "${process.execPath}" "$STAND_BASE/app/relevo-host.mjs" serve >/dev/null 2>&1 & echo $! > "$pid" ;;
  bootout*) up && kill "$(cat "$pid")" ;;
esac`);

const env = { PATH: [stubs, path.dirname(process.execPath), '/var/folders/xx/T/fnm_multishells/1/bin', '/opt/my tools/bin', '/usr/bin', '/bin'].join(':'), HOME: home, STAND: dir, STAND_BASE: base };
const run = (...args) => {
  const r = spawnSync('/bin/sh', [SCRIPT, ...args], { env, cwd: home, encoding: 'utf8', timeout: 60_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const unescape = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const strings = () => [...fs.readFileSync(plist, 'utf8').matchAll(/<string>(.*?)<\/string>/g)].map((m) => unescape(m[1]));
const settings = () => Object.fromEntries(fs.readFileSync(path.join(base, 'host.env'), 'utf8').trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const answers = (p) => new Promise((resolve) => { const s = net.connect(p, '127.0.0.1'); s.on('connect', () => { s.destroy(); resolve(true); }); s.on('error', () => resolve(false)); });

after(() => {
  if (!skip) run('--uninstall');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('it installs the host as a service, keeps your settings when run again, and goes away without the data', { skip }, async () => {
  const first = run('--base', base, '--projects', 'Code', '--port', String(port));
  assert.equal(first.code, 0, first.err + first.out);
  const link1 = first.out.trim().split('\n').at(-1);
  assert.match(link1, /^relevocompanion:\/\/pair\?/);
  assert.match(first.out, /is running on this Mac, on port/);
  assert.ok(await answers(port), 'the service answers');
  const s = settings();
  assert.equal(s.RELEVO_HOST_DATA, path.join(base, 'data'));
  assert.ok(path.isAbsolute(s.RELEVO_PROJECTS), 'a relative folder, made absolute');
  assert.equal(fs.realpathSync(s.RELEVO_PROJECTS), fs.realpathSync(path.join(home, 'Code')));
  assert.equal(s.RELEVO_HOST_NAME, "Ana's Mac");

  // The service finds what the terminal finds, without folders that go away with the terminal.
  const values = strings();
  assert.ok(values.includes(path.join(base, 'app', 'relevo-host.mjs')) && values.includes(base), 'the program and its folder, as they are');
  const PATH = values.find((v) => v.includes('/opt/my tools/bin')).split(':');
  assert.ok(!PATH.some((p) => /fnm_multishells/.test(p)), PATH.join(':'));
  for (const p of ['/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.local', 'bin')]) assert.ok(PATH.includes(p), p);
  assert.equal(new Set(PATH).size, PATH.length, 'each folder once');

  // The command in ~/.local/bin.
  const pair = spawnSync(link, ['pair'], { env, encoding: 'utf8' });
  assert.equal(pair.stdout.trim(), link1);

  // Again, with nothing said: the same folder, the settings you changed and the same pairing.
  fs.writeFileSync(path.join(base, 'host.env'), fs.readFileSync(path.join(base, 'host.env'), 'utf8').replace('RELEVO_MAX_AGENTS=2', 'RELEVO_MAX_AGENTS=4'));
  const pid = fs.readFileSync(path.join(dir, 'pid'), 'utf8');
  const again = run();
  assert.equal(again.code, 0, again.err + again.out);
  assert.equal(settings().RELEVO_MAX_AGENTS, '4');
  assert.equal(again.out.trim().split('\n').at(-1), link1);
  assert.notEqual(fs.readFileSync(path.join(dir, 'pid'), 'utf8'), pid, 'the service starts again with the new program');
  assert.ok(!fs.existsSync(path.join(home, '.relevo')), 'no second install in the default folder');

  const gone = run('--uninstall');
  assert.equal(gone.code, 0, gone.err);
  assert.ok(!fs.existsSync(plist) && !fs.lstatSync(link, { throwIfNoEntry: false }));
  assert.ok(fs.existsSync(path.join(base, 'data', 'state.json')), 'the data stays');
  assert.equal(await answers(port), false);
});

test("it doesn't install over a port that something else uses", { skip }, async () => {
  const other = net.createServer().listen(0, '127.0.0.1');
  await new Promise((r) => other.on('listening', r));
  const taken = other.address().port;
  // The system accepts the connection even while spawnSync blocks this process.
  const r = run('--base', path.join(home, 'other'), '--port', String(taken));
  other.close();
  assert.equal(r.code, 1);
  assert.match(r.err, new RegExp(`using port ${taken}`));
  assert.ok(!fs.existsSync(path.join(home, 'other')) && !fs.existsSync(plist), 'nothing is left behind');
});
