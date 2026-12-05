// Gemini through Google's Antigravity CLI (`agy`), like AntigravityAgent.swift on the Mac: one process per
// turn (`agy -p … --output-format stream-json --conversation <id>`), limits from `agy -p=/usage`, models from
// `agy models`. agy is told it runs over SSH, so it keeps its Google login in a file
// (.gemini/antigravity-cli/antigravity-oauth-token) instead of the keychain and never opens the browser.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';
import { spawnCLI, killTree, isWindows } from './platform.mjs';
import { classify, resetFromText } from './claude.mjs';
import { t, locale } from './i18n.mjs';

export const NO_KEYCHAIN = { SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0', RELEVO_AGY_NO_KEYCHAIN: '1' };
const AUTH_MARKER = /Authentication required|sign in|not logged in/i;
const cap = (s, n = 4000) => (s.length > n ? `${s.slice(0, n)}\n…` : s);
const text = (v) => (typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v, null, 1));

export const tokenFile = (home) => path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');

/**
 * The environment for an account: its own HOME when isolated (a second Google login), with the user's git
 * identity copied in so commands the agent runs still commit as them.
 */
export function antigravityEnv(baseEnv, home, isolated) {
  const env = { ...baseEnv, ...NO_KEYCHAIN };
  if (!isolated) return env;
  fs.mkdirSync(home, { recursive: true });
  for (const name of ['.gitconfig']) {
    const src = path.join(os.homedir(), name);
    try { if (fs.existsSync(src)) fs.copyFileSync(src, path.join(home, name)); } catch {}
  }
  env.HOME = home;
  if (isWindows) env.USERPROFILE = home;
  return env;
}

/** One agy run at a time per HOME for probes: two refreshing an expired token at once corrupt the login. */
const locks = new Map();
function withLock(home, fn) {
  const prev = locks.get(home) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  locks.set(home, run.catch(() => {}));
  return run;
}

function runOnce(bin, args, { env, cwd, timeout = 40_000 }) {
  return new Promise((resolve) => {
    const p = spawnCLI(bin, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', signedOut = false;
    p.stdout.on('data', (d) => { out += d; if (AUTH_MARKER.test(d)) { signedOut = true; killTree(p); } });
    p.stderr.on('data', (d) => { err += d; if (AUTH_MARKER.test(d)) { signedOut = true; killTree(p); } });
    const timer = setTimeout(() => killTree(p), timeout);
    p.on('error', (e) => { clearTimeout(timer); resolve({ out, err: e.message, code: -1, signedOut }); });
    p.on('close', (code) => { clearTimeout(timer); resolve({ out, err, code, signedOut }); });
  });
}

/**
 * `agy -p=/usage`: "<group>\t<label>\t<remaining>%\t<reset ISO>" per line. The week's label stays «semana» in
 * every language: the desktop page looks for that word (antigravityBars in ui/app.mjs).
 */
export function parseUsage(out) {
  const windows = [];
  for (const line of out.split('\n')) {
    const cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 3) continue;
    const remaining = Number(cols[2].replace('%', ''));
    if (Number.isNaN(remaining)) continue;
    const group = cols[0].replace(/ models/i, '').replace(' and ', '/');
    const kind = cols[1].toLowerCase();
    const period = kind.includes('week') ? 'sem.' : kind.includes('5') || kind.includes('hour') ? '5 h' : kind.includes('day') ? t('day') : '';
    const label = !period ? group : `${group} ${period === 'sem.' ? 'semana' : period}`;
    const reset = cols[3] ? Date.parse(cols[3]) : NaN;
    windows.push({ id: cols[0] + cols[1], label, percent: Math.max(0, Math.min(100, 100 - remaining)),
      resetsAt: Number.isNaN(reset) ? null : reset / 1000, detail: period === 'sem.' ? t('weekly limit') : cols[1] });
  }
  return windows;
}

/**
 * agy's models carry their reasoning level in the id (gemini-4-neon-high, claude-opus-5-5-low): that level is
 * the model's, and agy refuses the turn when --effort asks for another («conflicts with --effort=medium»).
 */
