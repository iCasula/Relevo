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
import { guardDoor, guardRequest, ownFolders } from './agyguard.mjs';

export const NO_KEYCHAIN = { SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0', RELEVO_AGY_NO_KEYCHAIN: '1' };
const AUTH_MARKER = /Authentication required|sign in|not logged in/i;
const cap = (s, n = 4000) => (s.length > n ? `${s.slice(0, n)}\n…` : s);
/** A folder without links: agy names files by it, and the guard would take them for another folder's. */
const realPath = (dir) => { try { return fs.realpathSync(dir); } catch { return null; } };
const text = (v) => (typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v, null, 1));

export const tokenFile = (home) => path.join(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');

/**
 * Where agy compacts a conversation (summarises its older steps). On its own it waits until the model's window is
 * nearly full (a million tokens with Gemini 4), and every model call of every turn rereads the whole context: past
 * this size an agent spends its quota rereading. A value set on the host (AGY_CLI_AUTO_COMPACT_OVERRIDE) wins.
 */
export const AGY_COMPACT_AT = '200K';

/**
 * The agent Relevo runs agy as: agy's own, without the tools a coding agent here doesn't use (a browser driven
 * pixel by pixel, image generation, the plugin marketplace, its inbox, subagents and notebooks). Every model call
 * carries the tool list: this one takes a call's fixed part from about 10 k tokens to 5.5 k.
 */
export const LEAN_AGENT = 'relevo';
const LEAN_TOOLS = ['run_command', 'command_status', 'send_command_input', 'view_file', 'write_to_file', 'replace_file_content',
  'multi_replace_file_content', 'grep_search', 'find_by_name', 'list_dir', 'search_web', 'read_url_content', 'manage_task',
  'wait', 'schedule', 'finish', 'ask_permission', 'ask_custom_permission', 'ask_question'];
export const leanAgentText = () => `---\nname: ${LEAN_AGENT}\ndescription: Coding agent run by Relevo, with the tools for code, the shell and reading the web.\ntools: [${LEAN_TOOLS.join(', ')}]\n---\n`;

/**
 * Writes that agent where agy finds the global ones (<home>/.gemini/config/agents) and returns its name. Null if it
 * can't, or with RELEVO_AGY_ALL_TOOLS set on the host: agy then runs its default agent, with every tool.
 */
export function ensureLeanAgent(home, env = process.env) {
  if (env.RELEVO_AGY_ALL_TOOLS || !home) return null;
  try {
    const dir = path.join(home, '.gemini', 'config', 'agents');
    const file = path.join(dir, `${LEAN_AGENT}.md`);
    const text = leanAgentText();
    let current = null;
    try { current = fs.readFileSync(file, 'utf8'); } catch {}
    if (current !== text) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, text); }
    return LEAN_AGENT;
  } catch {
    return null;
  }
}

/**
 * What a step of agy's is about, from its parameters, which it names its own way: the command (CommandLine), the
 * search (Query) or the file or folder. Null when none says it (the step then shows the tool's name). Without it a
 * command that never ends shows only as «run_command», and nobody can tell which one it is.
 */
const TITLE_PARAMS = ['command', 'CommandLine', 'Query', 'query', 'AbsolutePath', 'TargetFile', 'Path', 'path', 'file_path', 'DirectoryPath', 'SearchPath', 'Url'];
export function stepTitle(params) {
  if (!params || typeof params !== 'object') return null;
  for (const key of TITLE_PARAMS) if (typeof params[key] === 'string' && params[key].trim()) return params[key];
  return null;
}

/** What agy says when it can't build an agent (a tool it no longer has, an agent it doesn't find). */
const AGENT_REFUSED = /unknown component|failed to resolve components|unknown agent/i;

