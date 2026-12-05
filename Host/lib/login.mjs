// Signing in to an agent from a client (the desktop app, the iPhone) instead of a terminal on the host, for
// CLIs that sign in with a device code (Codex): the CLI's login runs here with its output streamed to the
// client, which shows the link to open and the code to type on the provider's own page. Nothing goes the other
// way: no code or credential typed in a client is passed to a CLI. Claude Code signs in only in its own flow in
// a terminal on the host (see `_terminalLogin` in host.mjs).

import { EventEmitter } from 'node:events';
import { spawnCLI, killTree } from './platform.mjs';
import { t } from './i18n.mjs';

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07/g;
const TIMEOUT_MS = 15 * 60_000;

export class LoginSession extends EventEmitter {
  constructor({ bin, args, env, cwd, doneWhen }) {
    super();
    this.output = '';
    this.done = false;
    // No browser to open from a service: the link goes to the client instead.
    this.proc = spawnCLI(bin, args, { env: { ...env, BROWSER: 'none' }, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const onData = (d) => {
      const text = d.toString().replace(ANSI, '').replace(/\r(?!\n)/g, '\n');
      this.output = (this.output + text).slice(-16_000);
      this.emit('output', text);
    };
    this.proc.stdout.on('data', onData);
    this.proc.stderr.on('data', onData);
    this.proc.on('error', (e) => this._finish(false, e.message));
    this.proc.on('exit', (code) => this._finish(code === 0, code === 0 ? null : t('The sign-in ended with code {code}', { code })));
    this.timer = setTimeout(() => { this.cancel(); }, TIMEOUT_MS);
    if (doneWhen) {
      const since = Date.now();
      this.poll = setInterval(() => { if (doneWhen(since)) { killTree(this.proc); this._finish(true, null); } }, 1500);
    }
  }

  cancel() {
    if (this.done) return;
    killTree(this.proc);
    this._finish(false, t('Cancelled'));
  }

  _finish(ok, error) {
    if (this.done) return;
    this.done = true;
    clearTimeout(this.timer);
    clearInterval(this.poll);
    this.emit('done', { ok, error });
  }
}