export function fixedEffort(model) {
  return /-(minimal|low|medium|high|xhigh|max)$/.exec(model ?? '')?.[1] ?? null;
}

export function parseModels(out) {
  const models = [];
  for (const line of out.split('\n')) {
    const cols = line.split('\t').map((c) => c.trim());
    if (cols.length < 2 || !cols[0] || cols[0].includes(' ')) continue;
    const fixed = fixedEffort(cols[0]);
    // No levels to choose where the id fixes one: it shows as the model's own, and nothing offers another.
    models.push(fixed ? { id: cols[0], name: cols[1], efforts: null, defaultEffort: fixed } : { id: cols[0], name: cols[1], efforts: ['low', 'medium', 'high'] });
  }
  return models;
}

function emailFrom(home) {
  try {
    const o = JSON.parse(fs.readFileSync(tokenFile(home), 'utf8'));
    const direct = o.id_token_email ?? o.token?.id_token_email;
    if (direct) return direct;
    const jwt = o.id_token ?? o.token?.id_token;
    if (jwt) return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8')).email ?? null;
  } catch {}
  return null;
}

/** Limits and models without a model call. */
export async function antigravityProbe({ bin, env, cwd, home }) {
  return withLock(home, async () => {
    const usage = await runOnce(bin, ['-p=/usage'], { env, cwd });
    if (usage.signedOut) return { loggedIn: false, windows: [], error: t('Sign in to Antigravity') };
    const status = { loggedIn: true, plan: 'Antigravity', email: emailFrom(home), windows: parseUsage(usage.out), error: null };
    if (!status.windows.length) {
      const e = `${usage.err}${usage.out}`.trim();
      if (AUTH_MARKER.test(e) || classify(e) === 'auth') return { loggedIn: false, windows: [], error: t('Sign in to Antigravity') };
      status.error = e ? e.slice(-200) : t("Couldn't read the usage");
    }
    const models = await runOnce(bin, ['models'], { env, cwd });
    const list = parseModels(models.out);
    if (list.length) status.models = [{ id: 'default', name: t('Default') }, ...list];
    return status;
  });
}

export class AntigravitySession extends EventEmitter {
  constructor({ bin, cwd, env, model, effort, mode, resumeId, guarded = false }) {
    super();
    Object.assign(this, { bin, cwd, env, model: model === 'default' ? '' : model, effort, mode, conversationId: resumeId, guarded });
    this.resumed = !!resumeId;
    this.proc = null;
    this.turn = 0;
    this.turnActive = false;
    this.closed = false;
    this.lastActive = Date.now();
    this.nonce = Math.random().toString(36).slice(2, 6);
  }

  get alive() { return !this.closed; }