/**
 * In full access agy runs in its Default agent mode (agentMode ""), where commands run outside its terminal sandbox,
 * as Codex does in full access (danger-full-access). Since agy 1.5.7 a run with no saved mode, headless ones
 * included, starts in Auto, which runs every command in that sandbox. On a Windows host the sandbox can fail to start
 * any program (exit code -1073741502, STATUS_DLL_INIT_FAILED), and only some models get the BypassSandbox parameter
 * that steps out of it: with the others the agent can't run a single command. In Default agy asks before each command,
 * and Relevo's guard answers (agyguard.mjs). (enableTerminalSandbox: false doesn't do it: Auto still runs the command
 * in the sandbox.) Passed with --settings, for that run only, never saved.
 */
export const FULL_ACCESS_SETTINGS = { agentMode: '' };
export const fullAccessSettingsText = () => `${JSON.stringify(FULL_ACCESS_SETTINGS)}\n`;

/**
 * Writes those settings next to Relevo's agent (<home>/.gemini/config) and returns the file's path, null if it can't.
 * A file rather than the JSON itself: Windows' cmd.exe, which starts an agy.cmd, can't take quotes in an argument.
 */
export function ensureFullAccessSettings(home) {
  if (!home) return null;
  try {
    const dir = path.join(home, '.gemini', 'config');
    const file = path.join(dir, 'relevo-full-access.json');
    const text = fullAccessSettingsText();
    let current = null;
    try { current = fs.readFileSync(file, 'utf8'); } catch {}
    if (current !== text) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, text); }
    return file;
  } catch {
    return null;
  }
}

/** What an agy without --settings, or without one of those settings, says. */
const SETTINGS_REFUSED = /flag provided but not defined: -+settings|--settings: (unknown setting|invalid value)/i;

/**
 * agy's usage: input_tokens leaves out what the model read from its prompt cache (cache_read_tokens), output_tokens
 * takes in the thinking, and total_tokens is input + output, so the cache is in neither. A step's usage (an
 * agent_response) is that model call's; the result's is the conversation's running total. What a call processed
 * (and, for the last one, the context it leaves) is the three added up.
 */
export const processedTokens = (u) => (u?.input_tokens ?? 0) + (u?.cache_read_tokens ?? 0) + (u?.output_tokens ?? 0);

/**
 * The environment for an account: its own HOME when isolated (a second Google login), with the user's git
 * identity copied in so commands the agent runs still commit as them.
 */
