// Codex through its own CLI and ChatGPT login: `codex app-server` (JSON-RPC over stdio), like CodexAgent.swift
// on the Mac. Same events as ClaudeSession, so the host treats both alike.

import { spawnCLI, killTree } from './platform.mjs';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';
import { classify } from './claude.mjs';
import { t, tn, tc } from './i18n.mjs';

// «guarded»: full access under Relevo's guard. Codex asks for every command and Relevo answers at once,
// except what the guard holds for you.
const APPROVAL = { ask: 'untrusted', autoEdit: 'on-request', plan: 'on-request', full: 'never', guarded: 'untrusted' };
const SANDBOX = { ask: 'workspace-write', autoEdit: 'workspace-write', plan: 'read-only', full: 'danger-full-access', guarded: 'danger-full-access' };
const SANDBOX_POLICY = { ask: { type: 'workspaceWrite' }, autoEdit: { type: 'workspaceWrite' }, plan: { type: 'readOnly' }, full: { type: 'dangerFullAccess' }, guarded: { type: 'dangerFullAccess' } };
// experimentalApi: Daybreak (`turn/start.cyberAccessProgram`) is experimental in app-server.
const CLIENT_INFO = { clientInfo: { name: 'relevo', title: 'Relevo', version: '1.0' }, capabilities: { experimentalApi: true } };
// «daybreak_blue» → «daybreakBlue»: older catalogs spell the programs in snake case.
const camel = (s) => String(s).replace(/_(\w)/g, (_, c) => c.toUpperCase());
/** The Daybreak program a model accepts for this account (Blue first), false when it accepts none, undefined when the catalog doesn't say. */
export function daybreakOf(m) {
  const cyber = m?.availableAccessPrograms?.cyber;
  if (!Array.isArray(cyber)) return undefined;
  const list = cyber.map(camel);
  return ['daybreakBlue', 'daybreakRed'].find((p) => list.includes(p)) ?? false;
}

const cap = (s, n = 4000) => (s.length > n ? s.slice(0, n) + '\n…' : s);

// The shell program, maybe with a path (`/usr/bin/`, `C:\Program Files\Git\bin\`) and quoted as a whole.
const PROGRAM = (names) => String.raw`^(['"]?)(?:[^'"\s]*[\\/]|[A-Za-z]:\\[^'"]*\\)?(?:${names})(?:\.exe)?\1`;
const POSIX_SHELL = new RegExp(PROGRAM('(?:ba|z)?sh') + String.raw` -l?c (['"])([\s\S]*)\2$`);
const POWERSHELL = new RegExp(PROGRAM('powershell|pwsh') + String.raw`(?:\s+-(?:NoProfile|NoLogo|NonInteractive|ExecutionPolicy\s+\S+))*\s+-(?:Command|c)\s+(['"])([\s\S]*)\2$`, 'i');
const CMD = new RegExp(PROGRAM('cmd') + String.raw`\s+/[cC]\s+([\s\S]+)$`, 'i');