  // Under the guard it doesn't skip permissions: what agy denies comes to Relevo, which lets the safe steps through.
  send(prompt, skipPermissions = this.mode === 'full' && !this.guarded) {
    this.turn++;
    this.turnActive = true;
    this.failed = false;
    this.streamed = new Set();
    this.anyText = false;
    this.lastActive = Date.now();
    this.emit('status', t('{agent} is working…', { agent: 'Gemini' }));
    const args = ['--output-format', 'stream-json'];
    if (this.model) args.push('--model', this.model);
    // An effort left on the thread from another model, or asked for a task, never goes with a model that fixes its own.
    if (this.effort && !fixedEffort(this.model)) args.push('--effort', this.effort);
    if (this.mode === 'autoEdit') args.push('--mode', 'accept-edits');
    if (this.mode === 'plan') args.push('--mode', 'plan');
    if (skipPermissions) args.push('--dangerously-skip-permissions');
    if (this.conversationId) args.push('--conversation', this.conversationId);
    // The message goes in on stdin, not as an argument: a handoff or a team brief (tens of thousands of
    // characters) is longer than a Windows command line takes (32,767; 8,191 through cmd.exe).
    args.push('--input-format', 'stream-json');
    const p = spawnCLI(this.bin, args, { cwd: this.cwd, env: this.env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = p;
    p.stdin.on('error', () => {}); // it may exit before reading it all (a bad flag, no quota): its exit says why
    p.stdin.end(`${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`);
    let tail = '';
    p.stderr.on('data', (d) => { tail = (tail + d).slice(-4000); });
    readline.createInterface({ input: p.stdout }).on('line', (line) => this._line(line));
    p.on('error', (e) => { tail = e.message; });
    p.on('close', (code) => { if (this.proc === p) this._exited(code, tail.trim()); });
  }

  _key(step) { return `${this.nonce}-${this.turn}-${step}`; }

  _fail(kind, message) {
    if (this.failed) return;
    this.failed = true;
    let resetsAt = kind === 'limit' ? resetFromText(message) : null;
    // Each model family has its own quota in Antigravity (Gemini's and Claude's run out separately): the
    // limit is remembered for the model that hit it.
    const model = this.model || 'default';
    this.limits ??= {};
    if (kind === 'limit') this.limits[model] = resetsAt ?? Date.now() / 1000 + 3600;
    // Out of quota, agy just exits with code 1 and no reason on the next turns: still that model's limit.
    const until = this.limits[model];
    if (kind === 'other' && until > Date.now() / 1000 && /terminó con código 1|exit(?:ed)? (?:with )?code 1/i.test(message)) {
      kind = 'limit';
      resetsAt = until;
      message = t('This Antigravity model is still out of quota until {time}: choose another (Claude models and Gemini models have separate quotas) or another subscription.', { time: new Date(until * 1000).toLocaleString(locale(), { weekday: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) });
    }
    this.emit('failure', { kind, message, resetsAt });
  }

  _line(line) {
    let o; try { o = JSON.parse(line); } catch { return; }
    if (o.event === 'init' && o.conversation_id && o.conversation_id !== this.conversationId) {
      this.conversationId = o.conversation_id;
      this.emit('session', o.conversation_id);
    } else if (o.event === 'step_update' && o.step_update) {
      this._step(o.step_update);
    } else if (o.event === 'result' && o.result) {
      const r = o.result;
      if (r.conversation_id && r.conversation_id !== this.conversationId) { this.conversationId = r.conversation_id; this.emit('session', r.conversation_id); }
      if (!this.anyText && r.response?.trim()) this.emit('textFinal', this._key(999), r.response.trim());
      // agy ends a turn whose agent left a timer or task running with this «error»: it isn't one.
      if ((r.status === 'ERROR' || r.error) && /root agent idle; waiting for \d+ background task/i.test(String(r.error ?? ''))) {
        this.emit('notice', t('Antigravity ended the turn with a timer or a background task pending'));
      } else if (r.status === 'ERROR' || r.error) {
        const message = r.error ?? t('{agent} returned an error.', { agent: 'Antigravity' });
        if (this.turn === 1 && this.resumed && /not found|conversation.*invalid/i.test(message)) this._fail('sessionLost', message);
        else this._fail(AUTH_MARKER.test(message) ? 'auth' : classify(message), message);
      }
      const u = r.usage;
      if (u) {
        // agy reports the conversation's running totals: this turn is the difference with the last result.
        const total = u.total_tokens ?? ((u.input_tokens ?? 0) + (u.output_tokens ?? 0));
        const prev = this.lastUsage && this.lastUsage.conversation === this.conversationId ? this.lastUsage : { total: 0, input: 0, cache: 0 };
        const grew = total >= prev.total;
        const tokens = grew ? total - prev.total : total;
        const input = grew ? (u.input_tokens ?? 0) - prev.input : (u.input_tokens ?? 0);
        const cache = grew ? (u.cache_read_tokens ?? 0) - prev.cache : (u.cache_read_tokens ?? 0);
        this.lastUsage = { conversation: this.conversationId, total, input: u.input_tokens ?? 0, cache: u.cache_read_tokens ?? 0 };
        // A resumed conversation's first result has no previous total here: it only sets the baseline.
        const baselineOnly = prev.total === 0 && this.resumed && this.turn === 1;
        if (tokens > 0 && !baselineOnly) this.emit('tokens', { tokens, cacheShare: input > 0 ? Math.min(1, Math.max(0, cache / input)) : null, cost: null, conversationTotal: total });
      }
      this.turnActive = false;
      this.emit('turnFinished');
      const denied = r.denied_actions ?? [];
      if (denied.length) this._offerRetry(denied);
    }
  }

  _step(s) {
    const index = s.step_index ?? 0;
    const state = s.state ?? '';
    if (s.step_type === 'agent_response') {
      if (s.text_delta) { this.streamed.add(index); this.anyText = true; this.emit('textDelta', this._key(index), s.text_delta); }
      else if (state === 'DONE' && !this.streamed.has(index) && s.text) { this.anyText = true; this.emit('textFinal', this._key(index), s.text); }
    } else if (s.step_type === 'tool') {
      const info = s.tool_info ?? {};
      const name = s.tool_name ?? info.name ?? t('tool');
      const params = info.parameters ?? null;
      const title = params?.command ?? params?.path ?? params?.file_path ?? name;
      const k = this._key(index);
      this.emit('toolStarted', k, name, String(title), params);
      if (state === 'DONE') this.emit('toolFinished', k, true, cap(text(info.output ?? info.result ?? s.output ?? '')));
      else if (state === 'ERROR' || state === 'CANCELED') this.emit('toolFinished', k, false, info.error?.message ?? 'Error');
    } else if (s.text_delta) {
      this.emit('reasoningDelta', this._key(index), s.text_delta);
    }
  }

  /** Headless agy denies what needs a permission: offer to run the step again with it. */
  _offerRetry(denied) {
    const names = [...new Set(denied.map((d) => d.display_name ?? d.action ?? t('action')))].join(', ');
    this.emit('approval', {
      key: `retry-${this.nonce}-${this.turn}`, title: t('Gemini needs permission for: {actions}', { actions: names }),
      detail: t("Antigravity can't ask in headless mode and denied the action. You can allow it and retry this step."),
      questions: null, toolName: 'agy', text: denied.map((d) => [d.display_name, d.action, d.command, d.path, d.args && JSON.stringify(d.args), d.input && JSON.stringify(d.input)].filter(Boolean).join(' ')).join('\n'),
      // In Spanish, like the other agents' options: the iPhone app looks for «Permitir» at the start of a resolution.
      options: [{ id: 'retry', label: 'Permitir y reintentar', isAllow: true }, { id: 'deny', label: 'Ignorar', isAllow: false }],
      respond: (choice) => {
        if (choice === 'retry') { this.emit('turnStarted'); this.send(`Te concedo el permiso para la acción que se denegó (${names}). Hazla ahora y continúa con la tarea.`, true); }
      },
    });
  }

  _exited(code, tail) {
    this.proc = null;
    if (this.closed) return;
    const stopped = this.interrupted;
    this.interrupted = false;
    if (/root agent idle; waiting for \d+ background task/i.test(tail ?? '')) {
      this.emit('notice', t('Antigravity ended the turn with a timer or a background task pending'));
    } else if (!stopped && code !== 0 && code !== 2 && code !== 15 && code !== null && !this.failed) {
      const message = tail || t('Antigravity exited with code {code}.', { code });
      this._fail(AUTH_MARKER.test(message) ? 'auth' : classify(message), message.slice(-1200));
    }
    if (this.turnActive) { this.turnActive = false; this.emit('turnFinished'); }
  }

  interrupt() { if (this.proc) { this.interrupted = true; killTree(this.proc); } }
  setModel(model) { this.model = model === 'default' ? '' : model; }
  setMode(mode) { this.mode = mode; }
  setEffort(effort) { this.effort = effort; }
  refreshUsage() {}
  close(keepSession = false) {
    if (!keepSession) this.closed = true;
    if (this.proc) killTree(this.proc);
    this.proc = null;
  }
}
