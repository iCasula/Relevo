// Agent Client Protocol (JSON-RPC 2.0 over stdio), like ACPAgent.swift on the Mac: any ACP agent — Gemini CLI
// (`gemini --experimental-acp`), Grok Build (`grok agent stdio`) or another — with the same events as ClaudeSession.

import { EventEmitter } from 'node:events';
import readline from 'node:readline';
import { spawnCLI, killTree } from './platform.mjs';
import { classify } from './claude.mjs';
import { t } from './i18n.mjs';

const MODE_KEYWORDS = {
  ask: ['default', 'ask every', 'manual', 'ask'],
  autoEdit: ['when needed', 'yolo', 'accept', 'edit'],
  full: ['never ask', 'auto', 'bypass', 'full'],
  plan: ['plan'],
};
/** Effort levels Relevo knows, low to high. */
const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
/** How long a new session's mode, model and effort may take before its first prompt goes anyway. */
const CONFIGURE_WAIT_MS = 15_000;
const cap = (s, n = 4000) => (s.length > n ? `${s.slice(0, n)}\n…` : s);
const text = (v) => (typeof v === 'string' ? v : v == null ? '' : JSON.stringify(v, null, 1));

/**
 * The value of an agent's effort option (a config option of category `thought_level`) for Relevo's effort: the same
 * level, else the nearest below it, else its lowest; its `default` when there is none. null: nothing to set.
 */
export function effortValue(effort, values) {
  if (!values?.length) return null;
  if (!effort) return values.includes('default') ? 'default' : null;
  if (values.includes(effort)) return effort;
  const i = EFFORT_ORDER.indexOf(effort);
  const known = values.filter((v) => EFFORT_ORDER.includes(v)).sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
  if (i < 0 || !known.length) return null;
  return [...known].reverse().find((v) => EFFORT_ORDER.indexOf(v) <= i) ?? known[0];
}

/** A select config option's choices, flat (ACP may group them): { id, name, detail }. */
export function choices(option) {
  const flat = (list) => (list ?? []).flatMap((o) => (Array.isArray(o?.options) ? flat(o.options) : [o]));
  return flat(option?.options).map((o) => ({ id: o?.value ?? o?.id, name: o?.name ?? o?.label ?? o?.value ?? o?.id, detail: o?.description ?? null })).filter((o) => o.id);
}

function flatten(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(flatten).join('\n');
  if (content?.type === 'text') return content.text ?? '';
  if (content?.content) return flatten(content.content);
  return content == null ? '' : text(content);
}