export function antigravityEnv(baseEnv, home, isolated) {
  const env = { ...baseEnv, ...NO_KEYCHAIN };
  if (!env.AGY_CLI_AUTO_COMPACT_OVERRIDE) env.AGY_CLI_AUTO_COMPACT_OVERRIDE = AGY_COMPACT_AT;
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
  constructor({ bin, cwd, env, model, effort, mode, resumeId, guarded = false, agent = null, fullAccessSettings = null, guardHook = null }) {
    super();
    Object.assign(this, { bin, cwd, env, model: model === 'default' ? '' : model, effort, mode, conversationId: resumeId, guarded, agent, fullAccessSettings, guardHook });
    this.resumed = !!resumeId;
    this.proc = null;
    this.run = null; // the agy running now, or the last one: only what it says counts (see _run)
    this.granted = null; // a denied step you allowed while another turn was running: it goes when that one ends
    this.turn = 0;
    this.turnActive = false;
    this.closed = false;
    this.lastActive = Date.now();
    this.nonce = Math.random().toString(36).slice(2, 6);
  }

  get alive() { return !this.closed; }

  // Under the guard it doesn't skip permissions: agy asks Relevo about each action before it runs (_judge).
  send(prompt, skipPermissions = this.mode === 'full' && !this.guarded) {
    this._run(prompt, skipPermissions, false);
  }

  /**
   * agy's own compaction (/compact): it summarises the conversation's older steps in place and ends the turn. It
   * compacted only if a checkpoint came: an agy that hands /compact to the model as a message gets an answer
   * instead ("no puedo ejecutar /compact"), and that compacted nothing.
   */
  compact() {
    this.compacting = true;
    this._run('/compact', this.mode === 'full' && !this.guarded, true);
    return true;
  }

  /**
   * One turn. agy runs a slash command a message starts with («/clear …» empties the conversation): nothing
   * Relevo sends is one, so they go as text, except its own /compact (`slash`).
   *
   * One agy at a time, and only the last one is listened to. Two on the same conversation read the same history from
   * disk, so they answer the same thing with the same step numbers: both replies used to land in one message, spliced
   * piece by piece, and a team's orders with them.
   *
   * `skipPermissions`: what it would ask about goes ahead. Under the guard that still means one action at a time,
   * each judged before it runs; only an agy that doesn't run Relevo's hook (hookMissing) gets the flag for it.
   */
  _run(prompt, skipPermissions, slash) {
    if (this.run && !this.run.done) killTree(this.run.proc);
    this.run?.door?.close();
    this.last = { prompt, skipPermissions, slash };
    this.turn++;
    this.turnActive = true;
    this.failed = false;
    this.streamed = new Set();
    this.anyText = false;
    this.checkpointed = false;
    this.refused = []; // the steps agy denied in this run, as the guard reads them
    this.calls = { count: 0, tokens: 0, cache: 0 }; // this turn's model calls, added up
    this.lastActive = Date.now();
    this.emit('status', t('{agent} is working…', { agent: 'Gemini' }));
    const args = ['--output-format', 'stream-json'];
    if (this.model) args.push('--model', this.model);
    // An effort left on the thread from another model, or asked for a task, never goes with a model that fixes its own.
    if (this.effort && !fixedEffort(this.model)) args.push('--effort', this.effort);
    if (this.mode === 'autoEdit') args.push('--mode', 'accept-edits');
    if (this.mode === 'plan') args.push('--mode', 'plan');
    const run = { proc: null, done: false, cut: false, heard: false, door: null }; // done: it gave its result · cut: Relevo stopped it · heard: its hook asked
    if (this.guarded && this.guardHook) run.door = guardDoor.open((call, reply) => this._judge(run, call, reply));
    if (run.door) args.push('--add-dir', this.guardHook);
    if (skipPermissions && (!run.door || this.hookMissing)) args.push('--dangerously-skip-permissions');
    if (!slash) args.push('--disable-slash-commands');
    if (this.agent && !this.agentOff) args.push('--agent', this.agent);
    if (this.mode === 'full' && this.fullAccessSettings && !this.settingsOff) args.push('--settings', this.fullAccessSettings);
    if (this.conversationId) args.push('--conversation', this.conversationId);
    // The message goes in on stdin, not as an argument: a handoff or a team brief (tens of thousands of
    // characters) is longer than a Windows command line takes (32,767; 8,191 through cmd.exe).
    args.push('--input-format', 'stream-json');
    this.last.args = args;
    const p = spawnCLI(this.bin, args, { cwd: this.cwd, env: run.door ? { ...this.env, ...run.door.env } : this.env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = p;
    run.proc = p;
    this.run = run;
    p.stdin.on('error', () => {}); // it may exit before reading it all (a bad flag, no quota): its exit says why
    p.stdin.end(`${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`);
    let tail = '';
    p.stderr.on('data', (d) => { tail = (tail + d).slice(-4000); });
    readline.createInterface({ input: p.stdout }).on('line', (line) => { if (this.run === run && !this.closed && !(run.cut && run.done)) this._line(line); });
    p.on('error', (e) => { tail = e.message; });
    p.on('close', (code) => { run.door?.close(); if (this.run === run) this._exited(code, tail.trim()); });
  }

  /**
   * A tool call agy is about to make, from its hook: it waits until this is answered. The host hears it as `judge`
   * and lets it through (allow), stops it (deny, with why) or has nothing to say (pass): then it goes ahead in full
   * access or in a step you gave permission for, and agy decides by itself in the other modes.
   */
  _judge(run, call, reply) {
    run.heard = true;
    this.hookHeard = true;
    if (this.run !== run || run.cut || this.closed) { reply('deny', 'Relevo ha cortado este turno.'); return; }
    this.lastActive = Date.now();
    const name = String(call.toolCall.name ?? '');
    const open = () => this.last?.skipPermissions || this.mode === 'full';
    const pass = () => reply(open() ? 'auto_approve' : 'allow');
    if (/^ask_(custom_)?permission$/.test(name) && open()) { reply('deny', 'No hace falta pedir permiso: haz la acción y Relevo la revisa en el momento.'); return; }
    const req = guardRequest(name, call.toolCall.args, call.cwd);
    if (req.neutral) { pass(); return; }
    const heard = this.emit('judge', {
      ...req, key: `agy-${this.nonce}-${this.turn}-${call.toolCall.id ?? call.stepIdx ?? ''}`, detail: null, questions: null, ownRoots: [...ownFolders(call, req.toolName), realPath(this.cwd)].filter(Boolean),
      options: [{ id: 'allow', label: 'Permitir', isAllow: true }, { id: 'deny', label: 'Denegar', isAllow: false }],
      respond: (choice, answers, note) => {
        if (choice === 'allow') reply('auto_approve');
        else if (choice === 'pass') pass();
        else reply('deny', note || 'El usuario ha denegado esta acción desde Relevo.');
      },
    });
    if (!heard) reply('allow');
  }

  _key(step) { return `${this.nonce}-${this.turn}-${step}`; }

  /** Whether the last run went with the full-access settings. */
  _sentSettings() { return !!this.last?.args?.includes('--settings'); }

  _fail(kind, message) {
    if (this.failed || this.retrying) return;
    // agy couldn't build Relevo's agent (a newer agy without one of its tools): the same turn again, with agy's
    // own agent from now on. Nothing ran yet: it fails before the first model call.
    if (this.agent && !this.agentOff && AGENT_REFUSED.test(message)) {
      this.agentOff = true;
      this.retrying = true;
      this.emit('notice', t("Antigravity didn't take Relevo's agent with fewer tools ({error}): it goes on with its own", { error: String(message).split('\n')[0].slice(0, 160) }));
      return;
    }
    // An agy that doesn't take the full-access settings: the same turn again without them, from now on.
    if (this._sentSettings() && SETTINGS_REFUSED.test(message)) {
      this.settingsOff = true;
      this.retrying = true;
      this.emit('notice', t("Antigravity didn't take the setting that turns off its terminal sandbox ({error}): its commands go on in the sandbox", { error: String(message).split('\n')[0].slice(0, 160) }));
      return;
    }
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
      if (this.retrying) return; // the same turn goes again when this process exits (_exited)
      const u = r.usage;
      if (u) {
        // The result says the conversation's running totals: this turn is the difference with the last result.
        // Without one here (a conversation resumed after a restart) or if they shrank, this turn's model calls
        // added up say it; a new conversation's totals are its first turn.
        const total = processedTokens(u);
        const cacheTotal = u.cache_read_tokens ?? 0;
        const prev = this.lastUsage && this.lastUsage.conversation === this.conversationId ? this.lastUsage : null;
        let tokens = 0, cache = 0;
        if (prev && total >= prev.total) { tokens = total - prev.total; cache = cacheTotal - prev.cache; }
        else if (this.calls?.count) { tokens = this.calls.tokens; cache = this.calls.cache; }
        else if (prev || !this.resumed) { tokens = total; cache = cacheTotal; }
        this.lastUsage = { conversation: this.conversationId, total, cache: cacheTotal };
        if (tokens > 0) this.emit('tokens', { tokens, cacheShare: Math.min(1, Math.max(0, cache / tokens)), cost: null, conversationTotal: total });
      }
      const compacting = !!this.compacting;
      if (compacting) {
        // No checkpoint: it didn't compact. If the model answered, /compact reached it as a message (`asText`).
        this.compacting = false;
        const ok = !this.failed && this.checkpointed;
        this.emit('compacted', ok ? { ok } : { ok, ...(!this.failed && this.anyText ? { asText: true } : {}) });
      }
      const cut = !!this.run?.cut;
      if (this.run) this.run.done = true;
      // What it was denied. Relevo's guard answers most of it at once, and then the turn goes on with that step
      // before it counts as finished: its end starts whatever waits in the queue, and that would be a second agy on
      // this conversation. A turn that was cut asks for nothing more, and a step denied even with permission (a rule
      // of agy's own) doesn't hold the queue by trying again and again.
      if (!cut && r.denied_actions?.length && this.run?.door && !this.run.heard && !this.hookHeard && !this.hookMissing) {
        // It denied something without asking Relevo first: an agy without hooks, or one that couldn't start Relevo's.
        this.hookMissing = true;
        this.emit('notice', t("This Antigravity doesn't ask Relevo before each action (update it on the host): Relevo checks the one it was denied and, if that goes ahead, the rest of that turn runs unchecked"));
      }
      let offer = !cut && r.denied_actions?.length ? this._retryOffer(r.denied_actions) : null;
      if (offer && !this.failed && !this.last?.skipPermissions) {
        this.emit('denied', offer);
        if (offer.answered) offer = null;
      }
      if (cut || this.failed) this.granted = null;
      if (this.granted && !compacting) { const step = this.granted; this.granted = null; this._run(step, true, false); return; }
      this.turnActive = false;
      this.emit('turnFinished');
      if (offer) this.emit('approval', offer);
      if (this.granted && !this.turnActive) { const step = this.granted; this.granted = null; this._retry(step); } // allowed while it compacted
    }
  }

  _step(s) {
    const index = s.step_index ?? 0;
    const state = s.state ?? '';
    if (s.step_type === 'agent_response') {
      if (s.text_delta) { this.streamed.add(index); this.anyText = true; this.emit('textDelta', this._key(index), s.text_delta); }
      else if (state === 'DONE' && !this.streamed.has(index) && s.text) { this.anyText = true; this.emit('textFinal', this._key(index), s.text); }
      // A model call done: its usage is that call's, and what it read and wrote is the context the conversation
      // has now (agy doesn't say it otherwise, and without it Relevo never renews an Antigravity session). Not a
      // subagent's, which has a conversation of its own.
      const own = !s.conversation_id || !this.conversationId || s.conversation_id === this.conversationId;
      if (state === 'DONE' && s.usage && own) {
        const used = processedTokens(s.usage);
        this.calls ??= { count: 0, tokens: 0, cache: 0 };
        const cached = s.usage.cache_read_tokens ?? 0;
        this.calls.count++; this.calls.tokens += used; this.calls.cache += cached;
        if (used > 0) this.emit('context', used, null, true, cached);
      }
    } else if (s.step_type === 'checkpoint') {
      // agy compacted the conversation (its /compact, or by itself past AGY_COMPACT_AT): the size it had is gone,
      // and the next model call says the new one.
      if (state === 'DONE' && this.compacting) this.checkpointed = true;
      else if (state === 'DONE') { this.emit('notice', t('{agent} compacted the context', { agent: 'Antigravity' })); this.emit('selfCompacted'); }
    } else if (s.step_type === 'tool') {
      const info = s.tool_info ?? {};
      const name = s.tool_name ?? info.name ?? t('tool');
      const params = info.parameters ?? null;
      const title = stepTitle(params) ?? name;
      const k = this._key(index);
      // agy names a command CommandLine: as `command` too, it shows and counts as one, like any agent's.
      const input = params && params.command == null && typeof params.CommandLine === 'string' ? { ...params, command: params.CommandLine } : params;
      this.emit('toolStarted', k, name, String(title), input);
      if (state === 'DONE') this.emit('toolFinished', k, true, cap(text(info.output ?? info.result ?? s.output ?? '')));
      else if (state === 'ERROR' || state === 'CANCELED') {
        if (/permission/i.test(info.error?.message ?? '')) this.refused?.push(guardRequest(name, params, this.cwd));
        this.emit('toolFinished', k, false, info.error?.message ?? 'Error');
      }
    } else if (s.text_delta) {
      this.emit('reasoningDelta', this._key(index), s.text_delta);
    }
  }

  /** The turn goes on with a step it was denied, now with permission; after the one running, if there is one. */
  _retry(step) {
    if (this.closed) return;
    if (this.turnActive) { this.granted = step; return; }
    this.emit('turnStarted');
    this.send(step, true);
  }

  /**
   * Headless agy denies what needs a permission: the offer to run the step again with it. It goes out as `denied`
   * before the turn ends, for whoever answers at once (`answered`), and else as an `approval` once it has ended.
   * The result says only what kind of action it was («command»): what it was about comes from its step (`actions`).
   */
  _retryOffer(denied) {
    const names = [...new Set(denied.map((d) => d.display_name ?? d.action ?? t('action')))].join(', ');
    const actions = this.refused ?? [];
    const offer = {
      answered: false,
      key: `retry-${this.nonce}-${this.turn}`, title: t('Gemini needs permission for: {actions}', { actions: names }),
      detail: t("Antigravity can't ask in headless mode and denied the action. You can allow it and retry this step."),
      questions: null, toolName: 'agy', actions: actions.length ? actions : null, command: actions.map((a) => a.command).filter(Boolean).join('\n') || null, text: denied.map((d) => [d.display_name, d.action, d.command, d.path, d.args && JSON.stringify(d.args), d.input && JSON.stringify(d.input)].filter(Boolean).join(' ')).join('\n'),
      // In Spanish, like the other agents' options: the iPhone app looks for «Permitir» at the start of a resolution.
      options: [{ id: 'retry', label: 'Permitir y reintentar', isAllow: true }, { id: 'deny', label: 'Ignorar', isAllow: false }],
      respond: (choice) => {
        offer.answered = true;
        if (choice === 'retry') this._retry(`Te concedo el permiso para la acción que se denegó (${names}). Hazla ahora y continúa con la tarea.`);
      },
    };
    return offer;
  }

  _exited(code, tail) {
    this.proc = null;
    if (this.closed) return;
    const stopped = !!this.run?.cut;
    if (this.run) this.run.done = true;
    // Its refusal of Relevo's agent can come only on stderr: the same check as for a result's error.
    if (!stopped && code !== 0 && !this.retrying && !this.failed && this.agent && !this.agentOff && AGENT_REFUSED.test(tail ?? '')) this._fail('other', tail);
    if (!stopped && code !== 0 && !this.retrying && !this.failed && this._sentSettings() && SETTINGS_REFUSED.test(tail ?? '')) this._fail('other', tail);
    if (this.retrying) {
      this.retrying = false;
      if (!stopped && this.last) { this._run(this.last.prompt, this.last.skipPermissions, this.last.slash); return; }
    }
    if (/root agent idle; waiting for \d+ background task/i.test(tail ?? '')) {
      this.emit('notice', t('Antigravity ended the turn with a timer or a background task pending'));
    } else if (!stopped && code !== 0 && code !== 2 && code !== 15 && code !== null && !this.failed) {
      const message = tail || t('Antigravity exited with code {code}.', { code });
      this._fail(AUTH_MARKER.test(message) ? 'auth' : classify(message), message.slice(-1200));
    }
    if (this.compacting) { this.compacting = false; this.emit('compacted', { ok: false }); }
    if (this.turnActive) { this.granted = null; this.turnActive = false; this.emit('turnFinished'); }
  }

  interrupt() { if (this.proc) { this.run.cut = true; this.run.door?.close(); killTree(this.proc); } }
  setModel(model) { this.model = model === 'default' ? '' : model; }
  setMode(mode) { this.mode = mode; }
  setEffort(effort) { this.effort = effort; }
  refreshUsage() {}
  close(keepSession = false) {
    if (!keepSession) this.closed = true;
    if (this.proc) killTree(this.proc);
    this.proc = null;
    this.run?.door?.close();
    this.run = null; // whatever it still says goes nowhere
    this.granted = null;
    this.turnActive = false;
  }
}