const unquote = (quote, s) => (quote === "'" ? s.replaceAll(`'\\''`, `'`) : s.replace(/\\(["\\$`])/g, '$1'));

/**
 * `/usr/bin/bash -lc 'cat hola.txt'` → `cat hola.txt`: Codex wraps every command in a shell. On Windows the
 * shell is PowerShell (`powershell.exe -NoProfile -Command '…'`), cmd.exe or Git Bash.
 */
/**
 * A command that only reads (searching, listing, showing files, git history): what a researcher or an
 * orchestrator runs. Anything that writes, deletes, installs, builds, starts processes or redirects output to a
 * file is not. Conservative: when in doubt, it asks.
 */
const WRITES = /(^|[^-<>=!])>{1,2}(?!&)|\b(Out-File|Set-Content|Add-Content|New-Item|Remove-Item|Move-Item|Copy-Item|Rename-Item|Clear-Content|Start-Process|Stop-Process|Invoke-WebRequest|Invoke-RestMethod|Invoke-Expression|iex|Set-ItemProperty|New-ItemProperty|Register-|Unregister-|Install-|Uninstall-)\b|\b(rm|del|erase|rmdir|rd|mkdir|md|mv|move|cp|copy|xcopy|robocopy|ren|rename|touch|chmod|chown|ln|tee|dd|kill|taskkill|shutdown|reboot|format|diskpart|reg|sc|schtasks|setx|curl|wget|scp|ssh|npm|npx|pnpm|yarn|pip|pip3|python3? -m pip|cargo|go|make|cmake|ninja|msbuild|cl|gcc|clang|docker|winget|choco|scoop|brew|apt|apt-get|powershell -c.*Set-|sed -i|perl -i)\b|\bgit\s+(?!log|show|diff|status|blame|grep|ls-files|ls-tree|rev-parse|branch\s*$|branch\s+-[av]+\s*$|describe|shortlog|cat-file|config\s+--get|worktree\s+list|for-each-ref|rev-list|merge-base|reflog|stash\s+list|remote\s+-v|count-objects|-C\s)\w/i;
const READS = /^\s*(\$\w+\s*=|rg|grep|findstr|Select-String|Get-Content|gc|cat|type|head|tail|less|more|ls|dir|Get-ChildItem|gci|tree|find|where|which|Get-Command|Get-Item|gi|Test-Path|Resolve-Path|wc|sort|uniq|echo|Write-Output|Format-|Measure-Object|git\s|sed\s+-n|awk|jq|python3? -c|node -e|stat|file|du|Split-Path|Join-Path|\$\w+\[|\(|foreach|ForEach-Object|%|Select-Object|Where-Object)/i;
/** A command that writes, deletes, installs, builds or starts something, as far as Relevo can tell. */
export function writesSomething(command) {
  return WRITES.test(String(command ?? ''));
}

export function isReadOnlyCommand(command) {
  const c = String(command ?? '').trim();
  if (!c || WRITES.test(c)) return false;
  // Every piece of a pipeline or sequence has to be a read (split outside quotes: a search pattern can hold |).
  return splitCommands(c).every((part) => READS.test(part));
}

function splitCommands(c) {
  const parts = [];
  let cur = '', quote = null;
  for (let i = 0; i < c.length; i++) {
    const ch = c[i];
    if (quote) { cur += ch; if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if (ch === ';' || ch === '|' || (ch === '&' && c[i + 1] === '&')) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
      if ((ch === '|' && c[i + 1] === '|') || ch === '&') i++;
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

export function shellCommand(command) {
  if (typeof command !== 'string') return command;
  const s = command.trim();
  let m = POSIX_SHELL.exec(s) ?? POWERSHELL.exec(s);
  if (m) return unquote(m[2], m[3]);
  m = CMD.exec(s);
  if (m) return /^"[\s\S]*"$/.test(m[2]) ? m[2].slice(1, -1) : m[2];
  return command;
}

function toDate(v) {
  if (v == null) return null;
  if (typeof v === 'number') return v > 1e12 ? v / 1000 : v;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t / 1000;
}

function windowLabel(minutes) {
  if (minutes >= 10_000 && minutes <= 10_100) return t('Week');
  if (minutes % 1440 === 0) return `${minutes / 1440} d`;
  if (minutes % 60 === 0) return `${minutes / 60} h`;
  return `${minutes} min`;
}

export function codexWindows(rl = {}) {
  const out = [];
  for (const key of ['primary', 'secondary']) {
    const w = rl[key];
    if (!w || typeof w.usedPercent !== 'number') continue;
    out.push({ id: key, label: windowLabel(w.windowDurationMins ?? (key === 'primary' ? 300 : 10080)), percent: w.usedPercent, resetsAt: toDate(w.resetsAt) });
  }
  return out;
}

const planName = (p) => (p ? p[0].toUpperCase() + p.slice(1) : null);

/** Line-delimited JSON-RPC without the "jsonrpc" field, as `codex app-server` speaks it. */
class RPC extends EventEmitter {
  constructor(bin, cwd, env) {
    super();
    this.next = 1;
    this.pending = new Map();
    this.tail = '';
    this.proc = spawnCLI(bin, ['app-server'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stdin.on('error', () => {});
    this.proc.stderr.on('data', (d) => { this.tail = (this.tail + d).slice(-4000); });
    this.proc.on('error', (e) => { this.tail = e.message; });
    this.proc.on('exit', (code) => {
      for (const cb of this.pending.values()) cb({ message: this.tail.trim() || t('codex exited (code {code})', { code }) }, null);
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
        if (cb) cb(o.error ?? null, o.result ?? null);
      }
    });
  }
  _send(obj) { if (this.proc.stdin.writable) this.proc.stdin.write(JSON.stringify(obj) + '\n'); }
  request(method, params) {
    const id = this.next++;
    return new Promise((resolve) => {
      this.pending.set(id, (error, result) => resolve({ error, result }));
      this._send(params === undefined ? { id, method } : { id, method, params });
    });
  }
  notify(method, params) { this._send(params === undefined ? { method } : { method, params }); }
  respond(id, result) { this._send({ id, result }); }
  respondError(id, message) { this._send({ id, error: { code: -32601, message } }); }
  kill() { try { this.proc.stdin.end(); } catch {} killTree(this.proc); }
}

export class CodexSession extends EventEmitter {
  /** `cyber`: a function giving the Daybreak program for the next turn (null: Codex decides). */
  constructor({ bin, cwd, env, model, effort, mode, resumeId, guarded = false, cyber = null }) {
    super();
    Object.assign(this, { bin, cwd, env, model: model === 'default' ? '' : model, effort, mode, resumeId, guarded, cyber });
    this.rpc = null;
    this.threadId = null;
    this.turnId = null;
    this.ready = false;
    this.queued = [];
    this.turnActive = false;
    this.closed = false;
    this.reported = false;
    this.lastActive = Date.now();
    this.latestTotal = null;
    this.baseline = null;
  }

  get alive() { return !!this.rpc && !this.closed; }

  async start() {
    const rpc = new RPC(this.bin, this.cwd, this.env);
    this.rpc = rpc;
    this.ready = false;
    rpc.on('notification', (m, p) => { if (this.rpc === rpc) this._notification(m, p); });
    rpc.on('request', (id, m, p) => { if (this.rpc === rpc) this._request(id, m, p); });
    rpc.on('exit', (code, tail) => { if (this.rpc === rpc) this._exit(code, tail); });
    this.emit('status', t('Connecting to {agent}…', { agent: 'Codex' }));
    const init = await rpc.request('initialize', CLIENT_INFO);
    if (init.error) { this._fail(t("{agent} didn't start: {error}", { agent: 'Codex', error: init.error.message })); return; }
    rpc.notify('initialized');
    const params = { cwd: this.cwd, approvalPolicy: APPROVAL[this._policy()], sandbox: SANDBOX[this._policy()] };
    if (this.model) params.model = this.model;
    const resuming = !!this.resumeId;
    const r = await rpc.request(resuming ? 'thread/resume' : 'thread/start', resuming ? { ...params, threadId: this.resumeId } : params);
    if (r.error || !r.result?.thread?.id) {
      if (resuming) {
        this.resumeId = null;
        this.emit('failure', { kind: 'sessionLost', message: t("Couldn't resume the Codex thread: {error}", { error: r.error?.message ?? t('unexpected response') }), resetsAt: null });
        if (this.turnActive) { this.turnActive = false; this.emit('turnFinished'); }
        this.queued = [];
        return;
      }
      this._fail(r.error?.message ?? t('Unexpected response from Codex when creating the thread.'));
      return;
    }
    this.threadId = this.resumeId = r.result.thread.id;
    this.ready = true;
    this.emit('session', this.threadId);
    const pending = this.queued;
    this.queued = [];
    for (const text of pending) this._turn(text);
  }

  send(text) {
    this.turnActive = true;
    this.reported = false;
    this.lastActive = Date.now();
    this.emit('status', t('{agent} is working…', { agent: 'Codex' }));
    if (this.ready && this.alive) this._turn(text);
    else {
      this.queued.push(text);
      if (!this.alive) { this.closed = false; this.start(); }
    }
  }

  async _turn(text) {
    this.baseline = this.latestTotal;
    const params = {
      threadId: this.threadId, input: [{ type: 'text', text, text_elements: [] }],
      approvalPolicy: APPROVAL[this._policy()], sandboxPolicy: SANDBOX_POLICY[this._policy()],
    };
    if (this.model) params.model = this.model;
    if (this.effort) params.effort = this.effort;
    const cyber = this.cyber?.();
    if (cyber) params.cyberAccessProgram = cyber;
    const r = await this.rpc?.request('turn/start', params);
    if (r?.error) this._fail(r.error.message);
    else if (r?.result?.turn?.id) this.turnId = r.result.turn.id;
  }

  interrupt() {
    if (this.threadId && this.turnId) this.rpc?.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId });
  }

  /**
   * A message for the turn that is running, without cutting it (app-server `turn/steer`): the agent reads it at
   * its next step and keeps what it was doing. False when there is no turn to steer or this Codex refuses (an
   * older one doesn't know the request): the caller then cuts the turn, as before.
   */
  async steer(text) {
    if (!this.rpc || !this.threadId || !this.turnId || !this.turnActive) return false;
    try {
      const r = await this.rpc.request('turn/steer', { threadId: this.threadId, expectedTurnId: this.turnId, input: [{ type: 'text', text, text_elements: [] }] });
      if (r?.error) return false;
      if (r?.result?.turnId) this.turnId = r.result.turnId;
      this.lastActive = Date.now();
      return true;
    } catch { return false; }
  }
  /**
   * Codex's own compaction (app-server `thread/compact/start`): it summarises the thread in place, as a turn of its
   * own (turn/started, a contextCompaction item, turn/completed). False when there is no thread or this Codex
   * refuses: the caller then renews the session its own way.
   */
  async compact() {
    if (!this.rpc || !this.ready || !this.threadId || this.turnActive) return false;
    this.compacting = true;
    this.turnActive = true;
    this.reported = false;
    try {
      const r = await this.rpc.request('thread/compact/start', { threadId: this.threadId });
      if (!r?.error) return true;
    } catch {}
    this.compacting = false;
    this.turnActive = false;
    return false;
  }
  setMode(mode) { this.mode = mode; }
  _policy() { return this.mode === 'full' && this.guarded ? 'guarded' : this.mode; }
  setModel(model) { this.model = model === 'default' ? '' : model; }
  setEffort(effort) { this.effort = effort; }

  async refreshUsage() {
    const r = await this.rpc?.request('account/rateLimits/read');
    const rl = r?.result?.rateLimits;
    if (rl) this.emit('usage', { windows: codexWindows(rl), plan: planName(rl.planType) });
  }

  close(keepSession = false) {
    if (!keepSession) this.closed = true;
    const rpc = this.rpc;
    this.rpc = null;
    this.ready = false;
    rpc?.kill();
  }

  _fail(message, kind) {
    if (!this.reported) {
      this.reported = true;
      this.emit('failure', { kind: kind ?? classify(message), message, resetsAt: null });
    }
    if (this.turnActive) { this.turnActive = false; this.emit('turnFinished'); }
  }

  _notification(method, p) {
    this.lastActive = Date.now();
    switch (method) {
      case 'turn/started': this.turnId = p.turn?.id ?? this.turnId; break;
      case 'item/started': this._itemStarted(p.item ?? {}); break;
      case 'item/agentMessage/delta': if (p.itemId && p.delta) this.emit('textDelta', p.itemId, p.delta); break;
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': if (p.itemId && p.delta) this.emit('reasoningDelta', p.itemId, p.delta); break;
      case 'item/commandExecution/outputDelta': if (p.itemId && p.delta) this.emit('toolOutput', p.itemId, p.delta); break;
      case 'item/completed': this._itemCompleted(p.item ?? {}); break;
      case 'turn/completed': {
        if (p.turn?.status === 'failed') this._turnError(p.turn.error);
        if (this.compacting) { this.compacting = false; this.emit('compacted', { ok: p.turn?.status !== 'failed' }); }
        this.turnActive = false;
        this._tokens();
        this.emit('turnFinished');
        this.refreshUsage();
        break;
      }
      case 'thread/tokenUsage/updated': {
        const total = p.tokenUsage?.total, last = p.tokenUsage?.last;
        if (!total) break;
        if (!this.baseline) this.baseline = last ? sub(total, last) : total;
        this.latestTotal = total;
        if (last) this.emit('context', (last.inputTokens ?? 0) + (last.outputTokens ?? 0), p.tokenUsage.modelContextWindow ?? null, true, last.cachedInputTokens ?? null);
        break;
      }
      case 'error':
        if (p.willRetry) {
          const why = String(p.error?.message ?? '').trim();
          this.emit('status', t('Codex is retrying: {why}', { why }));
          // In the thread too, once per turn: a turn that hangs on a model that doesn't answer leaves a trace.
          if (this.retryNoted !== this.turnId) { this.retryNoted = this.turnId; this.emit('notice', `${t('Codex is retrying the connection to the model')}${why ? `: ${why.slice(0, 200)}` : ''}`); }
        }
        else this._turnError(p.error);
        break;
      case 'account/rateLimits/updated': {
        const windows = codexWindows(p.rateLimits);
        if (windows.length) this.emit('usage', { windows, plan: planName(p.rateLimits?.planType) });
        break;
      }
      case 'thread/compacted': this._compacted(); break;
      case 'model/rerouted': if (p.toModel ?? p.model) this.emit('notice', t('Codex switched to the model {model}', { model: p.toModel ?? p.model })); break;
    }
  }

  /**
   * It compacted: what Relevo asked for (said once, as the turn ends), or by itself (a notice, once per turn: one
   * compaction comes as two events, so a team's task counts it once per turn too).
   */
  _compacted() {
    if (this.compacting) { this.compacting = false; this.compactNoted = this.turnId; this.emit('compacted', { ok: true }); return; }
    if (this.compactNoted === this.turnId) return;
    this.compactNoted = this.turnId;
    this.emit('notice', t('{agent} compacted the context', { agent: 'Codex' }));
    this.emit('selfCompacted');
  }

  _turnError(err) {
    if (this.reported) return;
    this.reported = true;
    const message = err?.message ?? t('{agent} returned an error.', { agent: 'Codex' });
    let kind = classify(message);
    const info = err?.codexErrorInfo;
    if (['usageLimitExceeded', 'rateLimitExceeded', 'sessionBudgetExceeded'].includes(info)) kind = 'limit';
    if (info === 'unauthorized') kind = 'auth';
    if (['serverOverloaded', 'policyCapacityUnavailable', 'flexUnavailable'].includes(info)) kind = 'unavailable';
    this.emit('failure', { kind, message, resetsAt: null });
  }

  // The titles «Editar …» stay in Spanish: a handoff's summary of a turn finds the files a turn changed by that
  // word (EDIT in handoff.mjs).
  _itemStarted(item) {
    if (!item.id) return;
    switch (item.type) {
      case 'commandExecution': this.emit('toolStarted', item.id, 'Shell', shellCommand(item.command) ?? t('command'), { command: item.command }); break;
      case 'fileChange': {
        const paths = (item.changes ?? []).map((c) => c.path).filter(Boolean).map((p) => p.split('/').pop());
        this.emit('toolStarted', item.id, tc('tool', 'Edit'), paths.length ? `Editar ${paths.join(', ')}` : 'Editar ficheros');
        break;
      }
      case 'mcpToolCall': this.emit('toolStarted', item.id, 'MCP', `${item.server ?? 'mcp'}.${item.tool ?? 'tool'}`); break;
      case 'dynamicToolCall': this.emit('toolStarted', item.id, item.tool ?? t('Tool'), item.tool ?? t('Tool')); break;
      case 'webSearch': this.emit('toolStarted', item.id, 'Web', t('Search “{query}”', { query: item.query ?? '' })); break;
    }
  }

  _itemCompleted(item) {
    if (!item.id) return;
    switch (item.type) {
      case 'agentMessage': case 'plan': if (item.text) this.emit('textFinal', item.id, item.text); break;
      case 'reasoning': {
        const text = [...(item.summary ?? []), ...(item.content ?? [])].join('\n\n');
        if (text) this.emit('reasoningFinal', item.id, text);
        break;
      }
      case 'commandExecution': {
        const exit = item.exitCode;
        const failed = item.status === 'failed' || item.status === 'declined' || (exit ?? 0) !== 0;
        let out = item.aggregatedOutput ?? '';
        if (exit != null && exit !== 0) out += `\n(${t('exit code {code}', { code: exit })})`;
        this.emit('toolFinished', item.id, !failed, cap(out));
        break;
      }
      case 'fileChange': {
        const diff = (item.changes ?? []).map((c) => `── ${c.path ?? ''}\n${c.diff ?? ''}`).join('\n');
        this.emit('toolFinished', item.id, item.status !== 'failed' && item.status !== 'declined', cap(diff));
        break;
      }
      case 'mcpToolCall': this.emit('toolFinished', item.id, !item.error, cap(JSON.stringify(item.error ?? item.result?.content ?? ''))); break;
      case 'dynamicToolCall': this.emit('toolFinished', item.id, item.success !== false, ''); break;
      case 'webSearch': this.emit('toolFinished', item.id, true, ''); break;
      case 'contextCompaction': this._compacted(); break;
    }
  }

  _request(id, method, p) {
    // These labels stay in Spanish: the iPhone app tells an allowed request by a resolution that starts with
    // «Permitir» (TranscriptItemView.swift), and the resolution is the label of the option chosen.
    const options = [
      { id: 'accept', label: 'Permitir', isAllow: true },
      { id: 'acceptForSession', label: 'Permitir en esta sesión', isAllow: true },
      { id: 'decline', label: 'Denegar', isAllow: false },
    ];
    const respond = (choice) => this.rpc?.respond(id, { decision: choice });
    // Codex fixes the approval policy when a turn starts: a mode chosen since (full access, or auto-edit for
    // file changes) applies right away to what the running turn asks.
    if (this.mode === 'full' && !this.guarded && /requestApproval$/.test(method)) { respond('accept'); return; }
    if (this.mode === 'autoEdit' && method === 'item/fileChange/requestApproval') { respond('accept'); return; }
    if (method === 'item/commandExecution/requestApproval') {
      const detail = [p.reason, p.cwd && t('In {folder}', { folder: p.cwd })].filter(Boolean).join('\n');
      this.emit('approval', { key: p.approvalId ?? p.itemId ?? String(id), title: t('Run: {command}', { command: shellCommand(p.command) ?? t('command') }), detail, options, questions: null, respond, toolName: 'commandExecution', command: shellCommand(p.command) ?? '', cwd: p.cwd ?? null });
    } else if (method === 'item/fileChange/requestApproval') {
      const detail = [p.reason, p.grantRoot && t('Allow writing in {folder}', { folder: p.grantRoot })].filter(Boolean).join('\n');
      this.emit('approval', { key: p.itemId ?? String(id), title: t('Apply changes to files'), detail, options, questions: null, respond, toolName: 'fileChange', grantRoot: p.grantRoot ?? null });
    } else if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
      this.rpc?.respond(id, { decision: 'denied' });
    } else {
      this.rpc?.respondError(id, `Relevo no soporta ${method}`);
    }
  }

  _tokens() {
    const total = this.latestTotal;
    if (!total) return;
    const d = sub(total, this.baseline ?? {});
    this.baseline = total;
    const tokens = (d.inputTokens ?? 0) + (d.outputTokens ?? 0);
    if (tokens > 0) this.emit('tokens', { tokens, cacheShare: d.inputTokens ? (d.cachedInputTokens ?? 0) / tokens : null, cost: null });
  }

  _exit(code, tail) {
    this.rpc = null;
    this.ready = false;
    if (this.closed) return;
    if (this.turnActive || code !== 0) {
      if (this.turnActive || (code !== null && code !== 143 && code !== -15)) this._fail(tail || t('{agent} exited unexpectedly (code {code}).', { agent: 'Codex', code }));
    }
    this.emit('exit', code);
  }
}

function sub(a, b) {
  const out = {};
  for (const k of ['inputTokens', 'cachedInputTokens', 'outputTokens', 'reasoningOutputTokens']) out[k] = (a[k] ?? 0) - (b[k] ?? 0);
  return out;
}

/** Login, plan, limits and models through app-server, without a model call. */
export async function codexProbe({ bin, env, cwd }) {
  const status = { loggedIn: null, email: null, plan: null, windows: [], error: null, note: null, models: null };
  let rpc;
  try { rpc = new RPC(bin, cwd, env); } catch (e) { status.error = e.message; return status; }
  const timeout = setTimeout(() => rpc.kill(), 30_000);
  try {
    const init = await rpc.request('initialize', CLIENT_INFO);
    if (init.error) { status.error = init.error.message; return status; }
    rpc.notify('initialized');
    const acc = await rpc.request('account/read', {});
    const keyed = acc.result?.account?.type === 'apiKey';
    if (acc.result?.account) {
      status.loggedIn = true;
      status.email = acc.result.account.email ?? null;
      status.plan = keyed ? t('OpenAI API · pay-per-use') : planName(acc.result.account.planType);
      if (keyed) status.payPerUse = true;
      // OpenAI doesn't tell an API key its balance: what it spent is in Usage (estimated from the tokens).
      if (keyed) status.note = t("No 5 h or weekly limits: every token is charged. OpenAI doesn't tell an API key its balance; the estimated spend is in Usage and on this card.");
    } else {
      status.loggedIn = false;
      status.error = t('Not signed in: run “relevo-host login {provider}” on the host', { provider: 'codex' });
    }
    if (status.loggedIn && !keyed) {
      const rl = await rpc.request('account/rateLimits/read');
      if (rl.result?.rateLimits) {
        status.windows = codexWindows(rl.result.rateLimits);
        status.plan ??= planName(rl.result.rateLimits.planType);
      }
      const credits = rl.result?.rateLimitResetCredits?.availableCount;
      if (credits > 0) status.note = tn(credits, '{n} limit reset available', '{n} limit resets available');
    }
    const models = await rpc.request('model/list', {});
    const list = (models.result?.data ?? []).filter((m) => !m.hidden).map((m) => ({
      id: m.model ?? m.id, name: m.displayName ?? m.model ?? m.id, detail: m.description ?? null,
      efforts: (m.supportedReasoningEfforts ?? []).map((e) => e.reasoningEffort).filter(Boolean),
      defaultEffort: m.defaultReasoningEffort ?? null, daybreak: daybreakOf(m),
    })).filter((m) => m.id).map((m) => ({ ...m, efforts: m.efforts.length ? m.efforts : null }));
    if (list.length) status.models = list;
  } finally {
    clearTimeout(timeout);
    rpc.kill();
  }
  return status;
}