export class RPC extends EventEmitter {
  constructor(bin, args, { cwd, env }) {
    super();
    this.next = 1;
    this.pending = new Map();
    this.tail = '';
    this.proc = spawnCLI(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdin.on('error', () => {});
    this.proc.stderr.on('data', (d) => { this.tail = (this.tail + d).slice(-4000); });
    this.proc.on('error', (e) => { this.tail = e.message; });
    this.proc.on('exit', (code) => {
      for (const cb of this.pending.values()) cb({ message: this.tail.trim() || t('exited (code {code})', { code }) }, null);
      this.pending.clear();
      this.emit('exit', code, this.tail.trim());
    });
    readline.createInterface({ input: this.proc.stdout }).on('line', (line) => {
      let o; try { o = JSON.parse(line); } catch { return; }
      if (o.method && o.id != null) this.emit('request', o.id, o.method, o.params ?? {});
      else if (o.method) this.emit('notification', o.method, o.params ?? {});
      else if (o.id != null) {
        const cb = this.pending.get(o.id);
        this.pending.delete(o.id);
        cb?.(o.error ?? null, o.result ?? null);
      }
    });
  }
  _send(o) { if (this.proc.stdin.writable) this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...o })}\n`); }
  request(method, params) {
    const id = this.next++;
    return new Promise((resolve) => { this.pending.set(id, (error, result) => resolve({ error, result })); this._send({ id, method, params }); });
  }
  notify(method, params) { this._send({ method, params }); }
  respond(id, result) { this._send({ id, result }); }
  respondError(id, message) { this._send({ id, error: { code: -32601, message } }); }
  kill() { try { this.proc.stdin.end(); } catch {} killTree(this.proc); }
}

export class ACPSession extends EventEmitter {
  /**
   * `authenticate(initResult)`: for an agent that wants an `authenticate` call before a session (Grok Build),
   * the id of the method to use among those `initialize` offers, or null when the one it needs isn't offered.
   */
  constructor({ bin, args = [], cwd, env, model, effort = null, mode, resumeId, agentName = t('The agent'), loginHint, guarded = false, authenticate = null }) {
    super();
    Object.assign(this, { bin, args, cwd, env, model: model === 'default' ? '' : model, effort: effort || null, mode, resumeId, agentName, loginHint, guarded, authenticate });
    this.rpc = null;
    this.sessionId = null;
    this.ready = false;
    this.queued = [];
    this.turnActive = false;
    this.closed = false;
    this.counter = 0;
    this.lastKind = null;
    this.modes = [];
    this.modeConfigId = null; // the modes come as a config option, not as session modes
    this.baseMode = null; // the agent's own mode when the session opened
    this.currentMode = null;
    this.modelConfigId = null;
    this.effortConfigId = null;
    this.effortValues = [];
    this.currentEffort = null;
    this.effortSet = false; // Relevo chose an effort in this session (so «automatic» goes back to the agent's default)
    this.loadSupported = false;
    this.loading = false;
    this.lastActive = Date.now();
    this.nonce = Math.random().toString(36).slice(2, 6);
  }

  get alive() { return !!this.rpc && !this.closed; }

  _start() {
    const rpc = new RPC(this.bin, this.args, { cwd: this.cwd, env: this.env });
    this.rpc = rpc;
    this.ready = false;
    rpc.on('notification', (method, params) => this._notification(method, params));
    rpc.on('request', (id, method, params) => this._request(id, method, params));
    rpc.on('exit', (code, tail) => { if (this.rpc === rpc) this._exited(code, tail); });
    this.emit('status', t('Connecting to {agent}…', { agent: this.agentName }));
    rpc.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'relevo', title: 'Relevo', version: '1.0' },
    }).then(async ({ error, result }) => {
      if (error) { this._fail('other', t("{agent} didn't start: {error}", { agent: this.agentName, error: error.message })); return; }
      this.loadSupported = !!result?.agentCapabilities?.loadSession;
      if (this.authenticate) {
        const methodId = this.authenticate(result);
        if (!methodId) { this._fail('auth', this.loginHint ?? t('{agent} is not signed in', { agent: this.agentName })); return; }
        const auth = await rpc.request('authenticate', { methodId, _meta: { headless: true } });
        if (this.rpc !== rpc) return;
        if (auth.error) { this._fail('auth', this.loginHint ?? auth.error.message); return; }
      }
      this._openSession();
    });
  }

  _isAuth(e) { return /auth/i.test(e?.message ?? '') || classify(e?.message) === 'auth'; }

  async _openSession() {
    const base = { cwd: this.cwd, mcpServers: [] };
    if (this.resumeId && this.loadSupported) {
      this.loading = true;
      const { error, result } = await this.rpc.request('session/load', { ...base, sessionId: this.resumeId });
      this.loading = false;
      if (!error) { this._ready(this.resumeId, result); return; }
      if (this._isAuth(error)) { this._fail('auth', this.loginHint ?? error.message); return; }
      this.emit('failure', { kind: 'sessionLost', message: t("Couldn't resume the session: {error}", { error: error.message }) });
      this.resumeId = null;
    } else if (this.resumeId) {
      this.emit('failure', { kind: 'sessionLost', message: t("{agent} can't resume sessions.", { agent: this.agentName }) });
      this.resumeId = null;
    }
    const { error, result } = await this.rpc.request('session/new', base);
    if (error || !result?.sessionId) {
      const auth = this._isAuth(error);
      this._fail(auth ? 'auth' : classify(error?.message ?? ''), auth ? this.loginHint ?? error.message : error?.message ?? t('Unexpected response from {agent}', { agent: this.agentName }));
      return;
    }
    this._ready(result.sessionId, result);
  }

  async _ready(id, info) {
    this.sessionId = id;
    this.emit('session', id);
    const options = Array.isArray(info?.configOptions) ? info.configOptions : [];
    let models = (info?.models?.availableModels ?? []).filter((m) => m.modelId).map((m) => ({ id: m.modelId, name: m.name ?? m.modelId, detail: m.description ?? null }));
    if (!models.length) {
      const option = options.find((o) => o?.category === 'model') ?? options.find((o) => /model/i.test(o?.id ?? ''));
      if (option) {
        this.modelConfigId = option.id;
        models = choices(option);
      }
    }
    if (models.length) this.emit('models', [{ id: 'default', name: t('Default') }, ...models]);
    this.modes = (info?.modes?.availableModes ?? []).filter((m) => m.id).map((m) => ({ id: m.id, name: `${m.name ?? m.id} ${m.description ?? ''}`.toLowerCase() }));
    this.baseMode = this.currentMode = info?.modes?.currentModeId ?? null;
    this._readOptions(options, true);
    // Its mode, model and effort before its first prompt, so that turn already runs with them.
    const rpc = this.rpc;
    await Promise.race([this._configure(), new Promise((resolve) => { setTimeout(resolve, CONFIGURE_WAIT_MS).unref?.(); })]);
    if (this.rpc !== rpc || this.closed) return;
    this.ready = true;
    const pending = this.queued;
    this.queued = [];
    for (const p of pending) this._prompt(p);
  }

  async _configure() {
    await this._applyMode();
    await this._applyModel();
    await this._applyEffort();
  }

  /**
   * What the session's config options say: its effort levels (category `thought_level`) and, for an agent that
   * gives its modes as an option rather than as session modes (such as build and plan agents), its modes.
   * They change with the model, so they're read again after every change.
   */
  _readOptions(options, opening = false) {
    if (!Array.isArray(options)) return;
    const effort = options.find((o) => o?.category === 'thought_level');
    this.effortConfigId = effort?.id ?? null;
    this.effortValues = choices(effort).map((c) => c.id);
    this.currentEffort = effort?.currentValue ?? null;
    const mode = options.find((o) => o?.category === 'mode');
    if (mode && (this.modeConfigId || !this.modes.length)) {
      this.modeConfigId = mode.id;
      this.modes = choices(mode).map((m) => ({ id: m.id, name: `${m.name} ${m.detail ?? ''}`.toLowerCase() }));
      this.currentMode = mode.currentValue ?? this.currentMode;
      if (opening) this.baseMode = this.currentMode;
    }
  }

  async _setOption(configId, value) {
    const r = await this.rpc?.request('session/set_config_option', { sessionId: this.sessionId, configId, value });
    if (r?.result?.configOptions) this._readOptions(r.result.configOptions);
    return r;
  }

  /** The agent's mode for one of Relevo's (ask, autoEdit, full, plan), or null to leave it as it is. */
  _modeFor(mode) {
    // Under the guard, full access asks (and Relevo answers at once, except what it holds for you).
    for (const k of MODE_KEYWORDS[mode === 'full' && this.guarded ? 'autoEdit' : mode] ?? []) {
      const m = this.modes.find((x) => x.id.toLowerCase().includes(k) || x.name.includes(k));
      if (m) return m.id;
    }
    // None named for it (an agent with only build and plan): out of plan, back to the mode the session opened in.
    return mode !== 'plan' && this.baseMode && !/plan/i.test(this.baseMode) ? this.baseMode : null;
  }

  async _applyMode() {
    if (!this.sessionId || !this.modes.length) return;
    const want = this._modeFor(this.mode);
    if (!want || (this.modeConfigId && want === this.currentMode)) return;
    this.currentMode = want;
    const r = this.modeConfigId ? await this._setOption(this.modeConfigId, want) : await this.rpc?.request('session/set_mode', { sessionId: this.sessionId, modeId: want });
    if (r?.error) this.currentMode = null;
  }

  async _applyModel() {
    if (!this.sessionId || !this.model) return;
    if (this.modelConfigId) await this._setOption(this.modelConfigId, this.model);
    else await this.rpc?.request('session/set_model', { sessionId: this.sessionId, modelId: this.model });
  }

  /** Relevo's effort as the agent's effort option, for an agent that has one (such as model variants). */
  async _applyEffort() {
    if (!this.sessionId || !this.effortConfigId) return;
    // Automatic: the agent's own level (its configuration may set one), unless Relevo changed it in this session.
    if (!this.effort && !this.effortSet) return;
    const value = effortValue(this.effort, this.effortValues);
    if (!value || value === this.currentEffort) return;
    this.currentEffort = value;
    this.effortSet = !!this.effort;
    const r = await this._setOption(this.effortConfigId, value);
    if (r?.error) this.currentEffort = null;
  }

  send(prompt) {
    if (!this.alive) this._start();
    this.turnActive = true;
    this.lastActive = Date.now();
    this.emit('status', t('{agent} is working…', { agent: this.agentName }));
    if (this.ready) this._prompt(prompt); else this.queued.push(prompt);
  }

  async _prompt(prompt) {
    this.turnActive = true;
    this.counter++;
    this.lastKind = null;
    const { error, result } = await this.rpc.request('session/prompt', { sessionId: this.sessionId, prompt: [{ type: 'text', text: prompt }] });
    if (error) {
      const message = `${error.message} ${text(error.data)}`.trim();
      this.emit('failure', { kind: this._isAuth(error) ? 'auth' : classify(message), message: error.message, resetsAt: null });
    } else {
      const u = result?.usage;
      if (u) {
        const tokens = u.totalTokens ?? ((u.inputTokens ?? 0) + (u.outputTokens ?? 0) + (u.thoughtTokens ?? 0));
        // The share is of the turn's total, which it's multiplied by later (usage.mjs), not of its input: over the
        // input it came out too high, and past 1 with an agent whose input leaves the cached part out.
        if (tokens) this.emit('tokens', { tokens, cacheShare: u.cachedReadTokens == null ? null : Math.min(1, Math.max(0, u.cachedReadTokens / tokens)), cost: null });
      }
      if (result?.stopReason === 'refusal') this.emit('notice', t('{agent} refused the request', { agent: this.agentName }));
      if (result?.stopReason === 'max_tokens') this.emit('notice', t('The token maximum was reached'));
    }
    this.turnActive = false;
    this.lastActive = Date.now();
    this.emit('turnFinished');
  }

  interrupt() { if (this.sessionId) this.rpc?.notify('session/cancel', { sessionId: this.sessionId }); }
  setMode(mode) { this.mode = mode; this._applyMode(); }
  setModel(model) { this.model = model === 'default' ? '' : model; this._applyModel().then(() => this._applyEffort()); }
  setEffort(effort) { this.effort = effort || null; this._applyEffort(); }
  refreshUsage() {}

  close(keepSession = false) {
    if (!keepSession) this.closed = true;
    const rpc = this.rpc;
    this.rpc = null;
    this.ready = false;
    rpc?.kill();
  }

  _fail(kind, message) {
    this.emit('failure', { kind, message, resetsAt: null });
    if (this.turnActive) { this.turnActive = false; this.emit('turnFinished'); }
  }

  _key(s) { return `${this.nonce}-${s}`; }

  _notification(method, params) {
    const u = params?.update;
    if (method !== 'session/update' || !u) return;
    if (u.sessionUpdate === 'config_option_update') { this._readOptions(u.configOptions); return; }
    if (this.loading) return;
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
        if (this.lastKind !== 'message') this.counter++;
        this.lastKind = 'message';
        if (u.content?.text) this.emit('textDelta', this._key(`msg${this.counter}`), u.content.text);
        break;
      case 'agent_thought_chunk':
        if (this.lastKind !== 'thought') this.counter++;
        this.lastKind = 'thought';
        if (u.content?.text) this.emit('reasoningDelta', this._key(`th${this.counter}`), u.content.text);
        break;
      case 'tool_call': {
        this.lastKind = 'tool';
        if (!u.toolCallId) break;
        const title = u.title ?? t('Tool');
        this.emit('toolStarted', this._key(u.toolCallId), u.kind ?? title, title, u.rawInput ?? null);
        if (u.status === 'completed' || u.status === 'failed') this.emit('toolFinished', this._key(u.toolCallId), u.status !== 'failed', this._toolContent(u));
        break;
      }
      case 'tool_call_update': {
        this.lastKind = 'tool';
        if (!u.toolCallId) break;
        const output = this._toolContent(u);
        if (u.status === 'completed' || u.status === 'failed') this.emit('toolFinished', this._key(u.toolCallId), u.status !== 'failed', output);
        else if (output) this.emit('toolOutput', this._key(u.toolCallId), output);
        break;
      }
      default: break;
    }
  }

  _toolContent(u) {
    const parts = (u.content ?? []).map((c) => (c.type === 'content' ? flatten(c.content) : c.type === 'diff' ? `── ${c.path ?? ''}\n${c.newText ?? ''}` : null)).filter(Boolean);
    if (!parts.length && u.rawOutput != null) return cap(text(u.rawOutput));
    return parts.length ? cap(parts.join('\n')) : null;
  }

  _request(id, method, params) {
    if (method !== 'session/request_permission') { this.rpc?.respondError(id, `Relevo no implementa ${method}`); return; }
    const tool = params.toolCall ?? {};
    const options = (params.options ?? []).filter((o) => o.optionId).map((o) => ({ id: o.optionId, label: o.name ?? o.optionId, isAllow: String(o.kind ?? '').startsWith('allow') }));
    this.emit('approval', {
      key: tool.toolCallId ? this._key(tool.toolCallId) : `${Date.now()}`,
      title: tool.title ?? t('{agent} wants to use a tool', { agent: this.agentName }),
      detail: tool.rawInput != null ? text(tool.rawInput).slice(0, 1500) : '',
      questions: null, toolName: tool.kind ?? 'acp', input: tool.rawInput && typeof tool.rawInput === 'object' ? tool.rawInput : null, text: [tool.title, typeof tool.rawInput === 'string' ? tool.rawInput : ''].filter(Boolean).join(' '),
      options: options.length ? options : [{ id: 'cancel', label: t('Cancel'), isAllow: false }],
      respond: (choice) => {
        const outcome = choice === 'cancel' || choice === 'deny' ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: choice };
        this.rpc?.respond(id, { outcome });
      },
    });
  }

  _exited(code, tail) {
    if (this.closed) return;
    this.rpc = null;
    this.ready = false;
    if (this.turnActive || (code !== 0 && code !== null)) {
      const message = tail || t('{agent} exited unexpectedly (code {code}).', { agent: this.agentName, code });
      this._fail(classify(message), message.slice(-1200));
    }
  }
}

/** ACP agents don't report quotas: signed in until a turn says otherwise. */
export async function acpProbe() {
  return { loggedIn: null, windows: [], note: t("This agent doesn't report its quota"), error: null };
}
