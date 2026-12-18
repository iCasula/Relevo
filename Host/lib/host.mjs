// The headless Relevo host: projects, threads and agents on this machine, served to Relevo Companion with
// the same messages as the Mac app. JSON shapes follow Swift's synthesized Codable (RelevoProtocol):
// enum cases are `{ "case": { "label": value } }`, unlabeled values use `_0`, dates are Unix seconds and
// UUIDs uppercase strings.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createCompanionServer } from './transport.mjs';
import { killTree, spawnCLI } from './platform.mjs';
import { ClaudeSession, FakeSession, probe, fakeProbe } from './claude.mjs';
import { CodexSession, codexProbe } from './codex.mjs';
import { handoffText, catchUpText, saveTrace } from './handoff.mjs';
import * as gitops from './gitops.mjs';
import { listDirectory, readThreadImage, isTextFile } from './files.mjs';
import { usageReport } from './usage.mjs';
import { LoginSession } from './login.mjs';
import { quickCompletion, cleanTitle } from './quick.mjs';
import { buildAccount, modelList, API_PRESETS, ACP_PRESETS, TYPES, SUBSCRIPTION_TYPES, isSubscription } from './accounts.mjs';
import { Teams, fallbackOf, REFRESH, orderFlood, taskEffortFor, blankCommands, isPaused } from './team.mjs';
import { checkRequest, guardRoots } from './guard.mjs';
import { APNs, validKey } from './apns.mjs';
import { ActivityPusher } from './liveactivity.mjs';
import { readableStatus } from './statusline.mjs';
import { diffSnapshot } from '../ui/state.mjs';
// `t` is a thread throughout this file: the translation functions are used as i18n.t(), i18n.tn(), i18n.tc().
import * as i18n from './i18n.mjs';

const PROTOCOL_VERSION = 1;
const MAX_STORED_ITEMS = 1500;
// A thread is written when it has been quiet for a moment, and in any case this long after its first unsaved
// change: an agent that never stops writing (a long answer, a build's output) is on disk too.
const SAVE_QUIET_MS = 1000;
const SAVE_MAX_WAIT_MS = 5000;
const SENT_ITEMS = 400;
const IDLE_CLOSE_MS = 15 * 60_000;
const PROBE_EVERY_MS = 10 * 60_000;
const STALE_AFTER_S = 120;
const CODEX_SESSIONS_DAYS = 30;
const SKIP_DIRS = new Set(['$RECYCLE.BIN', 'System Volume Information', 'lost+found']);
const MODES = new Set(['ask', 'autoEdit', 'full', 'plan']);
const PLAN_MODES = new Set(['ask', 'mostQuota', 'chain', 'wait', 'smart']);
/** Providers whose CLI can pick up an earlier session by its id, to go back to it without a full handoff. */
const RESUMABLE = (a) => a && (a.kind === 'claude' || a.kind.startsWith('api:') || a.kind === 'codex');
/** Going back to a provider resumes its own session if it left it less than this ago (seconds). */
const RESUME_WITHIN = 12 * 3600;
/** A thread waiting for quota with no reset time looks again this often (seconds). */
const QUOTA_POLL = 300;
/**
 * A model change you asked for, once the agent is free: 1 s after its turn ends; after its background job
 * ends, long enough for the turn that job wakes up (to say what came of it) to start first (seconds).
 */
const SWITCH_QUIET = Number(process.env.RELEVO_SWITCH_QUIET ?? 1);
const SWITCH_AFTER_JOB = Number(process.env.RELEVO_SWITCH_AFTER_JOB ?? 10);

/**
 * How well a model fits a role, from its name: «heavy» (executors: the strongest) or «light» (orchestrator,
 * researcher: cheap and quick but able).
 */
/** A model's family, from its name: claude, gpt, gemini, deepseek… (null if it can't tell). */
export function family(id, name = '') {
  const n = `${id ?? ''} ${name ?? ''}`.toLowerCase();
  if (/claude|opus|sonnet|haiku/.test(n)) return 'claude';
  if (/gpt|codex|daybreak|\bo\d/.test(n)) return 'gpt';
  if (/gemini|flash/.test(n)) return 'gemini';
  if (/deepseek/.test(n)) return 'deepseek';
  if (/qwen|kimi|glm|grok|llama|mistral/.test(n)) return n.match(/qwen|kimi|glm|grok|llama|mistral/)[0];
  return null;
}

export function modelScore(m, tier) {
  const n = `${m.id} ${m.name ?? ''}`.toLowerCase();
  const heavy = [[/opus/, 100], [/gpt-?6|terra/, 95], [/flash-?lite|lite/, 30], [/flash/, 45], [/haiku/, 40], [/mini|luna|nano/, 35], [/\bpro\b|-pro/, 85], [/sonnet/, 82], [/gpt-?5|codex/, 78], [/default/, 65]];
  const light = [[/flash-?lite/, 85], [/flash/, 100], [/haiku/, 95], [/mini|luna|nano|lite/, 90], [/sonnet/, 70], [/gpt-?5/, 60], [/default/, 55], [/opus|gpt-?6|terra|\bpro\b|-pro/, 30]];
  for (const [re, score] of tier === 'light' ? light : heavy) if (re.test(n)) return score;
  return 60;
}
/** What this host does beyond the shared protocol; clients show those controls only when listed. */
/**
 * Idle renewal: seconds an agent must have been idle, the end of the window in which its context is still in the
 * provider's prompt cache (for a five-minute cache: later by as much as a longer one lasts, see _cacheTtl), and
 * how big the context must be to be worth it (this share of the size at which it would be renewed anyway, never
 * under `minContext` tokens).
 */
export const IDLE_RENEW = { after: 210, until: 290, share: 0.5, minContext: 60_000 };
/** How long a provider keeps a prompt in its cache, in seconds: Claude with a subscription, the rest (see _cacheTtl). */
export const CACHE_TTL = { claudePlan: 3600, other: 300 };
/**
 * Compacting a session with the agent's own command (see _compact): not again within this many seconds of the last
 * one (a context still too big after it gets a handoff note and a fresh session instead), and given up after this
 * long without its end.
 */
export const COMPACT = { again: 600, timeout: 600 };
/**
 * What reaches you as a notification (your iPhone, the desktop), by the «Notifications» switches of each host. On unless
 * you turn it off: what asks you for something, and a team stopped for good. The rest is news for when you come in.
 */
export const NOTIFY_DEFAULTS = { pedir: true, permiso: true, parado: true, hito: false, auditoria: false, corte: false };

/** The switch a push belongs to, by its kind (some carry a suffix that tells repeats apart). null: always sent. */
export function notifyGroup(kind) {
  const k = String(kind ?? '');
  if (k === 'pedir') return 'pedir';
  if (k === 'guard' || k === 'approval') return 'permiso';
  if (k.startsWith('parado-turno')) return 'corte';
  if (k.startsWith('parado') || k.startsWith('vacio') || k === 'pausa') return 'parado';
  if (k === 'hito') return 'hito';
  if (k === 'auditoria') return 'auditoria';
  return null;
}

export const HOST_FEATURES = ['notifyKinds', 'hostUpdate', 'teamChores', 'steer', 'renewIdle', 'askUser', 'effortSwitch', 'teamWorkDirs', 'daybreak', 'teamBoard', 'teamAudit', 'teamAuditModes', 'taskEffort', 'codexKey', 'hideAccounts', 'subscribeLimit', 'teamParked', 'teamGit', 'grok', 'teams', 'projects', 'threads', 'git', 'images', 'usage', 'login', 'settings', 'limitPlans', 'history', 'titles', 'accounts',
  'turns', 'worktrees', 'pullRequests', 'suggest', 'quickActions', 'attachments', 'fileAttachments', 'teamRename', 'teamDecisions', 'teamMemory', 'smartFallback', 'teamBudget', 'teamHeld', 'guard', 'push', 'waitHere', 'leadApproves', 'leadForcePush', 'renewSessions', 'earlySwitch', 'renewPerAgent', 'renewNow', 'teamAsks', 'sendAck', 'editQueued', 'cleanSession', 'hideItems', 'threadOrder', 'teamMemberPause'];
/**
 * A long session rereads its whole context every turn (most of what a subscription spends): past this many tokens
 * the agent writes a handoff note and goes on in a fresh session. 0: only when it's nearly full (REFRESH.cap).
 */
export const RENEW_DEFAULT = 400_000;
/**
 * What a team member's model calls may carry (see _agentEnv): where Claude Code compacts inside a turn, the longest
 * command output it keeps (characters; Claude Code's own default is 30,000) and file read (tokens; 25,000), and
 * where an Antigravity executor or researcher compacts (agy's spelling).
 */
export const TEAM_LIMITS = { compactWindow: 200_000, commandOutput: 15_000, fileRead: 12_000, agyCompactAt: '150K' };
export const RENEW_CHOICES = [0, 100_000, 150_000, 250_000, 400_000];
const IMAGE_UPLOAD = /\.(png|jpe?g|gif|webp)$/i;
const MAX_UPLOAD = 10 << 20;
/** An attached file's name as it is kept: its last part (of a Windows path too), with nothing a shell or a path reads. */
const uploadName = (name) => String(name).split(/[\\/]/).pop().replace(/[^\w.-]+/g, '_').slice(-60);

/** Providers this host can run. Each account is one provider with its own CLI login on this machine. */
export const PROVIDERS = {
  claude: {
    kind: 'claude', name: 'Claude', agentName: 'Claude Code', symbol: 'asterisk', tint: '#D97857', Session: ClaudeSession, probe,
    models: [{ id: 'default', name: 'Default' }, { id: 'opus', name: 'Opus' }, { id: 'sonnet', name: 'Sonnet' }, { id: 'haiku', name: 'Haiku' }],
  },
  codex: {
    kind: 'codex', name: 'Codex', agentName: 'Codex', symbol: 'hexagon', tint: '#12A380', Session: CodexSession, probe: codexProbe,
    models: [{ id: 'default', name: 'Default' }],
  },
  antigravity: { name: 'Gemini' },
  grok: { name: 'Grok Build' },
};

const uuid = () => crypto.randomUUID().toUpperCase();
const now = () => Date.now() / 1000;
const uuidFrom = (s) => {
  const h = crypto.createHash('sha1').update(s).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`.toUpperCase();
};
/**
 * Why a second subscription of a provider is refused. A plan's limits are meant for one person's ordinary use,
 * so Relevo runs one subscription per provider; pay-per-use API keys are a different thing and can be added.
 */
const oneSubscription = (existing) => i18n.t("Relevo runs one subscription per provider, and you already have “{name}”. A plan's limits are meant for one person's ordinary use: work isn't spread over two subscriptions of the same provider. If you need more capacity, add a pay-per-use API key.", { name: existing });

/** The title of a thread nobody has written in yet, in any language a host has used. */
export const isUntitled = (title) => title === 'New thread' || title === 'Nuevo hilo';

/** Drops null/undefined fields so optionals are simply absent, as Swift encodes them. */
const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined));
/** Antigravity's family for a model: Claude and GPT share a quota, Gemini (and the default) has its own. */
export const quotaFamily = (model) => (/^(claude|gpt)/i.test(model || '') ? 'claude' : 'gemini');

/** The quota windows that count for a model: on Antigravity only its family's (if agy names them). */
export function windowsFor(a, model) {
  const all = a?.status?.windows ?? [];
  if (a?.kind !== 'gemini' || model === undefined) return all;
  const re = quotaFamily(model) === 'claude' ? /claude|gpt/i : /gemini/i;
  const mine = all.filter((w) => re.test(`${w.id} ${w.label}`));
  return mine.length ? mine : all;
}

/** «18:40», or «Tue 18:40» when it's not within the next day. */
const clock = (sec) => new Date(sec * 1000).toLocaleString(i18n.locale(), sec - Date.now() / 1000 > 20 * 3600 ? { weekday: 'short', hour: '2-digit', minute: '2-digit' } : { hour: '2-digit', minute: '2-digit' });

const remoteWindow = (w) => clean({ id: w.id, label: w.label, percent: w.percent, resetsAt: w.resetsAt, detail: w.detail });

/** Private to this user: state.json holds the pairing secret and threads hold transcripts. */
function writeJSONAtomic(file, value) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  // Windows refuses to replace a file another process (an antivirus, a backup) has open for a moment.
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(tmp, file); return; } catch (e) {
      if (attempt >= 4 || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1));
    }
  }
}

function freeBytes(dir) {
  try { const s = fs.statfsSync(dir); return s.bavail * s.bsize; } catch { return Infinity; }
}

/** Deletes files under `dir` not modified since `cutoff` (ms). */
function prune(dir, cutoff) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    try {
      if (e.isDirectory()) prune(p, cutoff);
      else if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { force: true });
    } catch {}
  }
}

export function localAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    // Linux bridges and containers; on Windows, Hyper-V/WSL switches and other virtual machines' adapters.
    if (/^(lo|docker|br-|veth|virbr|cni|flannel)/.test(name) || /^vEthernet|VirtualBox|VMware|Loopback/i.test(name)) continue;
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254')) out.push(a.address);
  }
  return [...new Set(out)].sort();
}

export class Host {
  constructor(config) {
    this.config = config;
    this.peers = new Set();
    // Push notifications to paired iPhones through APNs (with the user's own key), when an agent needs them.
    this.apns = new APNs(() => this._apnsConfig(), (m) => this.log(m));
    this.pushSent = new Map(); // "thread|kind" → when, so one event doesn't notify twice
    // And the Live Activity, kept current through APNs while the app is closed.
    this.activityPush = new ActivityPusher({
      apns: this.apns,
      regs: () => { this.state.push ??= { devices: {} }; return (this.state.push.activities ??= {}); },
      save: () => this._saveState(),
      connected: () => new Set([...this.peers].map((p) => p.deviceId).filter(Boolean)),
      getState: () => this._activity(),
      hostName: () => this.config.name,
      log: (m) => this.log(m),
    });
    this.threads = new Map();
    this.agents = new Map(); // threadId -> session
    this.runtime = new Map(); // threadId -> live state
    this.projectsCache = { at: 0, list: [] };
    for (const dir of [config.dataDir, config.threadsDir, config.claudeConfigDir, config.codexHome, config.tmpDir, config.cacheDir, config.projectsRoot]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    this.interrupted = new Set(); // threads whose turn the last stop cut (see _wasCut)
    this._loadState();
    this.teams = new Teams(this);
    this._limitClaudeHousekeeping();
  }

  _uuid() { return uuid(); }

  // MARK: - Persistence

  _loadState() {
    const file = path.join(this.config.dataDir, 'state.json');
    let s = {};
    try { s = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
      // Starting over would change the pairing key and lose every thread: only when there's no state yet.
      if (e.code !== 'ENOENT') {
        try {
          s = JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8'));
          this.log(`state.json unreadable (${e.message}); using the previous copy (state.json.bak)`);
        } catch {
          throw new Error(`Can't read ${file} (${e.message}). Fix or remove it (a new one means pairing again).`);
        }
      }
    }
    const created = !s.serverId || !s.secret;
    s.serverId ??= `relevo-${crypto.randomBytes(4).toString('hex')}`;
    s.secret ??= crypto.randomBytes(32).toString('base64');
    s.settings ??= {};
    s.extraProjects ??= [];
    s.hiddenProjects ??= [];
    s.shelvedProjects ??= []; // hidden in the apps' lists, threads kept (hiddenProjects are the ones removed from Relevo)
    s.quickActions ??= {};
    // One account per provider; the first version had only Claude (`accountId`, `models`).
    s.accounts ??= {};
    if (s.accountId) { s.accounts.claude ??= s.accountId; delete s.accountId; }
    s.models = Array.isArray(s.models) ? { claude: s.models } : (s.models ?? {});
    s.threads ??= [];
    this.state = s;

    // Subscriptions: one per installed provider the first time (keeping the ids and sign-in folders of the
    // single-account versions), then as added, edited and removed from the apps.
    if (!Array.isArray(s.accountList)) {
      s.accountList = this.config.providers.map(({ provider }) => ({
        id: s.accounts[provider] ?? uuid(), type: provider, name: PROVIDERS[provider].name,
        home: provider === 'claude' ? this.config.claudeConfigDir : this.config.codexHome,
      }));
    }
    // A model saved without its id (a state edited by hand) left the iPhone without the whole snapshot.
    for (const def of s.accountList) {
      if (def.models === undefined) continue;
      const models = modelList(def.models);
      if (models.length) def.models = models; else delete def.models;
    }
    this._buildAccounts();

    for (const meta of s.threads) {
      let stored = { items: [], totalItems: 0 };
      try { stored = JSON.parse(fs.readFileSync(path.join(this.config.threadsDir, `${meta.id}.json`), 'utf8')); } catch {}
      // A turn can't still be running after a restart: settle what was left open.
      for (const item of stored.items) {
        if (item.kind === 'tool' && item.toolState === 'running') item.toolState = 'failed';
        if (item.kind === 'approval' && !item.resolution) item.resolution = i18n.t('No answer (the host restarted)');
      }
      const t = { ...meta, items: stored.items, totalItems: stored.totalItems ?? stored.items.length, queued: meta.queued ?? [] };
      if (!this.accountsById.has(t.accountId)) t.accountId = this.accounts[0]?.id;
      this.threads.set(meta.id, t);
      if (this._wasCut(t)) this.interrupted.add(t.id);
    }
    // `pair` and other one-off commands read the state; only the service (or a brand-new state) writes it.
    if (!this.config.readOnly || created) this._saveState();
  }

  /**
   * The thread's last turn was cut by the host stopping (a restart, an update that didn't wait, a crash): it
   * started and never finished. Recent turns only, and never a turn that was itself such a resumption.
   */
  _wasCut(t) {
    let u = null;
    for (let i = t.items.length - 1; i >= 0 && !u; i--) if (t.items[i].kind === 'user') u = t.items[i];
    if (!u || u.done) return false;
    if (now() - (u.date ?? 0) > 12 * 3600) return false;
    if (u.from?.label === 'reinicio') {
      // A resumption cut again: carry on if it had been working a while; one that died right away (a turn
      // that brings the host down) or the third in a row is left alone, so it can't loop.
      const ranFor = (t.items[t.items.length - 1]?.date ?? u.date) - u.date;
      const users = t.items.filter((i) => i.kind === 'user');
      let streak = 0;
      for (let i = users.length - 1; i >= 0 && users[i].from?.label === 'reinicio'; i--) streak++;
      if (ranFor < 120 || streak >= 3) return false;
    }
    const started = u.started || u.turnBefore;
    return !!started && !u.turnAfter;
  }

  /** Settings changed from the apps (stored in state.json), over the defaults from host.env. */
  get settings() {
    return {
      projectsRoot: this.config.projectsRoot, maxAgents: this.config.maxAgents, defaultMode: 'autoEdit', defaultAccountId: null,
      limitPlan: { mode: 'ask', targets: [] }, guard: true, relayDelay: 10, aiTitles: true, suggest: true, suggestMode: 'suggest', probeMinutes: 10, renewAt: RENEW_DEFAULT, ...this.state.settings,
      notify: { ...NOTIFY_DEFAULTS, ...(this.state.settings?.notify ?? {}) },
    };
  }

  /** Writes every pending thread and the state now (before exiting or restarting). */
  flush() {
    for (const t of this.threads.values()) {
      if (!t._saveTimer) continue;
      clearTimeout(t._saveTimer);
      t._saveTimer = null;
      t._saveSince = null;
      try { writeJSONAtomic(path.join(this.config.threadsDir, `${t.id}.json`), { items: t.items, totalItems: t.totalItems }); } catch {}
    }
    try { this._saveState(); } catch {}
  }

  _saveState() {
    this.state.threads = [...this.threads.values()].map((t) => {
      const { items, totalItems, _saveTimer, _saveSince, _preview, ...meta } = t;
      return meta;
    });
    // Model lists the CLIs reported (an API's come from its definition).
    for (const a of this.accounts ?? []) if (a.provider !== 'api') this.state.models[a.id] = a.models;
    const file = path.join(this.config.dataDir, 'state.json');
    try { if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`); } catch {}
    writeJSONAtomic(file, this.state);
  }

  _saveThread(t) {
    clearTimeout(t._saveTimer);
    t._saveSince ??= Date.now();
    const wait = Math.max(0, Math.min(SAVE_QUIET_MS, t._saveSince + SAVE_MAX_WAIT_MS - Date.now()));
    t._saveTimer = setTimeout(() => {
      t._saveTimer = null;
      t._saveSince = null;
      if (!this.threads.has(t.id)) return;
      if (t.items.length > MAX_STORED_ITEMS) t.items = t.items.slice(-MAX_STORED_ITEMS);
      writeJSONAtomic(path.join(this.config.threadsDir, `${t.id}.json`), { items: t.items, totalItems: t.totalItems });
      this._saveState();
    }, wait);
  }

  /** Claude Code keeps transcripts in its config folder: let it prune them sooner than its 30-day default. */
  _limitClaudeHousekeeping() {
    if (this.config.readOnly) return;
    const file = path.join(this.config.claudeConfigDir, 'settings.json');
    if (!fs.existsSync(file)) writeJSONAtomic(file, { cleanupPeriodDays: 14 });
  }

  get pairing() {
    const key = Buffer.from(this.state.secret, 'base64');
    const b64url = key.toString('base64').replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
    const items = { v: '1', id: this.state.serverId, name: this.config.name, key: b64url, port: String(this.config.port) };
    const addrs = localAddresses();
    if (addrs.length) items.addrs = addrs.join(',');
    // Percent-encoding (not form encoding): URLComponents on the iPhone reads `+` literally, not as a space.
    const query = Object.entries(items).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
    return `relevocompanion://pair?${query}`;
  }

  // MARK: - Serving

  listen() {
    this.server = createCompanionServer({
      serverId: this.state.serverId, secret: Buffer.from(this.state.secret, 'base64'), port: this.config.port,
    }, (peer) => this._accept(peer));
    this.server.on('listening', () => this.log(`listening on :${this.config.port} as ${this.state.serverId} (${this.config.name}) · ${this.accounts.map((a) => a.name).join(', ')}`));
    // A busy port means another copy is serving: exit so the supervisor (or systemd) tries again later.
    this.server.on('error', (e) => { this.log(`server error: ${e.message}`); this.flush(); process.exit(1); });
    this.refreshUsage();
    const probe = () => { this.refreshUsage(); this.probeTimer = setTimeout(probe, (this.settings.probeMinutes || PROBE_EVERY_MS / 60_000) * 60_000); this.probeTimer.unref?.(); };
    this.probeTimer = setTimeout(probe, (this.settings.probeMinutes || 10) * 60_000);
    this.probeTimer.unref?.();
    setInterval(() => this._housekeeping(), 60_000).unref();
    setInterval(() => { try { this.watchIdleRenew(); } catch (e) { this.log(`idle renewal: ${e.message}`); } }, 30_000).unref();
    // After a restart: the turns it cut carry on where they were, and messages waiting in a queue go out (those
    // held back by an update included). Agents beyond the limit wait their turn as usual.
    setTimeout(() => this._resumeAfterRestart(), 3000).unref();
  }

  _resumeAfterRestart() {
    for (const t of this.threads.values()) {
      delete t.resumeAfterRestart;
      if (this._rt(t).isRunning) continue;
      if (this.interrupted.has(t.id)) {
        this.interrupted.delete(t.id);
        this._append(t, { id: uuid(), kind: 'notice', text: i18n.t('Relevo restarted in the middle of this turn: the agent carries on where it left off') });
        this._startTurn(t, i18n.t('Relevo restarted and the previous turn was cut halfway. Carry on where you left off.'), false, {
          from: { name: 'Relevo', role: 'relevo', label: 'reinicio' },
          prompt: '(Relevo se ha reiniciado y tu turno anterior se cortó a medias: los comandos que estuvieran en marcha se pararon.) Comprueba en qué estado quedó lo que estabas haciendo (ficheros, compilaciones, procesos) y sigue con la tarea donde la dejaste; no repitas lo que ya esté hecho.',
        });
        continue;
      }
      if (t.queued.length && !t.queuePaused) this._next(t);
    }
    this.interrupted.clear();
    this.teams.afterRestart();
  }

  // MARK: - Updates without cutting the agents

  /** Agents working or waiting for an answer right now. */
  busyAgents() {
    return [...this.threads.values()].filter((t) => { const r = this._rt(t); return r.isRunning || r.approvals.size > 0 || r.backgroundTasks?.length > 0; }).length;
  }

  /**
   * An update is installed and the service has to restart: it waits until no agent is working or waiting for
   * an answer (turns end on their own; between turns nothing is lost, each agent resumes its session), and
   * meanwhile new turns wait in their thread's queue so that moment comes. Then `onIdle` restarts.
   */
  /**
   * Where this host's program stands (installed, newest published, installing, waiting to restart), for every
   * paired device: the service sets it, and a device can ask for a check or for the update (see hostUpdate).
   */
  setUpdate(update) {
    this.update = { current: this.config.version ?? 'dev', ...(this.update ?? {}), ...update };
    this._broadcastSnapshot?.();
  }

  /**
   * A paired device looks for a new version or installs it, as the host's own window does: only signed
   * releases, and the restart waits until no agent is working. `apply` answers at once; the snapshot tells the rest.
   */
  hostUpdate(action) {
    const u = this.updater;
    if (!u) throw new Error(i18n.t("This host can't be updated from here: it isn't running as a service"));
    if (action === 'check') return Promise.resolve(u.check()).then(() => ({ update: this.update ?? null }));
    if (action === 'apply') {
      if (this.update?.applying) throw new Error(i18n.t("It's already being installed"));
      if (!this.update?.latest || !this.update.available) throw new Error(i18n.t('There is no new version to install: check for updates first'));
      Promise.resolve(u.apply()).catch((e) => this.log(`update: ${e?.message ?? e}`));
      return { started: true, version: this.update.latest };
    }
    if (action === 'restartNow') {
      if (!this.pendingRestart) throw new Error(i18n.t('No update is waiting for a restart'));
      u.restartNow();
      return {};
    }
    throw new Error(i18n.t('Unknown action: {action}', { action }));
  }

  restartWhenIdle(version, onIdle) {
    if (this.pendingRestart) { this.pendingRestart.version = version; return; }
    this.pendingRestart = { version, onIdle, fired: false };
    this.log(`update to ${version} installed: restarting when the agents are idle (${this.busyAgents()} busy)`);
    this._restartTimer = setInterval(() => this._checkRestart(), 2000);
    this._restartTimer.unref?.();
    this._checkRestart();
  }

  _checkRestart() {
    const p = this.pendingRestart;
    if (!p || p.fired || this.busyAgents()) return;
    p.fired = true;
    clearInterval(this._restartTimer);
    this.flush();
    setTimeout(() => p.onIdle(), 500);
  }

  log(s) { console.log(`[relevo-host] ${s}`); }

  _accept(peer) {
    peer.greeted = false;
    peer.subscribed = null;
    peer.lastSnapshot = null;
    peer.lastActivity = null;
    this.peers.add(peer);
    peer.on('close', () => this.peers.delete(peer));
    peer.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(data.toString('utf8')); } catch { return; }
      const [name] = Object.keys(msg ?? {});
      if (!name) return;
      try { this._handle(peer, name, msg[name] ?? {}); } catch (e) { this.log(`error handling ${name}: ${e.stack ?? e}`); }
    });
  }

  _handle(peer, name, a) {
    if (name === 'hello') {
      peer.greeted = true;
      peer.device = a.device;
      peer.patches = Array.isArray(a.features) && a.features.includes('snapshotPatch');
      this.log(`iPhone connected: ${a.device} from ${peer.remote}`);
      peer.send({ welcome: { name: this.config.name, version: PROTOCOL_VERSION } });
      peer.send({ addresses: { hosts: localAddresses(), port: this.config.port } });
      this._sendSnapshot(peer, true);
      this._sendActivity(peer, true);
      this._refreshStale();
      return;
    }
    if (!peer.greeted) return;
    const t = a.threadId ? this.threads.get(String(a.threadId).toUpperCase()) : null;
    const accountId = a.accountId ? String(a.accountId).toUpperCase() : null;
    switch (name) {
      case 'subscribe':
        peer.subscribed = a.threadId ? String(a.threadId).toUpperCase() : null;
        if (t) peer.send({ thread: { _0: this._remoteThread(t, a.limit) } });
        break;
      // «ask»: your answer to one of the orchestrator's requests (P7): it closes it and goes with what was asked.
      case 'send': case 'sendNow': {
        // A message with its own id is acknowledged, and a repeat of it (sent again after a connection died) taken once.
        if (a.id && this._repeatedMessage(String(a.id))) { peer.send({ reply: { requestId: a.id, ok: true } }); break; }
        if (t) {
          const text = a.ask != null && t.team ? this.teams.answerAsk(t, a.ask, a.text) : a.text;
          if (name === 'send') this.send(t, text); else this.sendNow(t, text);
        }
        if (a.id) peer.send({ reply: { requestId: a.id, ok: !!t, ...(t ? {} : { error: i18n.t('That thread no longer exists on the host') }) } });
        break;
      }
      case 'dequeue': if (t) { t.queued = t.queued.filter((q) => q.id !== String(a.messageId).toUpperCase()); this._changed(t); } break;
      case 'sendQueuedNow': if (t) {
        const q = t.queued.find((x) => x.id === String(a.messageId).toUpperCase());
        if (q) { t.queued = t.queued.filter((x) => x !== q); this.sendNow(t, q.text); }
        break;
      }
      case 'resumeQueue': if (t) { t.queuePaused = false; this._changed(t); this._next(t); } break;
      case 'stop': if (t) this.stop(t); break;
      case 'approve': if (t) this._resolve(t, a.itemId, a.optionId, null); break;
      case 'answer': if (t) this._resolve(t, a.itemId, 'answer', a.answers ?? {}); break;
      case 'select': if (t) this.select(t, accountId, a.model, false, false, undefined, a.clean === true); break;
      case 'relay': if (t) this.select(t, accountId, a.model, true); break;
      case 'setEffort': if (t) { t.effort = a.effort ?? null; this.agents.get(t.id)?.setEffort(t.effort); this._changed(t); } break;
      case 'setMode': if (t) {
        t.mode = a.mode;
        this.agents.get(t.id)?.setMode(a.mode);
        // Full access also lets through what's already waiting for your permission (not questions).
        if (a.mode === 'full') {
          for (const id of [...this._rt(t).approvals.keys()]) {
            const it = this._item(t, id);
            const allow = it && !it.questions?.length && (it.options ?? []).find((o) => o.isAllow);
            if (allow) this._resolve(t, id, allow.id, null);
          }
        }
        this._changed(t);
      } break;
      case 'newThread': {
        const thread = this.createThread(String(a.projectId).toUpperCase());
        peer.send({ created: { requestId: a.requestId, threadId: thread?.id ?? uuid() } });
        break;
      }
      case 'refreshUsage': this.refreshUsage(); break;
      case 'fetchImage': {
        if (!t) { peer.send({ image: { requestId: a.requestId, error: i18n.t('Unknown thread') } }); break; }
        try { peer.send({ image: { requestId: a.requestId, data: readThreadImage(t, a.path).toString('base64') } }); } catch (e) {
          peer.send({ image: { requestId: a.requestId, error: e.message } });
        }
        break;
      }
      case 'openOnMac': peer.send({ toast: { _0: i18n.t("“Open” isn't available on {host}", { host: this.config.name }) } }); break;
      case 'setLimitPlan': if (t) { t.limitPlan = a.plan ? this._validPlan(a.plan) : null; this._changed(t); } break;
      case 'limitAction': if (t) this._limitAction(t, a.action); break;
      default: this._handleExtra(peer, name, a, t); break; // setDraft, suggestion, registerLiveActivity: Mac only
    }
  }

  /** Requests only this host answers (the desktop app uses them when the snapshot lists the feature). */
  _handleExtra(peer, name, a, t) {
    const reply = (data) => peer.send({ reply: { requestId: a.requestId, ok: true, ...data } });
    // A client that didn't ask for a reply (the iPhone, for most of these) is told why it failed in a toast.
    const fail = (e) => {
      const error = e?.message ?? String(e);
      peer.send({ reply: { requestId: a.requestId, ok: false, error } });
      if (!a.requestId) peer.send({ toast: { _0: error } });
    };
    const run = (fn) => { try { const r = fn(); if (r?.then) r.then((d) => reply(d ?? {}), fail); else reply(r ?? {}); } catch (e) { fail(e); } };
    switch (name) {
      case 'listDirectory': run(() => ({ directory: listDirectory(a.path) })); break;
      case 'addProject': run(() => ({ projectId: this.addProject(a.path) })); break;
      case 'createProject': run(() => ({ projectId: this.createProject(a.name, a.git !== false, a.location) })); break;
      case 'removeProject': run(() => this.removeProject(String(a.projectId).toUpperCase(), !!a.deleteThreads)); break;
      case 'setSettings': run(() => this.setSettings(a.settings ?? {})); break;
      case 'setNotify': run(() => this.setSettings({ notify: { [String(a.kind ?? '')]: !!a.on } })); break;
      case 'hostUpdate': run(() => this.hostUpdate(String(a.action ?? ''))); break;
      case 'editQueued': run(() => this.editQueued(t, String(a.messageId ?? '').toUpperCase(), a.text)); break;
      case 'renameThread': if (t) run(() => { t.title = String(a.title ?? '').trim().slice(0, 120) || t.title; t.aiTitled = true; this._changed(t); }); break;
      case 'deleteThread': if (t) run(() => this.deleteThread(t)); break;
      case 'setThreadHidden': if (t) run(() => this.setThreadHidden(t, a.hidden !== false)); else fail(new Error(i18n.t('Unknown thread'))); break;
      case 'setProjectHidden': run(() => this.setProjectHidden(String(a.projectId).toUpperCase(), a.hidden !== false)); break;
      case 'reorderThreads': run(() => this.orderThreads(String(a.projectId ?? '').toUpperCase(), a.threadIds)); break;
      case 'regenerateTitle': if (t) run(() => this._aiTitle(t, true)); break;
      case 'loadOlder': if (t) run(() => {
        const have = Math.max(0, Number(a.have) || 0);
        const end = Math.max(0, t.items.length - have);
        return { items: t.items.slice(Math.max(0, end - 300), end), more: end > 300 };
      }); break;
      case 'gitStatus': if (t) run(() => ({ git: gitops.status(t.projectPath) })); break;
      case 'gitDiff': if (t) run(() => ({ diff: gitops.diff(t.projectPath, a.path || null) })); break;
      case 'gitCommit': if (t) run(async () => {
        const r = await gitops.commit(t.projectPath, { message: a.message, push: !!a.push });
        if (!r.ok) throw new Error(r.output);
        this._append(t, { id: uuid(), kind: 'notice', text: `${a.push ? i18n.t('Commit and push') : 'Commit'}: ${String(a.message).split('\n')[0]}` });
        this._changed(t);
        return { output: r.output };
      }); break;
      case 'gitMessage': if (t) run(async () => {
        const changes = gitops.diff(t.projectPath).slice(0, 30_000);
        if (!changes.trim()) throw new Error(i18n.t('There are no uncommitted changes'));
        const text = await this._quick(`Escribe el mensaje de commit (en el idioma de los commits que veas; si no, en español) para estos cambios: una primera línea imperativa de menos de 70 caracteres y, si hace falta, un párrafo breve. Solo el mensaje.\n\n${changes}`);
        return { message: text.replace(/^```\w*\n?|```$/g, '').trim() };
      }); break;
      case 'usageReport': run(() => ({ usage: usageReport(this.threads.values(), this.accountsById, { days: Number(a.days) || 0 }) })); break;
      case 'addAccount': run(() => this.addAccount(a.account ?? {})); break;
      case 'turnChanges': if (t) run(() => {
        const it = this._item(t, a.itemId);
        if (!it?.turnBefore) throw new Error(i18n.t("This turn has no snapshot (the project isn't git, or it's from before this version)"));
        return { changes: gitops.changesBetween(t.projectPath, it.turnBefore, it.turnAfter ?? null), finished: !!it.turnAfter };
      }); break;
      case 'restoreTurn': if (t) run(() => this.restoreTurn(t, a.itemId)); break;
      case 'restoreTree': if (t) run(() => this.restoreTree(t, a.tree)); break;
      case 'newWorktreeThread': run(async () => { const id = String(a.projectId).toUpperCase(); return { threadId: this.createWorktreeThread(id, await this.prepareWorktree(id)).id }; }); break;
      case 'mergeWorktree': if (t) run(() => this.mergeWorktree(t, a.message, a.remove !== false)); break;
      case 'removeWorktree': if (t) run(() => this.removeWorktree(t, !!a.deleteBranch)); break;
      case 'createTeam': run(() => this.teams.create(a.team ?? {})); break;
      case 'teamAction': run(() => this.teams.action(a.teamId, a.action)); break;
      case 'updateTeam': run(() => this.teams.update(String(a.teamId).toUpperCase(), a.changes ?? {})); break;
      case 'teamChores': run(() => ({ said: this.teams.editChores(String(a.teamId).toUpperCase(), { add: a.add, every: a.every, remove: a.remove }) })); break;
      case 'teamDecisions': run(() => this.teams.editDecisions(String(a.teamId).toUpperCase(), { add: a.add, remove: a.remove })); break;
      case 'teamAsk': run(() => this.teams.closeAsk(String(a.teamId).toUpperCase(), Number(a.id), a.action === 'descartar' ? 'descartada' : 'hecha')); break;
      case 'setRenewAt': if (t) run(() => {
        const at = a.at == null ? null : Number(a.at);
        if (at != null && !RENEW_CHOICES.includes(at)) throw new Error(i18n.t('Invalid renewal threshold'));
        t.renewAt = at; // null: as in the host's settings
        this._changed(t); this._saveThread(t); return {};
      }); break;
      case 'renewNow': if (t) run(() => this.renewNow(t, a.on !== false, a.clean === true)); break;
      case 'setEarlySwitch': if (t) run(() => { t.earlySwitch = a.on === false ? false : null; this._changed(t); this._saveThread(t); return {}; }); break;
      case 'setGuard': if (t) run(() => { this.setGuard(t, a.on); return {}; }); else if (a.teamId) run(() => this.teams.setGuard(String(a.teamId).toUpperCase(), a.on)); break;
      case 'setLeadApproves': run(() => this.teams.setLeadApproves(String(a.teamId).toUpperCase(), a.on)); break;
      case 'setLeadForcePush': run(() => this.teams.setLeadForcePush(String(a.teamId).toUpperCase(), a.on)); break;
      case 'teamHeld': run(() => this.teams.reviewHeld(String(a.teamId).toUpperCase(), String(a.id ?? ''), a.action === 'send' ? 'send' : 'discard')); break;
      case 'teamMemory': run(() => this.teams.editMemory(String(a.teamId).toUpperCase(), { kind: a.kind, add: a.add, remove: a.remove, toggle: a.toggle, pin: a.pin, unpin: a.unpin, parent: a.parent })); break;
      case 'teamSearch': run(() => ({ results: this.teams.search(String(a.teamId).toUpperCase(), String(a.q ?? ''), 30) })); break;
      case 'teamTask': run(() => this.teams.editTask(String(a.teamId).toUpperCase(), { id: Number(a.id), state: a.state, why: a.why })); break;
      case 'teamParked': if (t) run(() => this.teams.parkedAction(t, a.action === 'send' ? 'send' : 'drop')); break;
      case 'teamAudit': run(() => this.teams.runAudit(String(a.teamId).toUpperCase(), true)); break;
      case 'teamGit': run(async () => { const r = await this.teams.gitRemove(String(a.teamId).toUpperCase(), { repo: a.repo, branch: a.branch ?? null, path: a.path ?? null, force: a.force === true }); this._broadcastSnapshot(); return r; }); break;
      case 'teamGitScan': run(async () => { const team = this.teams.byId(String(a.teamId).toUpperCase()); if (team) await this.teams.gitTidy(team); this._broadcastSnapshot(); return {}; }); break;
      case 'pullRequest': if (t) run(async () => ({ pr: await gitops.pullRequest(t.projectPath) })); break;
      case 'createPullRequest': if (t) run(async () => {
        const url = await gitops.createPullRequest(t.projectPath);
        this._append(t, { id: uuid(), kind: 'notice', text: i18n.t('Pull request created: {url}', { url }) });
        this._changed(t);
        return { url };
      }); break;
      case 'setQuickActions': run(() => this.setQuickActions(String(a.projectId).toUpperCase(), a.actions ?? [])); break;
      case 'runQuickAction': run(() => this.runQuickAction(t, String(a.projectId ?? t?.projectId ?? '').toUpperCase(), a.actionId)); break;
      case 'uploadImage': if (t) run(() => this.saveUpload(t, a.name, a.data)); break;
      case 'uploadFile': if (t) run(() => this.saveTextUpload(t, a.name, a.data)); break;
      case 'workState': if (t) run(() => ({ markdown: this.workStateMarkdown(t) })); break;
      case 'setupSharedMemory': run(() => this.setupSharedMemory(String(a.projectId).toUpperCase())); break;
      case 'updateAccount': run(() => this.updateAccount(String(a.accountId).toUpperCase(), a.account ?? {})); break;
      case 'removeAccount': run(() => this.removeAccount(String(a.accountId).toUpperCase())); break;
      case 'loginWithKey': run(() => this.loginWithKey(String(a.accountId).toUpperCase(), a.key)); break;
      case 'login': {
        const account = this.accountsById.get(String(a.accountId).toUpperCase());
        if (!account) { fail(new Error(i18n.t('Unknown subscription'))); break; }
        if (!account.loginArgs) { fail(new Error(account.usesAPIKey ? i18n.t('This subscription uses an API key: change it in its settings') : i18n.t("{name} doesn't sign in from Relevo: open it once in a terminal on the host", { name: account.name }))); break; }
        const second = this._secondSubscription(account);
        if (second) { fail(new Error(oneSubscription(second.name))); break; }
        this._startLogin(peer, a.requestId, account);
        break;
      }
      // Nothing typed in a client is passed to a CLI's sign-in: older apps may still send this, and it is ignored.
      case 'loginInput': break;
      case 'loginCancel': this.logins?.get(a.requestId)?.cancel(); break;
      case 'setDraft': if (t) this._suggestSoon(t, a.text ?? ''); break;
      case 'suggestion': if (t) this._suggestionAction(t, a.action); break;
      case 'registerLiveActivity': this._registerDevice(peer, a?._0 ?? a); break; // Swift sends it as { _0: registration }
      case 'setPushKey': run(() => this.setPushKey(a)); break;
      case 'testPush': run(() => this.testPush()); break;
      case 'forgetPushDevice': run(() => { delete this.state.push?.devices?.[a.deviceId]; this.activityPush.forget(a.deviceId); this._saveState(); this._broadcastSnapshot(); return {}; }); break;
      default: break;
    }
  }

  // MARK: - Projects, settings and threads (from the apps)

  _projectsRoot() { return path.resolve(this.settings.projectsRoot); }

  addProject(dir) {
    const p = path.resolve(String(dir ?? ''));
    if (!fs.statSync(p).isDirectory()) throw new Error(i18n.t('Not a folder'));
    const s = this.state;
    s.hiddenProjects = s.hiddenProjects.filter((x) => x !== p);
    s.shelvedProjects = s.shelvedProjects.filter((x) => x !== p); // adding a hidden project again shows it
    if (path.dirname(p) !== this._projectsRoot() && !s.extraProjects.includes(p)) s.extraProjects.push(p);
    this._projectsChanged();
    return uuidFrom(p);
  }

  createProject(name, git, location) {
    const clean = String(name ?? '').trim();
    if (!clean || /[\\/:*?"<>|]/.test(clean) || clean.startsWith('.')) throw new Error(i18n.t('Invalid folder name'));
    const p = path.join(location ? path.resolve(String(location)) : this._projectsRoot(), clean);
    if (fs.existsSync(p)) throw new Error(i18n.t('{path} already exists', { path: p }));
    fs.mkdirSync(p, { recursive: true });
    if (git) gitops.initRepo(p);
    return this.addProject(p);
  }

  removeProject(projectId, deleteThreads) {
    const project = this.projects().find((x) => x.id === projectId);
    if (!project) throw new Error(i18n.t('Unknown project'));
    const s = this.state;
    s.extraProjects = s.extraProjects.filter((x) => x !== project.path);
    s.shelvedProjects = s.shelvedProjects.filter((x) => x !== project.path);
    if (path.dirname(project.path) === this._projectsRoot() && !s.hiddenProjects.includes(project.path)) s.hiddenProjects.push(project.path);
    if (deleteThreads) for (const t of [...this.threads.values()]) if (t.projectId === projectId) this.deleteThread(t, false);
    this._projectsChanged();
    return {};
  }

  /** Hides a project in the apps' lists, or shows it again. Its threads, folder and agents are untouched. */
  setProjectHidden(projectId, hidden) {
    const project = this.projects().find((x) => x.id === projectId);
    if (!project) throw new Error(i18n.t('Unknown project'));
    const s = this.state;
    s.shelvedProjects = s.shelvedProjects.filter((x) => x !== project.path);
    if (hidden) s.shelvedProjects.push(project.path);
    this._projectsChanged();
    return {};
  }

  /**
   * The order you gave a project's threads by dragging them in a list, from the top. A thread you never placed
   * (a new one) goes above them, newest first; one left out of `ids` (hidden, so not in that list) goes after
   * them, as it was. An empty list puts the project back in order of activity.
   */
  orderThreads(projectId, ids) {
    const mine = [...this.threads.values()].filter((t) => t.projectId === projectId);
    if (!mine.length && !this.projects().some((x) => x.id === projectId)) throw new Error(i18n.t('Unknown project'));
    const wanted = [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x).toUpperCase()))];
    const placed = wanted.map((id) => mine.find((t) => t.id === id)).filter(Boolean);
    const before = JSON.stringify(mine.map((t) => [t.id, t.order]));
    if (!placed.length) for (const t of mine) delete t.order;
    else {
      const rest = mine.filter((t) => !placed.includes(t) && t.order != null).sort((a, b) => a.order - b.order);
      [...placed, ...rest].forEach((t, i) => { t.order = i; });
    }
    if (JSON.stringify(mine.map((t) => [t.id, t.order])) === before) return {};
    this._saveState();
    this._broadcastSnapshot();
    return {};
  }

  /** Hides a thread in the apps' lists, or shows it again; it keeps working, and keeps its place. */
  setThreadHidden(t, hidden) {
    if (!!t.hidden === hidden) return {};
    if (hidden) t.hidden = true; else delete t.hidden;
    this._saveThread(t);
    this._broadcastSnapshot();
    return {};
  }

  _projectsChanged() {
    this.projectsCache.at = 0;
    this._saveState();
    this._broadcastSnapshot();
  }

  setSettings(changes) {
    const next = { ...this.state.settings };
    if ('projectsRoot' in changes) {
      const p = path.resolve(String(changes.projectsRoot));
      fs.mkdirSync(p, { recursive: true });
      next.projectsRoot = p;
    }
    if ('defaultMode' in changes && MODES.has(changes.defaultMode)) next.defaultMode = changes.defaultMode;
    if ('defaultAccountId' in changes) next.defaultAccountId = this.accountsById.has(changes.defaultAccountId) ? changes.defaultAccountId : null;
    if ('maxAgents' in changes) next.maxAgents = Math.min(8, Math.max(1, Math.round(Number(changes.maxAgents) || 1)));
    if ('limitPlan' in changes) next.limitPlan = this._validPlan(changes.limitPlan);
    if ('relayDelay' in changes) next.relayDelay = Math.min(300, Math.max(0, Math.round(Number(changes.relayDelay) || 0)));
    if ('aiTitles' in changes) next.aiTitles = !!changes.aiTitles;
    if ('suggest' in changes) next.suggest = !!changes.suggest;
    if ('suggestMode' in changes && ['off', 'suggest', 'auto'].includes(changes.suggestMode)) { next.suggestMode = changes.suggestMode; next.suggest = changes.suggestMode !== 'off'; }
    if ('probeMinutes' in changes && [5, 10, 15, 30, 60].includes(Number(changes.probeMinutes))) next.probeMinutes = Number(changes.probeMinutes);
    if ('renewAt' in changes && RENEW_CHOICES.includes(Number(changes.renewAt))) next.renewAt = Number(changes.renewAt);
    if ('renewIdle' in changes) next.renewIdle = !!changes.renewIdle;
    if (changes.notify && typeof changes.notify === 'object') {
      const notify = { ...(next.notify ?? {}) };
      for (const [k, v] of Object.entries(changes.notify)) if (k in NOTIFY_DEFAULTS) notify[k] = !!v;
      next.notify = notify;
    }
    if (changes.cliPaths && typeof changes.cliPaths === 'object') {
      const paths = { ...(next.cliPaths ?? {}) };
      for (const [k, v] of Object.entries(changes.cliPaths)) {
        if (!['claude', 'codex', 'antigravity', 'gemini', 'grok'].includes(k)) continue;
        const p = String(v ?? '').trim().replace(/^"(.*)"$/, '$1');
        if (!p) { delete paths[k]; continue; }
        if (!fs.existsSync(p) || fs.statSync(p).isDirectory()) throw new Error(i18n.t("The program {path} doesn't exist", { path: p }));
        paths[k] = p;
      }
      next.cliPaths = paths;
    }
    this.state.settings = next;
    // Turned off from a suggestion's card: the cards go now, in every thread, not at the next keystroke.
    if (!this.settings.suggest || this.settings.suggestMode === 'off') {
      for (const r of this.runtime.values()) { clearTimeout(r.suggestTimer); r.suggestion = null; r.suggestionUndo = null; }
    }
    if (changes.cliPaths) { this._rescanCLIs(true); this.refreshUsage(); }
    this._projectsChanged();
    for (const t of this.threads.values()) if (this.peers.size) this._schedulePatch(t);
    return {};
  }

  _validPlan(plan) {
    const mode = PLAN_MODES.has(plan?.mode) ? plan.mode : 'ask';
    const targets = (plan?.targets ?? []).filter((x) => this.accountsById.has(String(x.accountId).toUpperCase()))
      .map((x) => ({ accountId: String(x.accountId).toUpperCase(), model: String(x.model || 'default'), ...(x.effort ? { effort: String(x.effort) } : {}) }));
    const out = { mode: mode === 'chain' && !targets.length ? 'ask' : mode, targets };
    if (mode === 'smart') out.tier = plan.tier === 'light' ? 'light' : 'heavy';
    return out;
  }

  deleteThread(t, broadcast = true) {
    const r = this._rt(t);
    clearTimeout(r.relayTimer);
    clearTimeout(t._saveTimer);
    this.agents.get(t.id)?.close();
    this.agents.delete(t.id);
    this.threads.delete(t.id);
    this.runtime.delete(t.id);
    this.teams?.forget(t.id);
    fs.rmSync(path.join(this.config.threadsDir, `${t.id}.json`), { force: true });
    if (broadcast) { this._saveState(); this._broadcastSnapshot(); }
    return {};
  }

  _quick(prompt) {
    return quickCompletion(this.accounts, prompt, { cwd: this.config.dataDir, fake: this.config.fakeAgent });
  }

  // MARK: - Turns, worktrees, quick actions and attachments

  restoreTurn(t, itemId) {
    if (this._rt(t).isRunning) throw new Error(i18n.t('Stop the agent before restoring'));
    const it = this._item(t, itemId);
    if (!it?.turnBefore) throw new Error(i18n.t('This turn has no snapshot'));
    const redo = gitops.snapshot(t.projectPath);
    gitops.restore(t.projectPath, it.turnBefore);
    const quoted = it.text.split('\n')[0].slice(0, 80);
    this._append(t, { id: uuid(), kind: 'notice', text: i18n.t('Files restored to before “{message}”', { message: quoted }), redoTree: redo });
    // The agent's session still remembers what it did: tell it with the next message.
    t.restoreNote = `(Nota de Relevo: el usuario ha restaurado los ficheros del proyecto al estado de antes de su mensaje «${quoted}». Lo que hiciste desde entonces ya no está en disco.)`;
    this._changed(t);
    return {};
  }

  restoreTree(t, tree) {
    if (this._rt(t).isRunning) throw new Error(i18n.t('Stop the agent before restoring'));
    if (!t.items.some((i) => i.redoTree === tree)) throw new Error(i18n.t('Unknown snapshot'));
    gitops.restore(t.projectPath, tree);
    this._append(t, { id: uuid(), kind: 'notice', text: i18n.t('Restore undone: the files are back as they were') });
    t.restoreNote = '(Nota de Relevo: el usuario ha deshecho la restauración; los ficheros vuelven a estar como los dejaste.)';
    this._changed(t);
    return {};
  }

  /** A thread in its own git worktree and branch, so its agent doesn't step on the main folder (as on the Mac). */
  createWorktreeThread(projectId, ready = null) {
    const project = this.projects().find((p) => p.id === projectId);
    if (!project) throw new Error(i18n.t('Unknown project'));
    const short = crypto.randomBytes(3).toString('hex');
    const branch = `relevo/${short}`;
    const dir = path.join(this.config.dataDir, 'worktrees', `${path.basename(project.path)}-${short}`);
    const wt = ready ?? gitops.addWorktree(project.path, dir, branch);
    const t = this.createThread(projectId);
    t.projectPath = wt.path;
    t.worktree = wt;
    this._append(t, { id: uuid(), kind: 'notice', text: i18n.t("Worktree on the branch {branch} (from {base}): changes don't touch the project folder until you merge", { branch, base: wt.base ?? 'HEAD' }) });
    this._changed(t);
    return t;
  }

  /** A worktree for a thread to come, made without blocking the host (see gitops.addWorktreeAsync). */
  prepareWorktree(projectId) {
    const project = this.projects().find((p) => p.id === projectId);
    if (!project) throw new Error(i18n.t('Unknown project'));
    const short = crypto.randomBytes(3).toString('hex');
    return gitops.addWorktreeAsync(project.path, path.join(this.config.dataDir, 'worktrees', `${path.basename(project.path)}-${short}`), `relevo/${short}`);
  }

  async mergeWorktree(t, message, remove) {
    if (!t.worktree) throw new Error(i18n.t("This thread isn't in a worktree"));
    if (this._rt(t).isRunning) throw new Error(i18n.t('Stop the agent before merging'));
    const out = await gitops.mergeWorktree(t.worktree, message);
    const { branch, base } = t.worktree;
    if (remove) this.removeWorktree(t, true, false);
    this._append(t, { id: uuid(), kind: 'notice', text: remove ? i18n.t('Branch {branch} merged into {base}; worktree removed', { branch, base }) : i18n.t('Branch {branch} merged into {base}', { branch, base }) });
    this._changed(t);
    return { output: out };
  }

  removeWorktree(t, deleteBranch, notice = true) {
    if (!t.worktree) throw new Error(i18n.t("This thread isn't in a worktree"));
    this.agents.get(t.id)?.close();
    this.agents.delete(t.id);
    gitops.removeWorktree(t.worktree, deleteBranch);
    const { branch, repo } = t.worktree;
    t.projectPath = repo;
    t.worktree = null;
    t.sessionId = null;
    t.handoffPending = this._known(t).some((i) => i.kind === 'user');
    if (notice) this._append(t, { id: uuid(), kind: 'notice', text: deleteBranch ? i18n.t('Worktree removed and branch {branch} deleted: the thread carries on in the project folder', { branch }) : i18n.t('Worktree removed: the thread carries on in the project folder') });
    this._changed(t);
    return {};
  }

  setQuickActions(projectId, actions) {
    const project = this.projects().find((p) => p.id === projectId);
    if (!project) throw new Error(i18n.t('Unknown project'));
    const list = actions.map((x) => ({ id: x.id || uuid(), name: String(x.name ?? '').trim().slice(0, 40), command: String(x.command ?? '').trim() }))
      .filter((x) => x.name && x.command).slice(0, 20);
    if (list.length) this.state.quickActions[project.path] = list; else delete this.state.quickActions[project.path];
    this._projectsChanged();
    return {};
  }

  /** Runs one of the project's commands (tests, build…) where the thread works; its output can go to the agent. */
  runQuickAction(t, projectId, actionId) {
    const project = this.projects().find((p) => p.id === (t?.projectId ?? projectId));
    const action = project && (this.state.quickActions[project.path] ?? []).find((x) => x.id === actionId);
    if (!action) throw new Error(i18n.t('Unknown action'));
    const cwd = t?.projectPath ?? project.path;
    return new Promise((resolve) => {
      const shell = process.platform === 'win32'
        ? spawn(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"${action.command}"`], { cwd, env: this.config.agentEnv, windowsVerbatimArguments: true, windowsHide: true })
        : spawn('sh', ['-c', action.command], { cwd, env: this.config.agentEnv, detached: true });
      shell.relevoGroup = process.platform !== 'win32';
      let output = '';
      const add = (d) => { output = (output + d).slice(-200_000); };
      shell.stdout.on('data', add);
      shell.stderr.on('data', add);
      const timer = setTimeout(() => killTree(shell), 10 * 60_000);
      shell.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, output: e.message, name: action.name }); });
      shell.on('close', (code) => { clearTimeout(timer); resolve({ code, output, name: action.name }); });
    });
  }

  /** An image pasted in the composer, kept in the data folder; the message names its path for the agent. */
  saveUpload(t, name, data) {
    const safe = uploadName(name || i18n.t('image.png'));
    if (!IMAGE_UPLOAD.test(safe)) throw new Error(i18n.t('Only PNG, JPEG, GIF or WebP images'));
    const buf = Buffer.from(String(data ?? ''), 'base64');
    if (!buf.length || buf.length > MAX_UPLOAD) throw new Error(i18n.t('The image is empty or over 10 MB'));
    return this._keepUpload(t, safe, buf);
  }

  /**
   * A text file attached in the composer (a patch, a log, a script), kept beside the images. Only text, by what is in
   * it (isTextFile). The host never opens or runs it: it is data for the agent, and what the agent does with it goes
   * through its permissions and the guard like anything else.
   */
  saveTextUpload(t, name, data) {
    const safe = uploadName(name || 'file.txt');
    const buf = Buffer.from(String(data ?? ''), 'base64');
    if (!buf.length || buf.length > MAX_UPLOAD) throw new Error(i18n.t('The file is empty or over 10 MB'));
    if (!isTextFile(safe, buf)) throw new Error(i18n.t('Only text files can be attached (code, logs, patches, tables), and images: {name} is neither', { name: safe }));
    return this._keepUpload(t, safe, buf);
  }

  _keepUpload(t, safe, buf) {
    const dir = path.join(this.config.dataDir, 'uploads', t.id);
    fs.mkdirSync(dir, { recursive: true });
    let at = Date.now();
    while (fs.existsSync(path.join(dir, `${at}-${safe}`))) at++; // two of the same name sent at once
    const file = path.join(dir, `${at}-${safe}`);
    fs.writeFileSync(file, buf, { mode: 0o600 }); // never executable
    return { path: file };
  }

  /**
   * The project's git state for a handoff, from the last look (taken in the background after each turn, at most
   * once a minute per folder): reading it right then would stop the host for seconds in a big repository.
   */
  _workState(dir, refresh = false) {
    if (!dir) return null;
    const c = (this._workStates ??= new Map()).get(dir);
    if (refresh && !c?.busy && Date.now() - (c?.at ?? 0) > 60_000) {
      const entry = { ...(c ?? { text: null }), busy: true };
      this._workStates.set(dir, entry);
      gitops.workStateAsync(dir).then((text) => this._workStates.set(dir, { text, at: Date.now() }))
        .catch(() => this._workStates.set(dir, { text: entry.text, at: Date.now() }));
    }
    return c?.text ?? null;
  }

  /** The Mac's «Trace»: what another agent would get — the request in progress, the files touched and git. */
  workStateMarkdown(t) {
    const users = t.items.filter((i) => i.kind === 'user');
    const last = users.at(-1);
    const parts = [];
    if (last) parts.push(`## ${i18n.t('Request in progress')}\n\n${last.text.trim()}`);
    const lastAssistant = [...t.items].reverse().find((i) => i.kind === 'assistant' && i.text?.trim());
    if (lastAssistant) parts.push(`## ${i18n.t('Where it stopped')}\n\n${lastAssistant.text.trim().slice(0, 1500)}`);
    const touched = new Map();
    for (const u of users) {
      if (!u.turnBefore || !u.turnAfter) continue;
      for (const f of gitops.changesBetween(t.projectPath, u.turnBefore, u.turnAfter).files) {
        const e = touched.get(f.path) ?? { added: 0, removed: 0 };
        e.added += f.added; e.removed += f.removed;
        touched.set(f.path, e);
      }
    }
    if (touched.size) parts.push(`## ${i18n.t('Files changed in this thread')}\n\n${[...touched].map(([p, e]) => `- \`${p}\` (+${e.added} −${e.removed})`).join('\n')}`);
    const ws = gitops.workState(t.projectPath);
    if (ws) parts.push(`## ${i18n.t('Repository (git, right now)')}\n\n${ws}`);
    return parts.join('\n\n');
  }

  /** AGENTS.md shared by every agent, with CLAUDE.md and GEMINI.md importing it (as on the Mac). */
  setupSharedMemory(projectId) {
    const project = this.projects().find((p) => p.id === projectId);
    if (!project) throw new Error(i18n.t('Unknown project'));
    const file = (n) => path.join(project.path, n);
    if (!fs.existsSync(file('AGENTS.md'))) fs.writeFileSync(file('AGENTS.md'), `# ${project.name}\n\n${i18n.t('Instructions and context shared by every agent working on this project.')}\n`);
    for (const n of ['CLAUDE.md', 'GEMINI.md']) if (!fs.existsSync(file(n))) fs.writeFileSync(file(n), '@AGENTS.md\n');
    return {};
  }

  // MARK: - Relevo suggests

  _suggestSoon(t, text) {
    const r = this._rt(t);
    clearTimeout(r.suggestTimer);
    if (!this.settings.suggest || r.suggestionDismissed) return;
    r.suggestTimer = setTimeout(() => this._suggest(t, text), 900);
  }

  /**
   * Which subscription and model suit the request being typed (a smaller «Relevo suggests»): the size of the
   * task from the text, and the quota left. Only shown when it differs from the selection.
   */
  _suggest(t, text) {
    if (!this.threads.has(t.id)) return;
    const r = this._rt(t);
    const draft = String(text).trim();
    const previous = JSON.stringify(r.suggestion ?? null);
    r.suggestion = null;
    if (draft.length >= 12 && !r.isRunning) {
      const heavy = /refactori|arquitect|rediseñ|migra|investiga|depura|debug|implementa|optimiza|seguridad|concurren|rendimiento|desde cero|diseña|architecture|refactor|migrate|implement|redesign/i;
      const light = /^(qué|que|cómo|como|dónde|donde|por qué|explica|resume|traduce|renombra|corrige (la |el )?(errata|texto|typo)|what|how|where|why|explain|rename|typo)\b/i;
      const level = draft.length > 700 || heavy.test(draft) ? 'heavy' : draft.length < 160 && light.test(draft) ? 'light' : 'normal';
      const used = (a) => this._used(a);
      const usable = this.accounts.filter((a) => !a.def?.hidden && a.status?.loggedIn !== false && !this._exhausted(a) && used(a) < 97);
      const current = this._account(t);
      // Stay on the current subscription while it has room (switching costs context); else the one with most quota.
      const target = usable.includes(current) && used(current) < 85 ? current : [...usable].sort((x, y) => used(x) - used(y))[0];
      if (target) {
        const tier = { light: ['haiku', 'flash', 'mini'], normal: ['sonnet'], heavy: ['opus', 'pro', 'max'] }[level];
        const pick = tier.map((k) => target.models.find((m) => m.id !== 'default' && m.id.toLowerCase().includes(k) && !this._exhausted(target, m.id))?.id).find(Boolean);
        const model = pick ?? (target.id === t.accountId ? t.model : 'default');
        if (target.id !== t.accountId || model !== t.model) {
          const reasons = [{ light: i18n.t('simple task: a fast model is enough'), normal: i18n.t('ordinary task'), heavy: i18n.t('complex task: the most capable model is better') }[level]];
          if (target.id !== t.accountId) reasons.push(current && !usable.includes(current) ? i18n.t('{account} is out of quota', { account: current.name }) : i18n.t('{account} has more quota left', { account: target.name }));
          r.suggestion = { accountId: target.id, model, reasons, autoApplied: false, byAI: false };
          if (this.settings.suggestMode === 'auto') {
            r.suggestionUndo = { accountId: t.accountId, model: t.model };
            r.suggestion.autoApplied = true;
            this.select(t, target.id, model, false);
          }
        }
      }
    }
    if (JSON.stringify(r.suggestion) !== previous) this._changed(t, false);
  }

  _suggestionAction(t, action) {
    const r = this._rt(t);
    const sg = r.suggestion;
    if (action === 'accept' && sg) {
      r.suggestion = null;
      this.select(t, sg.accountId, sg.model, false);
    } else if (action === 'dismiss') {
      r.suggestionDismissed = true;
      this._changed(t, false);
    } else if (action === 'undo' && r.suggestionUndo) {
      const back = r.suggestionUndo;
      r.suggestionUndo = null;
      r.suggestion = null;
      r.suggestionDismissed = true;
      this.select(t, back.accountId, back.model, false);
    }
  }

  // MARK: - Subscriptions

  _buildAccounts() {
    const old = new Map((this.accounts ?? []).map((a) => [a.id, a]));
    const ctx = { bins: this.config.bins ?? {}, agentEnv: this.config.agentEnv, dataDir: this.config.dataDir };
    this.accounts = this.state.accountList.map((def) => {
      const a = buildAccount(def, ctx);
      if (!a) return null;
      const prev = old.get(def.id);
      if (prev) { a.status = prev.status; a.refreshing = prev.refreshing; a.refreshAgain = prev.refreshAgain; }
      const stored = this.state.models[def.id] ?? this.state.models[def.type];
      if (def.type !== 'api' && Array.isArray(stored) && stored.length) a.models = stored;
      return a;
    }).filter(Boolean);
    this.accountsById = new Map(this.accounts.map((a) => [a.id, a]));
    // Subscriptions of providers Relevo no longer offers go away.
    this.state.accountList = this.state.accountList.filter((d) => this.accountsById.has(d.id));
  }

  /** What the apps need to show and edit each subscription (never the key itself). */
  _accountDefs() {
    return this.state.accountList.map((d) => clean({
      id: d.id, type: d.type, preset: d.preset, name: d.name, baseURL: d.baseURL, main: d.main, fast: d.fast, command: d.command,
      args: d.args, models: d.models?.map((m) => m.id), hasKey: d.type === 'api' || ((d.type === 'grok' || d.type === 'acp') && d.keyLogin) ? !!d.apiKey : undefined,
      hidden: d.hidden || undefined, keyLogin: d.keyLogin || undefined,
    }));
  }

  _defFrom(changes, def = {}) {
    const next = { ...def };
    if (changes.name !== undefined) next.name = String(changes.name).trim().slice(0, 60) || def.name;
    if (changes.apiKey) next.apiKey = String(changes.apiKey).trim();
    if (changes.baseURL !== undefined) next.baseURL = String(changes.baseURL).trim() || undefined;
    if (changes.models !== undefined) {
      const ids = (Array.isArray(changes.models) ? changes.models : String(changes.models).split(',')).map((x) => String(x).trim()).filter(Boolean);
      next.models = ids.length ? ids.map((id) => ({ id, name: id })) : undefined;
    }
    for (const k of ['main', 'fast', 'command']) if (changes[k] !== undefined) next[k] = String(changes[k]).trim() || undefined;
    if (changes.hidden !== undefined) { if (changes.hidden) next.hidden = true; else delete next.hidden; }
    if (Array.isArray(changes.hiddenModels)) next.hiddenModels = changes.hiddenModels.map(String).filter((id) => id !== 'default');
    if (changes.args !== undefined) next.args = (Array.isArray(changes.args) ? changes.args : String(changes.args).split(' ')).map((x) => String(x).trim()).filter(Boolean);
    return next;
  }

  addAccount(changes) {
    const type = String(changes.type);
    if (!TYPES.includes(type)) throw new Error(i18n.t('Unknown subscription type'));
    const presets = type === 'api' ? API_PRESETS : type === 'acp' ? ACP_PRESETS : null;
    const preset = presets ? (presets[changes.preset] ? changes.preset : 'custom') : undefined;
    const count = this.state.accountList.filter((d) => d.type === type && d.preset === preset).length;
    const baseName = i18n.t(presets ? presets[preset].name : PROVIDERS[type].name);
    // A Codex account that will sign in with an OpenAI API key next, or a Grok Build account or an ACP agent (Gemini
    // CLI) added with an API key (all pay per use), isn't a second subscription.
    const keyLogin = (type === 'codex' || type === 'grok' || (type === 'acp' && !!ACP_PRESETS[preset].key)) && !!changes.keyLogin;
    if (type !== 'codex' && keyLogin && !String(changes.apiKey ?? '').trim()) throw new Error(i18n.t('The API key is missing'));
    const first = SUBSCRIPTION_TYPES.has(type) && !keyLogin ? this._subscriptionOf(type) : null;
    if (first) throw new Error(oneSubscription(first.name));
    const def = this._defFrom(changes, { id: uuid(), type, preset, name: count ? `${baseName} ${count + 1}` : baseName });
    if (keyLogin) def.keyLogin = true;
    if (type === 'api' && preset === 'custom' && !def.baseURL) throw new Error(i18n.t('The API URL is missing'));
    if (type === 'acp' && preset === 'custom' && !def.command) throw new Error(i18n.t("The agent's command is missing"));
    this.state.accountList.push(def);
    this._accountsChanged();
    this._refreshAccount(this.accountsById.get(def.id));
    return { accountId: def.id };
  }

  updateAccount(id, changes) {
    const i = this.state.accountList.findIndex((d) => d.id === id);
    if (i < 0) throw new Error(i18n.t('Unknown subscription'));
    this.state.accountList[i] = this._defFrom(changes, this.state.accountList[i]);
    this._closeAgentsOf(id); // they started with the old settings
    this._accountsChanged();
    this._refreshAccount(this.accountsById.get(id));
    return {};
  }

  /**
   * A Codex subscription signed in with an OpenAI API key instead of a ChatGPT account (pay per use): `codex
   * login --with-api-key` in its own folder, the key through stdin. Codex keeps it there; Relevo doesn't.
   */
  async loginWithKey(id, key) {
    const i = this.state.accountList.findIndex((d) => d.id === id);
    const account = this.accountsById.get(id);
    if (i < 0 || !account) throw new Error(i18n.t('Unknown subscription'));
    if (account.provider !== 'codex') throw new Error(i18n.t('Only Codex subscriptions sign in with an OpenAI API key'));
    const k = String(key ?? '').trim();
    if (!/^sk-[A-Za-z0-9_-]{20,}$/.test(k)) throw new Error(i18n.t("That doesn't look like an OpenAI API key (it starts with sk-)"));
    if (!account.bin) throw new Error(this._missingCLI(account));
    fs.mkdirSync(account.home, { recursive: true });
    await new Promise((resolve, reject) => {
      let p;
      try { p = spawnCLI(account.bin, ['login', '--with-api-key'], { cwd: this.config.dataDir, env: account.env, stdio: ['pipe', 'pipe', 'pipe'] }); } catch (e) { reject(e); return; }
      let out = '';
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('data', (d) => { out += d; });
      const timer = setTimeout(() => { try { p.kill(); } catch {} reject(new Error(i18n.t("codex didn't answer"))); }, 30_000);
      p.on('error', (e) => { clearTimeout(timer); reject(e); });
      p.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve();
        else reject(new Error(i18n.t("codex didn't accept the key: {error}", { error: out.replaceAll(k, 'sk-…').trim().split('\n').filter(Boolean).at(-1) ?? i18n.t('code {code}', { code }) })));
      });
      p.stdin.on('error', () => {});
      p.stdin.end(`${k}\n`);
    });
    this.state.accountList[i] = { ...this.state.accountList[i], keyLogin: true };
    this._closeAgentsOf(id); // they started signed in as before
    this._accountsChanged();
    await this._refreshAccount(this.accountsById.get(id));
    return {};
  }

  removeAccount(id) {
    if (!this.state.accountList.some((d) => d.id === id)) throw new Error(i18n.t('Unknown subscription'));
    this._closeAgentsOf(id);
    this.state.accountList = this.state.accountList.filter((d) => d.id !== id);
    if (this.state.settings.defaultAccountId === id) this.state.settings.defaultAccountId = null;
    this._accountsChanged();
    return {};
  }

  _closeAgentsOf(accountId) {
    for (const [threadId, s] of this.agents) {
      const t = this.threads.get(threadId);
      if (t?.accountId === accountId && !this._rt(t).isRunning) { s.close(true); this.agents.delete(threadId); }
    }
  }

  _accountsChanged() {
    this._buildAccounts();
    this._saveState();
    this._broadcastSnapshot();
    for (const t of this.threads.values()) if (this.peers.size) this._schedulePatch(t);
  }

  /** A short title from what the thread is about (after its first turn, or when asked). */
  async _aiTitle(t, force = false) {
    if (!force && (t.aiTitled || !this.settings.aiTitles)) return {};
    const text = t.items.filter((i) => i.kind === 'user' || i.kind === 'assistant').slice(0, 6)
      .map((i) => `${i.kind === 'user' ? 'Usuario' : 'Asistente'}: ${i.text.slice(0, 1500)}`).join('\n\n');
    if (!text) return {};
    t.aiTitled = true;
    const title = cleanTitle(await this._quick(`Pon un título breve (3 a 7 palabras, sin comillas ni punto final, en el idioma del usuario) a esta conversación con un agente de programación. Responde solo con el título.\n\n${text}`));
    if (title && this.threads.has(t.id)) { t.title = title; this._changed(t); }
    return { title };
  }

  _startLogin(peer, requestId, account) {
    this.logins ??= new Map();
    if (account.loginInTerminal && !this.config.fakeAgent) return this._terminalLogin(peer, requestId, account);
    for (const dir of [this.config.claudeConfigDir, this.config.codexHome]) fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(account.home, { recursive: true });
    const session = new LoginSession({ bin: account.bin, args: account.loginArgs, env: account.env, cwd: this.config.dataDir, doneWhen: account.loginDone });
    this.logins.set(requestId, session);
    const send = (o) => peer.send({ loginOutput: { requestId, accountId: account.id, ...o } });
    session.on('output', (text) => send({ text }));
    session.on('done', ({ ok, error }) => {
      this.logins.delete(requestId);
      send({ done: true, ok, error });
      this._refreshAccount(account);
    });
    peer.once('close', () => session.cancel());
    send({ text: '' });
  }

  /**
   * A sign-in that happens in a terminal on this machine, in the CLI's own flow: Claude Code (so that nothing of
   * a Claude account's sign-in passes through Relevo) and agy (which only works in a real terminal). The apps
   * show the command to run, and the sign-in is done when the CLI writes its login file or, for a CLI that
   * leaves none to watch, when the account is found signed in after `relevo-host login` asks to check it again.
   */
  _terminalLogin(peer, requestId, account) {
    const same = this.accounts.filter((a) => a.provider === account.provider);
    const arg = same.length > 1 || /\s/.test(account.provider) ? `"${account.name}"` : account.provider;
    const command = `relevo-host login ${arg}`;
    const send = (o) => peer.send({ loginOutput: { requestId, accountId: account.id, ...o } });
    const since = Date.now();
    let done = false;
    const finish = (ok, error) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(timer);
      this.logins.delete(requestId);
      send({ done: true, ok, error });
      if (ok) this._refreshAccount(account);
    };
    const signedIn = () => {
      if (account.loginDone) return account.loginDone(since);
      const status = this.accountsById.get(account.id)?.status;
      return status?.loggedIn === true && status.updatedAt * 1000 > since;
    };
    const poll = setInterval(() => { if (signedIn()) finish(true, null); }, 1500);
    const timer = setTimeout(() => finish(false, i18n.t('Time ran out')), 30 * 60_000);
    this.logins.set(requestId, { cancel: () => finish(false, i18n.t('Cancelled')) });
    peer.once('close', () => finish(false, i18n.t('Cancelled')));
    send({ terminal: command, text: '' });
  }

  // MARK: - Projects and threads

  projects() {
    if (Date.now() - this.projectsCache.at < 5000) return this.projectsCache.list;
    // Every subfolder of the projects folder (unless removed from Relevo) plus folders added from anywhere.
    const root = this._projectsRoot();
    const hidden = new Set(this.state.hiddenProjects);
    const shelved = new Set(this.state.shelvedProjects);
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch {}
    const paths = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name)).map((e) => path.join(root, e.name));
    for (const p of this.state.extraProjects) {
      try { if (fs.statSync(p).isDirectory()) paths.push(p); } catch {}
    }
    const list = [...new Set(paths)].filter((p) => !hidden.has(p))
      .map((p) => clean({ id: uuidFrom(p), name: path.basename(p), path: p, quickActions: this.state.quickActions[p]?.length ? this.state.quickActions[p] : null, hidden: shelved.has(p) || undefined }))
      .sort((x, y) => x.name.localeCompare(y.name));
    this.projectsCache = { at: Date.now(), list };
    return list;
  }

  // MARK: - Push notifications (APNs)

  _apnsConfig() {
    const p = this.state.push?.apns;
    return p?.teamId && p?.keyId && p?.key ? p : null;
  }

  /** Your message waiting in the queue, rewritten before it goes (it keeps its place). */
  editQueued(t, messageId, text) {
    if (!t) throw new Error(i18n.t('That thread no longer exists on the host'));
    const q = t.queued.find((x) => x.id === messageId);
    if (!q) throw new Error(i18n.t('That message is no longer in the queue: it was sent or you removed it'));
    if (q.from) throw new Error(i18n.t("It's a message from another agent: you can send it now or remove it, not edit it"));
    const next = String(text ?? '').trim();
    if (!next) throw new Error(i18n.t("The message can't be left empty: remove it from the queue"));
    q.text = next;
    this._changed(t);
    return {};
  }

  /** Whether a message with this id already arrived (the last 500 ids are kept). */
  _repeatedMessage(id) {
    this.messageIds ??= new Map();
    if (this.messageIds.has(id)) return true;
    this.messageIds.set(id, Date.now());
    if (this.messageIds.size > 500) this.messageIds.delete(this.messageIds.keys().next().value);
    return false;
  }

  /** An iPhone says how to reach it; while connected (app open) it isn't pushed to. */
  _registerDevice(peer, reg) {
    if (!reg?.deviceId) return;
    peer.deviceId = reg.deviceId;
    this.activityPush?.register(reg);
    this._broadcastSnapshot();
    if (!reg.alertToken || !reg.bundleId) return;
    this.state.push ??= { devices: {} };
    this.state.push.devices ??= {};
    const old = this.state.push.devices[reg.deviceId];
    const next = { name: reg.deviceName ?? 'iPhone', token: reg.alertToken, environment: reg.environment === 'production' ? 'production' : 'development', bundleId: reg.bundleId, at: now() };
    if (old && old.token === next.token && old.bundleId === next.bundleId && old.environment === next.environment) return;
    this.state.push.devices[reg.deviceId] = next;
    this._saveState();
    this._broadcastSnapshot();
  }

  /** Your APNs key (.p8), its Key ID and your Team ID; the key itself never leaves the host again. */
  setPushKey({ teamId, keyId, key, clear }) {
    this.state.push ??= { devices: {} };
    if (clear) { delete this.state.push.apns; this._saveState(); this._broadcastSnapshot(); return {}; }
    const team = String(teamId ?? '').trim().toUpperCase(), kid = String(keyId ?? '').trim().toUpperCase();
    if (!/^[A-Z0-9]{10}$/.test(team)) throw new Error(i18n.t('The Team ID has 10 letters and numbers (developer.apple.com › Membership)'));
    if (!/^[A-Z0-9]{10}$/.test(kid)) throw new Error(i18n.t('The Key ID has 10 letters and numbers (you see it next to the key in Certificates › Keys)'));
    const pem = key ? String(key).trim() : this.state.push.apns?.key;
    if (!pem || !validKey(pem)) throw new Error(i18n.t("The key isn't a valid APNs .p8"));
    this.state.push.apns = { teamId: team, keyId: kid, key: pem };
    this._saveState();
    this._broadcastSnapshot();
    return {};
  }

  async testPush() {
    const devices = Object.entries(this.state.push?.devices ?? {});
    if (!this._apnsConfig()) throw new Error(i18n.t('Set up the APNs key first'));
    if (!devices.length) throw new Error(i18n.t('No iPhone has registered its notifications yet: open the app on the iPhone connected to this host'));
    const results = [];
    for (const [id, d] of devices) {
      const r = await this.apns.send(d, { title: `Relevo · ${this.config.name}`, body: i18n.t("Test notification: this is how I'll tell you when an agent needs you."), kind: 'prueba', serverId: this.state.serverId });
      if (r.gone) delete this.state.push.devices[id];
      results.push(`${d.name}: ${r.ok ? i18n.tc('notification', 'sent') : i18n.t('APNs says {status} {reason}', { status: r.status || '', reason: r.reason ?? '' }).trim()}`);
    }
    const activity = this.activityPush.deliver(undefined, { force: true });
    if (activity.length) results.push(i18n.tn(activity.length, 'Live Activity: sent the current state', 'Live Activity: sent the current state to {n} iPhones'));
    this._saveState();
    return { results };
  }

  /**
   * The team's auditor ended a turn: its review (or its answer to the orchestrator) goes on. Not when you stopped
   * it, nor when its model ran out of quota: the relay to another model (or the wait for the quota) carries on
   * with the same audit, and what comes then is still the answer to the orchestrator's question, not a periodic
   * audit of its own.
   */
  _auditTurnEnded(t, r, turn) {
    if (r.stopRequested || r.limitHit) return;
    try {
      this.teams.onAuditFinished(t, { messages: turn.filter((i) => i.kind === 'assistant' && i.text).map((i) => i.text), errors: turn.filter((i) => i.kind === 'error').map((i) => i.text) });
    } catch (e) { this.log(i18n.t('audit: {error}', { error: e.message })); }
  }

  /**
   * Something in a thread needs you: a push to every iPhone that isn't looking at this host right now, if its
   * switch in «Notifications» is on. The same thread and kind notify at most once a minute.
   */
  _push(t, title, body, kind) {
    const group = notifyGroup(kind);
    if (group && !this.settings.notify[group]) return;
    const config = this._apnsConfig();
    const devices = Object.entries(this.state.push?.devices ?? {});
    if (!config || !devices.length) return;
    const key = `${t?.id ?? '-'}|${kind}`;
    if (Date.now() - (this.pushSent.get(key) ?? 0) < 60_000) return;
    this.pushSent.set(key, Date.now());
    const open = new Set([...this.peers].map((p) => p.deviceId).filter(Boolean));
    for (const [id, d] of devices) {
      if (open.has(id)) continue;
      this.apns.send(d, { title, body, threadId: t?.id ?? null, serverId: this.state.serverId, kind }).then((r) => {
        if (r.gone) { delete this.state.push.devices[id]; this._saveState(); }
        else if (!r.ok) this.log(i18n.t('push to {device}: {status} {reason}', { device: d.name, status: r.status ?? '', reason: r.reason ?? '' }));
      });
    }
  }

  /** Whether the guard watches this thread: its own choice, else the host's (on unless turned off). */
  _guarded(t) { return (t.guard ?? this.settings.guard) !== false; }

  _guardRoots(t) {
    const main = t.worktree ? this.projects().find((p) => p.id === t.projectId)?.path : null;
    const team = t.team ? this.teams.byId(t.team.id) : t.auditFor ? this.teams.byId(t.auditFor) : null;
    return guardRoots({ projectPath: t.projectPath, worktreePath: t.worktree?.path, extra: [main, this.config.dataDir, ...(team?.workDirs ?? [])].filter(Boolean) });
  }

  /** Turns the guard on or off for a thread (null: as in the host's settings). */
  setGuard(t, on) {
    t.guard = on === null || on === undefined ? null : !!on;
    const s = this.agents.get(t.id);
    if (s) { s.guarded = this._guarded(t); s.setMode(t.mode); }
    this._changed(t);
    this._saveThread(t);
  }

  _account(t) { return this.accountsById.get(t.accountId) ?? this.accounts[0]; }

  _modelName(account, id) {
    const name = account?.models.find((m) => m.id === id)?.name ?? (!id || id === 'default' ? i18n.t('Default') : id);
    // «Default (Opus)», in the language the account's models were read in: only the model's name is said.
    return /^(?:Default|Predeterminado) \((.+)\)$/.exec(name)?.[1] ?? name;
  }

  /** The account a new thread starts on: the first signed in with quota left, in the configured order. */
  _defaultAccount() {
    const preferred = this.accountsById.get(this.settings.defaultAccountId);
    if (preferred && !preferred.def?.hidden && preferred.status?.loggedIn !== false && !this._exhausted(preferred)) return preferred;
    return this.accounts.find((a) => !a.def?.hidden && a.status?.loggedIn !== false && !this._exhausted(a)) ?? this.accounts.find((a) => !a.def?.hidden) ?? this.accounts[0];
  }

  /**
   * Out of quota for a model (or, without one, for every model of the account). Antigravity's model families
   * run out apart (Gemini, and Claude/GPT): only the model's own family counts.
   */
  _exhausted(a, model) {
    if (a?.kind === 'gemini' && model === undefined) return ['default', 'claude'].every((m) => this._exhausted(a, m));
    return windowsFor(a, model).some((w) => w.percent >= 99.5 && (w.resetsAt ?? Infinity) > now());
  }

  createThread(projectId) {
    const project = this.projects().find((p) => p.id === projectId);
    if (!project) return null;
    const account = this._defaultAccount();
    // A thread nobody has written in yet is titled «New thread» in the host's language; the apps and _startTurn
    // tell it by isUntitled(), which also knows the Spanish title of threads stored before.
    const t = {
      id: uuid(), projectId, projectPath: project.path, title: i18n.t('New thread'), createdAt: now(), updatedAt: now(),
      accountId: account?.id, model: 'default', effort: null, mode: this.settings.defaultMode, sessionId: null, handoffPending: false,
      items: [], totalItems: 0, queued: [], queuePaused: false,
    };
    this.threads.set(t.id, t);
    this._saveThread(t);
    this._broadcastSnapshot();
    return t;
  }

  _rt(t) {
    let r = this.runtime.get(t.id);
    if (!r) {
      r = { isRunning: false, statusLine: null, limit: null, approvals: new Map(), keys: new Map(), dirty: new Set(), sendNow: null, finishedAt: null, pendingSwitch: null };
      this.runtime.set(t.id, r);
    }
    return r;
  }

  _append(t, item) {
    t.items.push(clean({ date: now(), ...item }));
    t.totalItems += 1;
    this._rt(t).dirty.add(item.id);
    return t.items[t.items.length - 1];
  }

  _item(t, id) {
    for (let i = t.items.length - 1; i >= 0; i--) if (t.items[i].id === id) return t.items[i];
    return null;
  }

  _touch(t, item) { this._rt(t).dirty.add(item.id); }

  /**
   * What happened while a thread was on another model: the items since it left its own session (catchUpFrom, a
   * date). Not a position in the list: that moves whenever the thread is saved, since it keeps only its newest
   * items. A small number is such a position, kept by an older host.
   */
  _awayItems(t) {
    const from = t.catchUpFrom ?? 0;
    const away = from > 1e6 ? t.items.filter((i) => (i.date ?? 0) >= from) : t.items.slice(from);
    return away.filter((i) => !t.contextFrom || (i.date ?? 0) >= t.contextFrom);
  }

  /**
   * A team agent's message stuck in a loop (the same order hundreds of times: «buscar 1, 2, 3…»): it's cut where the
   * loop starts and the agent stopped there; the turn ends as usual, so what it said before still goes out.
   */
  _cutLoop(t, it) {
    if (!t.team || it.text.length - (it.loopChecked ?? 0) < 1500) return;
    it.loopChecked = it.text.length;
    const flood = orderFlood(it.text);
    if (!flood.length) return;
    const first = flood.reduce((a, b) => (b.at < a.at ? b : a));
    it.loopCut = { type: first.type, n: first.n };
    it.text = it.text.slice(0, first.at).trimEnd();
    const r = this._rt(t);
    r.statusLine = i18n.t('Relevo is cutting a message stuck in a loop…');
    this.log(i18n.t('“{thread}” was repeating <relevo:{type}> in a loop ({n}): message cut', { thread: t.title, type: first.type, n: first.n }));
    this._append(t, { id: uuid(), kind: 'notice', text: i18n.t('Relevo cut this message: it was repeating “{type}” in a loop ({n} times). What came before still counts.', { type: first.type, n: first.n }) });
    this.agents.get(t.id)?.interrupt();
  }

  send(t, text) {
    if (!text?.trim()) return;
    this.teams.userSpoke(t);
    if (t.attention) { delete t.attention; this._broadcastSnapshot(); } // you've answered
    if (this._rt(t).isRunning) {
      t.queued.push({ id: uuid(), text });
      this._changed(t);
      return;
    }
    this._startTurn(t, text);
  }

  sendNow(t, text, meta = null) {
    if (!text?.trim()) return;
    const r = this._rt(t);
    if (!r.isRunning) { this._startTurn(t, text, false, { ...meta, now: true }); return; }
    const agent = this.agents.get(t.id);
    const cut = () => {
      r.sendNow = text;
      r.sendNowMeta = meta;
      r.statusLine = meta?.from ? i18n.t('Interrupted by {name}…', { name: meta.from.name }) : i18n.t('Interrupting to send your message…');
      this.agents.get(t.id)?.interrupt();
      this._changed(t);
    };
    // Where the agent can take a message mid-turn (Codex's turn/steer) it reads it at its next step and loses
    // nothing of what it was doing. Elsewhere, or if it refuses, the turn is cut and starts again with the message.
    if (typeof agent?.steer !== 'function' || r.steering || r.sendNow) { cut(); return; }
    r.steering = true;
    const settle = (ok) => {
      r.steering = false;
      if (!r.isRunning) { this._startTurn(t, text, false, { ...meta, now: true }); return; }
      if (!ok) { cut(); return; }
      this._append(t, { id: uuid(), kind: 'user', text, from: meta?.from, started: true, steered: true });
      r.statusLine = meta?.from ? i18n.t('{name} redirected it without cutting the turn', { name: meta.from.name }) : i18n.t('Message delivered without cutting the turn');
      this._changed(t);
    };
    Promise.resolve().then(() => agent.steer(meta?.prompt ?? text)).then((ok) => settle(!!ok), () => settle(false));
  }

  /**
   * A message for the turn that is running, only if the agent can take it without the turn being cut (Codex's
   * turn/steer): false at once if it can't. If it refuses after all, or the turn ended meanwhile, `otherwise` runs.
   */
  steer(t, text, meta = null, otherwise = () => {}) {
    const r = this._rt(t);
    const agent = this.agents.get(t.id);
    if (!text?.trim() || !r.isRunning || typeof agent?.steer !== 'function' || r.steering || r.sendNow) return false;
    r.steering = true;
    const settle = (ok) => {
      r.steering = false;
      if (!ok || !r.isRunning) { otherwise(); return; }
      this._append(t, { id: uuid(), kind: 'user', text, from: meta?.from, started: true, steered: true });
      this._changed(t);
    };
    Promise.resolve().then(() => agent.steer(meta?.prompt ?? text)).then((ok) => settle(!!ok), () => settle(false));
    return true;
  }

  stop(t) {
    const r = this._rt(t);
    if (!r.isRunning) return;
    t.queuePaused = t.queued.length > 0;
    r.stopRequested = true;
    r.statusLine = i18n.t('Stopping…');
    this.agents.get(t.id)?.interrupt();
    this._changed(t);
    // An agent that ignores the interrupt (or hasn't started its turn yet) is stopped by force.
    clearTimeout(r.stopTimer);
    r.stopTimer = setTimeout(() => {
      if (!r.isRunning) return;
      this.agents.get(t.id)?.close(true);
      setTimeout(() => {
        if (!r.isRunning) return;
        r.isRunning = false;
        r.statusLine = null;
        r.approvals.clear();
        const stopped = r.turnUserItem && this._item(t, r.turnUserItem);
        if (stopped) stopped.done = true; // stopped by you: not to be resumed after a restart
        this._append(t, { id: uuid(), kind: 'notice', text: i18n.tc('thread', 'Stopped') });
        this._changed(t);
      }, 2000);
    }, 8000);
  }

  /**
   * A turn that has produced nothing for a long time, cut by Relevo (not by you): interrupted the way a loop is,
   * so the turn ends as usual, what it already said goes out, and what waits in its queue is delivered. An agent
   * that ignores the interrupt is stopped by force, and its queue goes on all the same.
   */
  cutStalled(t) {
    const r = this._rt(t);
    if (!r.isRunning) return false;
    r.statusLine = i18n.t('Relevo is cutting a stalled turn…');
    this.agents.get(t.id)?.interrupt();
    this._changed(t);
    clearTimeout(r.stallTimer);
    r.stallTimer = setTimeout(() => {
      if (!r.isRunning) return;
      this.stop(t);
      t.queuePaused = false;
      setTimeout(() => { if (!r.isRunning && t.queued.length && !t.queuePaused) this._next(t); }, 12_000).unref?.();
    }, 30_000);
    r.stallTimer.unref?.();
    return true;
  }

  /**
   * The pending switch happens when the thread has been fully idle for `wait`: no turn, nothing in the
   * background, no question waiting, nothing said lately; and, in a team, after what the agent said last has
   * gone to its orchestrator. Anything that keeps it busy postpones it (the end of that calls this again).
   */
  _switchWhenIdle(t, wait = SWITCH_QUIET) {
    const r = this._rt(t);
    clearTimeout(r.switchTimer);
    if (!r.pendingSwitch) return;
    const target = this.accountsById.get(r.pendingSwitch.accountId);
    r.statusLine = i18n.t('It will switch to {account} as soon as it is completely free', { account: target?.name ?? i18n.t('another model') });
    this._changed(t);
    r.switchTimer = setTimeout(() => {
      r.switchTimer = null;
      if (!r.pendingSwitch || r.isRunning || r.approvals.size) return;
      if (r.backgroundTasks?.length && (r.pendingSwitch.auto || !this._outOfQuota(t))) return;
      const last = t.items[t.items.length - 1];
      if ((last?.date ?? 0) > now() - wait + 0.5) { this._switchWhenIdle(t, wait); return; }
      if (t.team) { try { this.teams.flushUnreported(t); } catch (e) { this.log(i18n.t('team: {error}', { error: e.message })); } }
      const { accountId, model, carryOn, auto, effort, clean } = r.pendingSwitch;
      r.pendingSwitch = null;
      r.statusLine = null;
      this.select(t, accountId, model, carryOn, auto, effort, clean);
      if (!r.isRunning && !r.pendingSwitch) this._next(t);
    }, wait * 1000);
    r.switchTimer.unref?.();
  }

  /**
   * Model or subscription for the thread. Another provider means a new agent that gets the thread's context
   * with the next message (`relay` sends that message right away, to carry on with the task).
   */
  /**
   * The reasoning level a thread goes to another provider with when nobody says one: the one it was working at,
   * if you chose it or its model carries it in the name (Gemini 4 Neon (Medium)), on the nearest level the new
   * model has. An agent at its provider's default goes to the new one's default. Without this, an executor on
   * Neon Medium that ran out of quota landed on GPT-6.1-Sol at low, that model's default.
   */
  _carriedEffort(t, target, model) {
    const own = this._account(t)?.models?.find((x) => x.id === (t.model || 'default'));
    const level = t.effort ?? (!own?.efforts?.length ? own?.defaultEffort : null) ?? null;
    if (!level) return null;
    const to = target?.models?.find((x) => x.id === (model || 'default'));
    if (!to?.efforts?.length) return to?.defaultEffort ? null : level;
    return taskEffortFor(level, 'max', to.efforts);
  }

  /**
   * `effort`: the reasoning effort with the new model (undefined: keeps it on the same provider; on another, see
   * _carriedEffort). `clean`: the new model starts a clean session, with nothing handed over (see cleanStart).
   */
  select(t, accountId, model, carryOn, auto = false, effort = undefined, clean = false) {
    const target = this.accountsById.get(accountId) ?? this._account(t);
    const r = this._rt(t);
    // You chose: no going back to the earlier model by itself, and no more waiting for the old one.
    if (!auto) { t.home = null; r.waitChosen = false; if (r.resumeAt) this._clearLimitTimers(t); }
    if (target.id === t.accountId) {
      const before = t.model;
      t.model = model || 'default';
      this.agents.get(t.id)?.setModel(t.model);
      const effortChanged = effort !== undefined && (effort || null) !== (t.effort ?? null);
      if (effortChanged) { t.effort = effort || null; this.agents.get(t.id)?.setEffort(t.effort); }
      if ((before !== t.model || effortChanged) && t.items.length) this._append(t, { id: uuid(), kind: 'notice', text: `${i18n.t('Model changed to {model}', { model: this._modelName(target, t.model) })}${t.effort ? ` · ${i18n.t('effort {effort}', { effort: t.effort })}` : ''}` });
      this._changed(t);
      if (clean) { this.cleanStart(t); return; }
      if (carryOn && !r.isRunning) this._startTurn(t, 'Sigue con la tarea donde lo dejaste.');
      return;
    }
    // Closing the agent would kill what it left running in the background (a long build, an emulator): the
    // switch waits for it, like it waits for a turn. Not when you change because it's out of quota: it couldn't
    // pick up what that work gives anyway, and the switch would hang on it (a `find /` can take an hour).
    const cut = !auto && !r.isRunning && r.backgroundTasks?.length && this._outOfQuota(t) ? r.backgroundTasks : null;
    if (r.isRunning || (r.backgroundTasks?.length && !cut)) {
      r.pendingSwitch = { accountId: target.id, model, carryOn, auto, effort, clean };
      r.statusLine = r.isRunning ? i18n.t('It will switch to {account} when this turn ends', { account: target.name }) : i18n.t('It will switch to {account} when what runs in the background ends', { account: target.name });
      if (!r.isRunning) this._append(t, { id: uuid(), kind: 'notice', text: i18n.t('The switch to {account} · {model} waits for what runs in the background to end (switching now would cut it)', { account: target.name, model: this._modelName(target, model || 'default') }) });
      this._changed(t);
      return;
    }
    if (cut) {
      const what = cut.map((b) => i18n.t('“{text}”', { text: String(b.description ?? i18n.t('task')).split('\n')[0].slice(0, 80) })).join(', ');
      this._append(t, { id: uuid(), kind: 'notice', text: i18n.t("Switched without waiting for what was running in the background ({tasks}): {account} is out of quota and couldn't pick up its result. It was cut; the new agent knows from the trace.", { tasks: what, account: this._account(t)?.name ?? i18n.t('the agent') }) });
      r.backgroundTasks = [];
    }
    this.agents.get(t.id)?.close();
    this.agents.delete(t.id);
    const from = this._account(t);
    const fromModel = t.model;
    if (effort === undefined) effort = this._carriedEffort(t, target, model);
    // Its session stays available: coming back to this provider resumes it instead of a full handoff.
    t.sessions ??= {};
    if (t.sessionId && RESUMABLE(from)) t.sessions[from.id] = { sessionId: t.sessionId, model: fromModel, at: now() };
    t.accountId = target.id;
    t.model = model || 'default';
    t.effort = effort || null;
    t.sessionId = null;
    t.handoffPending = !clean && this._known(t).some((i) => i.kind === 'user');
    const saved = t.sessions[target.id];
    delete t.sessions[target.id];
    let resumed = false;
    if (saved && t.handoffPending && RESUMABLE(target) && now() - saved.at < RESUME_WITHIN) {
      t.sessionId = saved.sessionId;
      t.handoffPending = false;
      // What it hears is what happened since it left, by date (_awayItems).
      t.catchUpFrom = saved.at;
      resumed = true;
    }
    r.limit = null;
    r.sessionTokens = 0;
    r.context = null;
    // This notice and the two automatic ones start with «Relevo» in every language: the desktop page shows the
    // new account's badge on a notice that starts so.
    this._append(t, {
      id: uuid(), kind: 'notice', accountId: target.id,
      text: `Relevo: ${from.name} · ${this._modelName(from, fromModel)} → ${target.name} · ${this._modelName(target, t.model)}${t.effort ? ` (${i18n.t('effort {effort}', { effort: t.effort })})` : ''}${resumed ? ` · ${i18n.t('it resumes its earlier session and gets only what is new')}` : clean ? ` · ${i18n.t('in a clean session, with nothing handed over')}` : t.handoffPending ? ` · ${i18n.t('context and trace handed over')}` : ''}`,
    });
    this._changed(t);
    if (clean) { this.cleanStart(t, { quiet: true }); return; }
    if (carryOn && (t.handoffPending || t.catchUpFrom != null)) this._startTurn(t, 'Sigue con la tarea donde lo dejó el agente anterior.', true);
  }

  _diskProblem(t) {
    const gb = (n) => (n / 1e9).toFixed(1);
    const data = freeBytes(this.config.dataDir), proj = freeBytes(t.projectPath ?? this.config.projectsRoot);
    if (data < this.config.minFreeDataBytes) return i18n.t("There is little space left for the host's data ({free} GB free in {folder}).", { free: gb(data), folder: this.config.dataDir });
    if (proj < this.config.minFreeProjectsBytes) return i18n.t('There is little space left on the projects disk ({free} GB free).', { free: gb(proj) });
    return null;
  }

  /** A switch you asked for is about to happen (the agent is idle and its jobs are done): it's seconds away. */
  _switchSoon(t) {
    const r = this._rt(t);
    return !!(r.pendingSwitch && !r.pendingSwitch.auto && r.switchTimer && !r.isRunning && !r.backgroundTasks?.length);
  }

  /**
   * A turn that can't start yet waits in the thread's queue, in order: what arrives goes after what was already
   * waiting. What the queue had just handed out (`meta.queued`, from _next) goes back to its place at the front, and
   * so does what was sent to go now (`meta.now`).
   */
  _wait(t, text, meta) {
    if (meta.queued) t.queued.unshift(meta.queued);
    else t.queued[meta.now ? 'unshift' : 'push']({ id: uuid(), text, prompt: meta.prompt, from: meta.from, team: !!meta.from });
  }

  _startTurn(t, text, pendingRequest = false, meta = {}) {
    const r = this._rt(t);
    // What arrives in those seconds (from you or from its team) waits and goes to the new model, right after. And
    // what arrives while it compacts its context, as soon as it is done.
    if (r.compacting || this._switchSoon(t)) {
      this._wait(t, text, meta);
      this._changed(t);
      return;
    }
    this._preTurnSwitch(t);
    const account = this._account(t);
    const problem = this._diskProblem(t);
    if (problem) {
      this._append(t, { id: uuid(), kind: 'error', text: `${problem} ${i18n.t('Not starting the agent, so as not to fill the disk.')}` });
      this._changed(t);
      return;
    }
    if (!fs.existsSync(t.projectPath)) {
      this._append(t, { id: uuid(), kind: 'error', text: i18n.t('The project folder no longer exists: {path}', { path: t.projectPath }) });
      this._changed(t);
      return;
    }
    if (!account) {
      this._append(t, { id: uuid(), kind: 'error', text: i18n.t('No agent is set up on {host}.', { host: this.config.name }) });
      this._changed(t);
      return;
    }
    if (!this.config.fakeAgent && !account.bin && (this._rescanCLIs(true), !this._account(t)?.bin)) {
      this._append(t, { id: uuid(), kind: 'error', text: i18n.t("Can't start {agent}: {why}", { agent: account.agentName, why: this._missingCLI(account) }) });
      this._changed(t);
      return;
    }
    const duplicated = this._extraSubscription(account);
    if (duplicated) {
      this._append(t, { id: uuid(), kind: 'error', text: i18n.t("“{name}” isn't used: {why} Remove it in Settings › Subscriptions and move this thread to another.", { name: account.name, why: oneSubscription(duplicated.name) }) });
      this._changed(t);
      return;
    }
    if (this.pendingRestart) {
      this._wait(t, text, meta);
      if (!t.resumeAfterRestart) this._append(t, { id: uuid(), kind: 'notice', text: i18n.t('Relevo is updating to {version}: what is in the queue goes out as soon as it restarts', { version: this.pendingRestart.version }) });
      t.resumeAfterRestart = true;
      this._changed(t);
      this._saveState();
      return;
    }
    if (!this._agentSlot(t)) {
      this._wait(t, text, meta);
      r.statusLine = i18n.t('Waiting: {n} agents are already working on {host}', { n: this.settings.maxAgents, host: this.config.name });
      this._changed(t);
      return;
    }
    if (isUntitled(t.title)) {
      const first = text.trim().split('\n')[0];
      t.title = first.length > 60 ? `${first.slice(0, 57)}…` : first;
    }
    let prompt = meta.prompt ?? text;
    // What this message carries only once (the handoff, the team's instructions): if the agent never gets to read
    // it (it fails to start, or has no quota), the next message carries it again (see «carry» in _agent).
    const carry = { handoffPending: !!t.handoffPending, freshSession: !!t.freshSession, handoffNote: t.handoffNote ?? null, catchUpFrom: t.catchUpFrom ?? null, unprimed: !!t.team && !t.teamPrimed, sessionFrom: t.sessionFrom ?? null, lastTrace: t.lastTrace ?? null, clean: !!t.cleanSession };
    // Back in its own session after a while on another model: what it knew is old, so a team member gets the
    // team's memory again (decisions, library, board), as a fresh session would. Started clean: the team's memory
    // and its task, nothing else.
    const runs = t.team ? this.teams.runsFor(t) : null; // results kept for its orchestrator: kept until it answers
    const teamPrefix = this.teams.promptPrefix(t, t.cleanSession ? 'clean' : t.handoffPending || t.catchUpFrom != null, meta.from);
    t.cleanSession = false;
    if (t.handoffPending) {
      const accounts = new Map(this.accounts.map((a) => [a.id, a]));
      const workState = this._workState(t.projectPath);
      const known = this._known(t);
      // The trace a renewed session gets is the session that just ended (it points to the one before, and so on):
      // the earlier ones went into earlier traces. Another agent taking over gets all the thread since its clean start.
      const renewed = !!t.freshSession;
      const traced = renewed && t.sessionFrom ? known.filter((i) => (i.date ?? 0) >= t.sessionFrom) : known;
      const traceFile = saveTrace({ dir: this._traceDir(t), threadId: t.id, title: t.title, items: traced, accounts, workState, previous: renewed ? t.lastTrace : null });
      const background = (t.bgLog ?? []).filter((b) => now() - (b.endedAt ?? now()) < 3 * 3600);
      const note = !t.team && t.freshSession ? t.handoffNote : null;
      // The message as it was written for this agent (a team's task goes with its header, its task number and
      // the team's status), not only its bare text. A team member renewed already gets its note, its task and the
      // team's memory with the team's instructions: here only the git state and its last exchange.
      prompt = handoffText({ items: known, accounts, projectPath: t.projectPath, target: account, pendingRequest, workState, traceFile, fresh: renewed, background, note, fromTeam: !!meta.from, slim: renewed && !!t.team }) + prompt;
      t.freshSession = false;
      t.handoffNote = null;
      t.handoffPending = false;
      t.catchUpFrom = null;
      t.sessionFrom = now();
      t.lastTrace = traceFile;
    } else if (t.catchUpFrom != null) {
      // Back in its own session: only what happened while it was away.
      const accounts = new Map(this.accounts.map((a) => [a.id, a]));
      const away = this._awayItems(t);
      const workState = this._workState(t.projectPath);
      const traceFile = saveTrace({ dir: this._traceDir(t), threadId: t.id, title: t.title, items: away, accounts, workState });
      prompt = catchUpText({ items: away, accounts, workState, pendingRequest, traceFile, fromTeam: !!meta.from }) + prompt;
      t.catchUpFrom = null;
    }
    if (t.restoreNote) { prompt = `${t.restoreNote}\n\n${prompt}`; t.restoreNote = null; }
    prompt = teamPrefix + prompt;
    const userItem = this._append(t, { id: uuid(), kind: 'user', text, from: meta.from, started: true });
    r.turnUserItem = userItem.id;
    // The project as it was before this turn, to show what the turn changed and to go back to it. In the
    // background: in a big repository it takes seconds, and the host can't stop for them (the agent starts now;
    // it takes longer than that to change a file).
    r.turnBefore = gitops.snapshotAsync(t.projectPath)
      .then((tree) => { if (tree) { userItem.turnBefore = tree; this._touch(t, userItem); } return tree; })
      .catch(() => null);
    r.sentOrders = new Set();
    r.waitingTimer = false;
    r.stopRequested = false;
    r.suggestion = null;
    r.suggestionDismissed = false;
    this._clearLimitTimers(t);
    r.isRunning = true;
    r.turnStartedAt = now();
    r.limit = null;
    r.turnItems = [];
    r.statusLine = t.items.filter((i) => i.kind === 'user').length > 1 ? i18n.t('Thinking…') : i18n.t('Starting {agent}…', { agent: account.agentName });
    r.runs = runs;
    r.carry = carry.handoffPending || carry.catchUpFrom != null || carry.unprimed ? carry : null;
    t.updatedAt = now();
    this._agent(t).send(prompt);
    this._changed(t);
  }

  /**
   * Where a handoff's full conversation goes: inside the project (.relevo/trazas, kept out of git), where the
   * next agent can read it without asking; outside a repository, the host's data folder.
   */
  _traceDir(t) {
    if (gitops.exclude(t.projectPath, '/.relevo/')) return path.join(t.projectPath, '.relevo', 'trazas');
    return path.join(this.config.dataDir, 'handoffs');
  }

  /** Room for one more agent process: closes the longest-idle one when needed. */
  _agentSlot(t) {
    if (this.agents.get(t.id)?.alive) return true;
    const alive = [...this.agents.entries()].filter(([, s]) => s.alive);
    if (alive.length < this.settings.maxAgents) return true;
    const idle = alive.filter(([id, s]) => !s.turnActive && !this._rt(this.threads.get(id)).approvals.size && !this._rt(this.threads.get(id)).backgroundTasks?.length)
      .sort(([, a], [, b]) => a.lastActive - b.lastActive);
    if (!idle.length) return false;
    idle[0][1].close(true);
    return true;
  }

  /** Daybreak for the thread's next Codex turn: the program its model accepts for this account (null: Codex decides). */
  _cyber(t) {
    if (!t.daybreak) return null;
    const a = this._account(t);
    if (a?.kind !== 'codex') return null;
    const m = a.models?.find((x) => x.id === t.model);
    return m && m.daybreak !== undefined ? m.daybreak || null : 'daybreakBlue';
  }

  /**
   * The environment an agent runs with: its account's, plus limits on what each model call carries. Every call
   * of a turn rereads the whole session, and Claude Code compacts only near the window it knows for the model
   * (1M for one it doesn't, like DeepSeek's or a local server's): a team's executors went through long tasks
   * rereading 300–500 k tokens a call, and a local server refused requests past its own window. So Claude Code
   * compacts inside a turn at the account's server window, and in a team at 200 k at most, with a command's
   * output and a file read kept shorter; an Antigravity executor or researcher compacts at 150 k. What the
   * host's environment sets wins.
   */
  _agentEnv(t, account) {
    const host = this.config.agentEnv ?? {};
    const team = !!t.team;
    const extra = {};
    if (account.kind === 'claude' || account.kind?.startsWith('api:')) {
      const server = account.status?.contextWindow;
      const cap = Math.min(server > 0 ? server : Infinity, team ? TEAM_LIMITS.compactWindow : Infinity);
      // Claude Code takes 100 k to 1M: a smaller server is left to the renewal between turns.
      if (Number.isFinite(cap) && cap >= 100_000) extra.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(cap);
      if (team) {
        extra.BASH_MAX_OUTPUT_LENGTH = String(TEAM_LIMITS.commandOutput);
        extra.CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS = String(TEAM_LIMITS.fileRead);
      }
    } else if (account.kind === 'gemini' && team && t.team.role !== 'orchestrator') {
      extra.AGY_CLI_AUTO_COMPACT_OVERRIDE = TEAM_LIMITS.agyCompactAt;
    }
    const keys = Object.keys(extra).filter((k) => host[k] === undefined);
    if (!keys.length) return account.env;
    return { ...account.env, ...Object.fromEntries(keys.map((k) => [k, extra[k]])) };
  }

  _agent(t) {
    let s = this.agents.get(t.id);
    if (s) return s;
    const r0 = this._rt(t);
    const account = this._account(t);
    const Session = this.config.fakeAgent ? FakeSession : account.Session;
    r0.backgroundTasks = []; // a new process: nothing of the old one is still running
    s = new Session({
      bin: account.bin, args: account.args, cwd: t.projectPath, env: this._agentEnv(t, account), model: t.model, effort: t.effort, mode: t.mode,
      resumeId: t.sessionId, agentName: account.agentName, loginHint: account.loginHint, guarded: this._guarded(t), authenticate: account.authenticate,
      cyber: () => this._cyber(t), agent: this.config.fakeAgent ? null : account.leanAgent?.() ?? null,
      fullAccessSettings: this.config.fakeAgent ? null : account.fullAccessSettings?.() ?? null,
      guardHook: this.config.fakeAgent ? null : account.guardHook?.() ?? null,
    });
    this.agents.set(t.id, s);
    const r = this._rt(t);
    const item = (key, make) => {
      let id = r.keys.get(key);
      let it = id && this._item(t, id);
      if (!it) { it = this._append(t, make()); r.keys.set(key, it.id); r.turnItems?.push(it.id); }
      return it;
    };
    const assistant = () => ({ id: uuid(), kind: 'assistant', text: '', accountId: account.id, model: t.model });
    s.on('session', (id) => { t.sessionId = id; this._saveThread(t); });
    s.on('models', (models) => {
      account.models = models;
      this._saveState();
      this._broadcastSnapshot();
    });
    s.on('status', (text) => { r.statusLine = text; this._changed(t, false); });
    // The agent is answering: it got what this turn carried.
    const read = () => {
      r.carry = null;
      if (r.runs) { const ids = r.runs; r.runs = null; this.teams.runsRead(t, ids); }
    };
    s.on('textDelta', (key, text) => { read(); r.lastOutputAt = now(); r.waitingTimer = false; const it = item(`a:${key}`, assistant); if (it.loopCut) return; it.text += text; this._cutLoop(t, it); this._touch(t, it); this._changed(t, false); });
    s.on('textFinal', (key, text) => {
      read(); r.lastOutputAt = now(); const it = item(`a:${key}`, assistant); if (it.loopCut) return; it.text = text; this._cutLoop(t, it); this._touch(t, it); this._changed(t, false);
      if (t.team && !it.loopCut) { try { this.teams.onAssistantText(t, it); } catch (e) { this.log(i18n.t('team: {error}', { error: e.message })); } }
    });
    s.on('reasoningDelta', (key, text) => {
      read();
      const it = item(`r:${key}`, () => ({ id: uuid(), kind: 'reasoning', text: '' }));
      it.text += text; this._touch(t, it); this._changed(t, false);
    });
    s.on('reasoningFinal', (key, text) => {
      const it = item(`r:${key}`, () => ({ id: uuid(), kind: 'reasoning', text: '' }));
      it.text = text; this._touch(t, it); this._changed(t, false);
    });
    s.on('toolStarted', (key, name, title, input) => {
      read();
      r.lastOutputAt = now();
      const it = item(`t:${key}`, () => ({ id: uuid(), kind: 'tool', text: title, title, toolName: name, toolState: 'running' }));
      // Some agents (Antigravity) announce a tool before its parameters: the real title comes later.
      if (title && title !== name && it.title !== title) { it.title = title; it.text = title; }
      if (input?.command && !it.output) it.output = `$ ${input.command}`;
      if (t.team) {
        const said = (r.turnItems ?? []).map((id) => this._item(t, id)).filter((x) => x?.kind === 'assistant').map((x) => x.text).join('\n\n');
        this.teams.onToolStarted(t, name, title, input, said);
      }
      // Claude's plan, as a checklist: the handoff carries the latest one.
      if (name === 'TodoWrite' && Array.isArray(input?.todos)) {
        it.plan = input.todos.map((x) => `${x.status === 'completed' ? '[x]' : x.status === 'in_progress' ? '[~]' : '[ ]'} ${x.content ?? x.activeForm ?? ''}`).join('\n');
      }
      r.statusLine = title; r.statusCommand = input?.command ? title : null; this._touch(t, it); this._changed(t, false);
    });
    s.on('toolOutput', (key, text) => {
      r.lastOutputAt = now();
      const it = item(`t:${key}`, () => ({ id: uuid(), kind: 'tool', text: i18n.t('Command'), toolState: 'running' }));
      it.output = ((it.output ?? '') + text).slice(-4000); this._touch(t, it); this._changed(t, false);
    });
    s.on('toolFinished', (key, ok, output) => {
      r.lastOutputAt = now();
      const it = item(`t:${key}`, () => ({ id: uuid(), kind: 'tool', text: i18n.t('Tool'), toolState: 'running' }));
      it.toolState = ok ? 'done' : 'failed';
      if (output) it.output = output;
      this._touch(t, it); this._changed(t, false);
    });
    // Why the guard stops a request. One of Antigravity's may carry several actions, and folders of its own it may use.
    const stopped = (req, cwd) => {
      for (const a of req.actions?.length ? req.actions : [req]) {
        const held = checkRequest(a, { roots: [...this._guardRoots(t), ...(a.ownRoots ?? [])], cwd: a.cwd ?? req.cwd ?? cwd });
        if (held) return held;
      }
      return null;
    };
    // What Relevo answers by itself, at once: `answered`, and the guard's reason when it stopped it.
    const answerNow = (req) => {
      // The team's auditor only reads, and nobody waits by it: Relevo answers its requests at once.
      if (t.auditFor && this.teams.auditApproval(t, req, req.questions?.length ? null : stopped(req, t.projectPath))) { this._changed(t); return { answered: true }; }
      // The guard: in full access the agent goes on by itself unless what it asks can't be undone or leaves the
      // project folder; then it waits for you, in any mode, with the reason.
      const held = !req.questions?.length && this._guarded(t) ? stopped(req, t.worktree?.path ?? t.projectPath) : null;
      // A team agent writing in your mailbox to the orchestrator would speak as you: refused at once, with the way.
      if (held?.mailbox && t.team) {
        const deny = (req.options ?? []).find((o) => !o.isAllow)?.id ?? 'deny';
        req.respond(deny, null, 'La carpeta .relevo/al-orquestador es el buzón del usuario y de su auditor externo: no escribas en ella. Para hablar con el orquestador, termina tu turno con tu informe o con <relevo:pregunta>.');
        this._append(t, { id: uuid(), kind: 'notice', text: i18n.t('Relevo stopped it from writing in your mailbox to the orchestrator (.relevo/al-orquestador)') });
        this._changed(t);
        return { answered: true };
      }
      if (!held && t.mode === 'full' && this._guarded(t) && !req.questions?.length) {
        const allow = (req.options ?? []).find((o) => o.isAllow && !/always|siempre/i.test(`${o.id} ${o.label}`)) ?? (req.options ?? []).find((o) => o.isAllow);
        if (allow) { req.respond(allow.id); return { answered: true }; }
      }
      return { answered: false, held };
    };
    // Antigravity ends its turn at a step it was denied: what Relevo lets through goes on in the same turn, before
    // its end delivers what waits in the queue.
    s.on('denied', answerNow);
    // Antigravity about to act, under the guard: only what the guard stops waits for someone. The rest goes on, or is
    // agy's to decide in a mode that asks.
    s.on('judge', (req) => {
      const { answered, held } = answerNow(req);
      if (answered) return;
      if (held) ask(req, held);
      else req.respond('pass');
    });
    s.on('approval', (req) => {
      const { answered, held } = answerNow(req);
      if (!answered) ask(req, held);
    });
    const ask = (req, held) => {
      const it = this._append(t, {
        id: uuid(), kind: 'approval', text: req.title, title: held ? i18n.t('Relevo stopped it: {reason}', { reason: held.reason }) : req.title,
        output: held ? [req.title, req.command && req.command !== req.title ? req.command : null, req.detail].filter(Boolean).join('\n') : req.detail || null,
        options: req.options, questions: req.questions || null, guard: held ? held.reason : undefined,
      });
      r.approvals.set(it.id, req.respond);
      r.statusLine = it.questions?.length ? i18n.t('Waiting for your answer…') : held ? i18n.t('Relevo stopped an action: it waits for your permission') : i18n.t('Waiting for your approval…');
      // In a team, the orchestrator decides first, deletions included (what's clearly disposable it allows; else it
      // sends the agent to another way or to note it for later). Disks are always yours, and so is a forced push
      // unless you gave those to the team's orchestrator.
      if (held && (!held.userOnly || this.teams.leadDecidesPush(t, held)) && this.teams.onApproval(t, it, req, held)) { this._changed(t); return; }
      if (held) {
        t.attention = { kind: 'guard', text: `${held.reason}: ${String(req.command ?? req.title ?? '').slice(0, 160)}`, at: now() };
        this._push(t, i18n.t('Relevo stopped an action · {thread}', { thread: t.team?.name ?? t.title }), t.team ? i18n.t("{reason}. You decide whether it goes ahead (if you don't answer in 2 min, it is denied and the agent looks for another way).", { reason: held.reason }) : i18n.t('{reason}. You decide whether it goes ahead.', { reason: held.reason }), 'guard');
        this._changed(t);
        this._broadcastSnapshot();
        return;
      }
      if (this.teams.onApproval(t, it, req)) return;
      // You have to answer it (a member's question goes to the orchestrator first; a permission needs you).
      if (!(t.team && t.team.role !== 'orchestrator' && it.questions?.length)) {
        const who = t.team?.name ?? t.title;
        this._push(t, it.questions?.length ? i18n.t('{name} has a question for you', { name: who }) : i18n.t('{name} needs your permission', { name: who }), String(it.questions?.[0]?.question ?? it.title ?? '').slice(0, 300), 'approval');
      }
      this._changed(t);
    };
    s.on('notice', (text) => { this._append(t, { id: uuid(), kind: 'notice', text }); this._changed(t); });
    s.on('backgroundTasks', (list) => {
      // What ran in the background lately, for the brief of whoever takes over.
      const before = new Set((r.backgroundTasks ?? []).map((b) => b.id));
      const nowIds = new Set(list.map((b) => b.id));
      t.bgLog ??= [];
      for (const b of list) if (!before.has(b.id) && !t.bgLog.some((x) => x.id === b.id)) t.bgLog.push({ id: b.id, description: b.description, startedAt: b.startedAt ?? now() });
      for (const x of t.bgLog) if (!x.endedAt && before.has(x.id) && !nowIds.has(x.id)) x.endedAt = now();
      t.bgLog = t.bgLog.slice(-8);
      r.backgroundTasks = list;
      this._changed(t);
      this._checkRestart();
      // A switch waiting for this work happens once the agent is really idle: the end of a job often wakes it
      // up to say what came of it, and that has to be said (and reach its team) on the model that did it.
      if (!list.length && r.pendingSwitch && !r.isRunning) this._switchWhenIdle(t, SWITCH_AFTER_JOB);
    });
    s.on('context', (used, window, call = true, cached = null) => {
      r.context = { used, window: this._contextWindow(account, window) };
      // What a model call processed is what it cost, its part read from cache apart: a team member's task adds it up.
      if (call && t.team) { try { this.teams.onModelCall(t, used, cached); } catch (e) { this.log(i18n.t('team: {error}', { error: e.message })); } }
    });
    s.on('compacted', (c) => { if (r.compacting) { r.compacting.ok = c?.ok !== false; r.compacting.asText = !!c?.asText; } });
    // It compacted by itself in the middle of its work: a team member's task counts it.
    s.on('selfCompacted', () => { if (t.team) { try { this.teams.onSelfCompact(t); } catch (e) { this.log(i18n.t('team: {error}', { error: e.message })); } } });
    s.on('failure', (f) => {
      this._append(t, { id: uuid(), kind: 'error', text: f.message, accountId: account.id });
      if (f.kind === 'auth') {
        account.status = { ...(account.status ?? {}), loggedIn: false, error: i18n.t('Not signed in: Settings › Subscriptions › Sign in') };
        this._append(t, { id: uuid(), kind: 'notice', text: i18n.t('Sign in to {account} on {host}: Settings › Subscriptions (or “relevo-host login” on the host).', { account: account.name, host: this.config.name }) });
      }
      if (f.kind === 'limit' || f.kind === 'unavailable') {
        r.limit = { accountId: account.id, message: f.message, resetsAt: f.resetsAt ?? null, isCapacity: f.kind === 'unavailable', isNoPlan: false };
        if (f.kind === 'limit') { r.limitHit = true; this._noteLimit(account, t.model, f.resetsAt); }
      }
      if (f.kind === 'badModel') this._modelRefused(t, account);
      if (f.kind === 'sessionLost' || f.kind === 'badHistory') {
        // The CLI lost its session, or the server can't take something already in it (every later request would
        // fail the same way): a fresh one gets the thread's context instead.
        t.sessionId = null;
        t.handoffPending = this._known(t).some((i) => i.kind === 'user');
        if (this.agents.get(t.id) === s) this.agents.delete(t.id);
        if (f.kind === 'badHistory') {
          setImmediate(() => s.close?.()); // once this turn has ended: its process is still running
          this._append(t, { id: uuid(), kind: 'notice', text: i18n.t("The server doesn't take something that is already in this session: the next message starts a new one with the thread's context") });
        }
      }
      if (t.queued.length) t.queuePaused = true;
      this._changed(t);
    });
    s.on('usage', ({ windows, plan }) => {
      account.status = { ...(account.status ?? {}), loggedIn: true, windows, plan: plan ?? account.status?.plan ?? null, updatedAt: now() };
      this._broadcastSnapshot();
    });
    s.on('tokens', (u) => {
      // Antigravity says the conversation's total; the others are added up turn by turn.
      r.sessionTokens = u.conversationTotal ?? ((r.sessionTokens ?? 0) + (u.tokens ?? 0));
      const lastAssistant = [...(r.turnItems ?? [])].reverse().map((id) => this._item(t, id)).find((x) => x?.kind === 'assistant');
      const target = lastAssistant ?? t.items[t.items.length - 1];
      if (!target) return;
      target.usage = clean({ tokens: u.tokens, cacheShare: u.cacheShare, cost: u.cost, costEstimated: true, paid: false });
      this._touch(t, target);
    });
    s.on('turnStarted', (reason) => {
      r.isRunning = true;
      r.turnStartedAt = now();
      r.turnItems = [];
      r.statusLine = i18n.t('{account} resumes on its own…', { account: account.name });
      if (reason) this._append(t, { id: uuid(), kind: 'notice', text: reason });
      this._changed(t);
    });
    s.on('turnFinished', () => {
      // Its own compaction ended (_compact): not a turn of work, so not reported to a team. Out of quota on it: the
      // limit is handled as after any turn.
      if (r.compacting) {
        const limited = !!r.limitHit;
        r.limitHit = false;
        this._compactDone(t, !!r.compacting.ok && !limited, { goOn: !limited });
        if (limited) this._onLimit(t);
        return;
      }
      r.runs = null; // not read, they are still kept: the next turn brings them
      // It never got to read the handoff or the team's instructions: they go again with the next message.
      if (r.carry) {
        const c = r.carry;
        r.carry = null;
        if (c.handoffPending) { t.handoffPending = true; t.freshSession ||= c.freshSession; t.handoffNote ??= c.handoffNote; t.sessionFrom = c.sessionFrom; t.lastTrace = c.lastTrace; }
        if (c.catchUpFrom != null && t.catchUpFrom == null && !t.handoffPending) t.catchUpFrom = c.catchUpFrom;
        if (c.unprimed) t.teamPrimed = false;
        if (c.clean) t.cleanSession = true;
        const what = c.handoffPending ? i18n.t("The handoff didn't reach it: the next message sends it again") : c.catchUpFrom != null ? i18n.t("What happened while it was away didn't reach it: the next message sends it again") : i18n.t("The team's instructions didn't reach it: the next message sends them again");
        this._append(t, { id: uuid(), kind: 'notice', text: what });
      }
      // A turn that ran means the account is signed in, whatever the last probe said.
      if (account.status?.loggedIn === false && !r.limit) this._refreshAccount(account);
      r.isRunning = false;
      r.statusLine = null;
      r.finishedAt = Date.now();
      const userItem = r.turnUserItem && this._item(t, r.turnUserItem);
      if (userItem) userItem.done = true;
      if (userItem && r.turnBefore) {
        // «3 files · +40 −12» under the reply: what this turn changed (in the background, as at its start).
        const before = r.turnBefore;
        r.turnBefore = null;
        before.then(async (tree) => {
          if (!tree) return;
          const after = await gitops.snapshotAsync(t.projectPath);
          if (!after) return;
          userItem.turnAfter = after;
          const files = after !== tree ? await gitops.numstatAsync(t.projectPath, tree, after) : [];
          userItem.turnChanges = files.length ? { files: files.length, added: files.reduce((n, f) => n + f.added, 0), removed: files.reduce((n, f) => n + f.removed, 0) } : null;
          this._touch(t, userItem);
          this._changed(t);
        }).catch(() => {});
      }
      this._workState(t.projectPath, true);
      for (const [id] of r.approvals) {
        const it = this._item(t, id);
        if (it && !it.resolution) { it.resolution = i18n.t('No answer'); this._touch(t, it); }
      }
      r.approvals.clear();
      r.keys.clear();
      t.updatedAt = now();
      this._changed(t);
      // A model change waiting for this turn to end doesn't make it any less finished: it reports, then switches.
      // Only what's new since the last report (a turn the agent resumed by itself continues the same request, as
      // agy does after a command Relevo let through), found by the last item reported: a position in the list
      // moves whenever the thread is saved, since it keeps only its newest items (_saveThread).
      const lastReported = r.reported?.get(userItem?.id);
      const after = lastReported ? t.items.findIndex((i) => i.id === lastReported) + 1 : 0;
      const start = Math.max(userItem ? t.items.indexOf(userItem) + 1 : 0, after);
      const turn = t.items.slice(start);
      // Out of quota only if this turn really ended on an error: a stale flag must never swallow a report.
      if (r.limitHit && !turn.some((i) => i.kind === 'error')) { this.log(i18n.t('team: “{thread}” had a limit marked with no error in this turn; it is reported all the same', { thread: t.title })); r.limitHit = false; }
      if (t.auditFor && !t.team) this._auditTurnEnded(t, r, turn);
      const member = t.team ? this.teams.memberOf(t) : null;
      // Relevo closing a handoff note's turn that had nothing left to give (Teams._closeNoteTurn), even if it had
      // to stop it: the note counts and the session renews.
      const noteCut = !!member?.noteRequested && r.stallCutFor != null && r.stallCutFor === r.turnStartedAt && !r.limitHit && !r.sendNow;
      const skip = !t.team || noteCut ? null : r.limitHit ? 'límite de cuota' : r.sendNow ? 'mensaje urgente' : r.stopRequested ? 'detenido' : null;
      if (t.team && skip) {
        this.log(i18n.t("team: the turn of “{thread}” isn't reported ({why})", { thread: t.title, why: skip }));
        // Its handoff note was cut short: no renewal now (the next long turn asks again), and never «renewing» for good.
        if (member?.noteRequested) member.noteRequested = false;
        // Stopped by you or out of quota: deliberately not reported (nor its orders sent). The others carry on.
        for (const i of turn) if (i.kind === 'assistant') i.teamSkip = true;
        // Why its orchestrator heard nothing: if it then sits idle with its task open, the watchdog says so.
        t.teamSkipped = { why: skip, at: now() };
      } else if (t.team) {
        r.reported = new Map([[userItem?.id, t.items.at(-1)?.id]]);
        try {
          this.teams.onTurnFinished(t, {
            items: turn.filter((i) => i.kind === 'assistant' && i.text),
            text: turn.filter((i) => i.kind === 'assistant' && i.text).map((i) => i.text).join('\n\n'),
            messages: turn.filter((i) => i.kind === 'assistant' && i.text).map((i) => i.text),
            changes: userItem?.turnChanges ?? null,
            blank: blankCommands(turn),
            errors: turn.filter((i) => i.kind === 'error').map((i) => i.text),
            // Only what this turn left running means «it's waiting»: a job from before (maybe the very one whose end
            // woke it up, still listed for a moment) doesn't hold back what it says now.
            background: (r.backgroundTasks ?? []).filter((b) => (b.startedAt ?? 0) >= (r.turnStartedAt ?? 0) - 2),
            // Not a word, an order, a command or an error, and not cut by Relevo: the model's reply got lost.
            silent: !turn.some((i) => (i.kind === 'assistant' && i.text?.trim()) || i.kind === 'tool' || i.kind === 'error') && r.stallCutFor !== r.turnStartedAt,
            input: userItem ?? null,
          });
        } catch (e) {
          this.log(i18n.t('team: failed to report the turn of “{thread}”: {error}', { thread: t.title, error: e?.stack ?? e }));
        }
      }
      // A switch you asked for waits until the agent is fully idle (no turn, no job, nothing said for a moment);
      // what's queued for it goes after, on the new model. Only a relay for quota goes at once.
      if (r.pendingSwitch && !r.pendingSwitch.auto && !r.sendNow) {
        this._switchWhenIdle(t);
        this._checkRestart();
        return;
      }
      if (r.pendingSwitch) {
        const { accountId, model, carryOn, auto, effort, clean } = r.pendingSwitch;
        r.pendingSwitch = null;
        this.select(t, accountId, model, carryOn, auto, effort, clean);
        if (r.pendingSwitch || r.isRunning) return; // still waiting for its background work, or carrying on
      }
      if (!t.team && t.noteRequested) this._renewSolo(t, turn);
      if (t.cleanWanted) this.cleanStart(t);
      if (r.sendNow) { const text = r.sendNow, meta = { ...r.sendNowMeta, now: true }; r.sendNow = null; r.sendNowMeta = null; this._startTurn(t, text, false, meta); return; }
      this._checkRestart();
      if (r.limitHit) { r.limitHit = false; this._onLimit(t); return; }
      if (!t.aiTitled && t.items.some((i) => i.kind === 'assistant' && i.text)) this._aiTitle(t).catch(() => {});
      if (this._maybeRenewSolo(t)) return;
      this._next(t);
      for (const other of this.threads.values()) if (other !== t && other.queued.length && !this._rt(other).isRunning && !other.queuePaused) this._next(other);
    });
    return s;
  }

  _next(t) {
    const r = this._rt(t);
    if (r.isRunning || t.queuePaused || !t.queued.length) return;
    const q = t.queued.shift();
    this._startTurn(t, q.text, false, { prompt: q.prompt, from: q.from, queued: q });
  }

  _resolve(t, itemId, optionId, answers, note = null) {
    const r = this._rt(t);
    const respond = r.approvals.get(itemId);
    const it = this._item(t, itemId);
    if (!respond || !it || it.resolution) return;
    r.approvals.delete(itemId);
    if (answers) {
      it.answers = answers;
      it.resolution = i18n.tc('approval', 'Answered');
      respond('answer', answers);
    } else {
      const option = (it.options ?? []).find((o) => o.id === optionId);
      it.resolution = option?.label ?? optionId;
      respond(optionId, null, note);
    }
    r.statusLine = i18n.t('Thinking…');
    // The action Relevo stopped (or the orchestrator passed on to you) has been decided: the thread no longer waits.
    if (t.attention?.kind === 'guard' && ![...r.approvals.keys()].some((id) => { const x = this._item(t, id); return x?.guard || x?.escalated; })) { delete t.attention; this._broadcastSnapshot(); }
    this._touch(t, it);
    this._changed(t);
  }

  // MARK: - Running out of quota

  _planSummary(plan) {
    switch (plan?.mode) {
      case 'mostQuota': return i18n.t('move to the one with most quota');
      case 'wait': return i18n.t('wait for the reset and carry on');
      case 'smart': return plan.tier === 'light' ? i18n.t('automatic: a light model with quota') : i18n.t('automatic: the most powerful model with quota');
      case 'chain': return plan.targets.map((x) => {
        const a = this.accountsById.get(x.accountId);
        return `${a?.name ?? '?'} · ${a?.models.find((m) => m.id === x.model)?.name ?? x.model}`;
      }).join(i18n.t(', then '));
      default: return i18n.t('tell me');
    }
  }

  _clearLimitTimers(t) {
    const r = this._rt(t);
    clearTimeout(r.relayTimer);
    r.relayTimer = null;
    r.pendingRelay = null;
    r.resumeAt = null;
    r.resumeUnknown = false;
  }

  // MARK: - Out of quota: where to go

  /** A limit hit, remembered for every thread: per model in Antigravity (each family has its quota), per account elsewhere. */
  _noteLimit(account, model, resetsAt) {
    this.modelLimits ??= new Map();
    const key = account.kind === 'gemini' ? `${account.id}|${model || 'default'}` : `${account.id}|*`;
    this.modelLimits.set(key, { until: resetsAt ?? now() + 3600, at: now() });
  }

  /**
   * The window a session works in: what its agent reports, never past what the account's own server gives a
   * request. A local llama.cpp started with -c 131072 takes 131 k while Claude Code reports 1M for a model it
   * doesn't know, so its sessions are renewed at 75 % of the 131 k, whatever renewal the thread has. A server
   * that wasn't reached is asked again (at most once a minute) and counts from the next turn.
   */
  _contextWindow(account, reported) {
    const a = this.accountsById?.get(account.id) ?? account;
    const server = a.status?.contextWindow;
    if (a.readsServerWindow && server === undefined && !a.refreshing && now() - (a.status?.updatedAt ?? 0) > 60) this._refreshAccount(a)?.catch?.(() => {});
    if (!(server > 0)) return reported ?? null;
    return reported > 0 ? Math.min(reported, server) : server;
  }

  /** Where this agent's session is renewed: its own choice, else the host's (0: only when nearly full). */
  _renewAt(t) {
    return Number(t?.renewAt ?? this.settings.renewAt ?? RENEW_DEFAULT);
  }

  /**
   * Context size past which a session is renewed: the agent's or the host's choice, never past 75 % of the
   * model's window. «Only when nearly full» is that 75 % (a 1M model keeps 750 k), or 400 k with no window known.
   */
  _renewLimit(r, t = null) {
    const at = this._renewAt(t);
    const window = r.context?.window;
    if (!(at > 0)) return window ? window * REFRESH.share : REFRESH.cap;
    return window ? Math.min(window * REFRESH.share, at) : at;
  }

  /**
   * A thread on its own (not in a team) whose session got long: it writes its handoff note in one short turn,
   * then goes on in a fresh session that gets the note, a summary and the trace. Never while it works, waits for
   * you or has something in the background. Off with «renewAt: 0» (then a team still renews near the full window).
   */
  _maybeRenewSolo(t) {
    const r = this._rt(t);
    if (t.team || t.noteRequested) return false;
    if (r.isRunning || r.approvals.size || r.backgroundTasks?.length || r.pendingSwitch || r.limit || r.resumeAt) return false;
    const used = r.context?.used ?? 0;
    const asked = !!t.renewWanted; // you asked for it (renewNow): whatever its size
    const idle = !asked && !!t.renewIdle; // sitting idle with a big context (watchIdleRenew)
    t.renewIdle = false;
    if (!asked && !idle && used <= this._renewLimit(r, t)) return false;
    // Its own compaction where it has one: no note turn and nothing handed over. Not when you asked for a renewal.
    if (!asked && this._compact?.(t, idle ? i18n.t('Idle for a few minutes with {k} k tokens of context, while the cache is warm', { k: Math.round(used / 1000) }) : i18n.t('The session is at {k} k tokens of context', { k: Math.round(used / 1000) }))) return true;
    t.renewWanted = false;
    t.noteRequested = true;
    this._append(t, { id: uuid(), kind: 'notice', text: idle ? i18n.t('It has been idle for a few minutes with {k} k tokens of context: it is renewed now, while rereading it is still cheap; first, the agent writes its handoff note', { k: Math.round(used / 1000) }) : asked ? (used ? i18n.t('You asked to renew the session (it is at {k} k tokens of context): first, the agent writes its handoff note', { k: Math.round(used / 1000) }) : i18n.t('You asked to renew the session: first, the agent writes its handoff note')) : i18n.t('The session is at {k} k tokens of context: before renewing it, the agent writes its handoff note', { k: Math.round(used / 1000) }) });
    this._startTurn(t, i18n.t('Relevo is going to renew your session: write your handoff note.'), false, {
      from: { name: 'Relevo', role: 'relevo', label: 'traspaso' },
      prompt: `(Relevo va a renovar tu sesión ${asked ? 'porque el usuario lo ha pedido' : idle ? 'porque llevas unos minutos sin trabajar y tu contexto es grande: hacerlo ahora cuesta poco y tu próximo turno empezará ligero' : 'porque se ha hecho muy larga y cada turno relee todo el contexto'}. Tu siguiente sesión NO recordará esta conversación: recibirá un resumen, la traza entera en un fichero, los últimos mensajes del usuario y ESTA nota.)\nEscribe ahora tu nota de traspaso: solo texto, sin usar herramientas, en menos de 40 líneas:\n1) Qué está ya comprobado y no hay que repetir (con fecha, commit o fichero).\n2) Qué estás esperando y de quién.\n3) Qué tienes a medias y cuál es tu siguiente paso.\n4) Avisos: trampas, rutas, comandos o acuerdos con el usuario que no se vean en el código.`,
    });
    return true;
  }

  /**
   * Renewing while idle («renewIdle» in the settings, off unless you turn it on). An agent that stops with a big
   * context will reread all of it on its next turn, and after a few minutes the provider's prompt cache is cold:
   * that reread is paid in full. Asked for its handoff note while the cache is still warm (a cheap turn), it
   * starts its next turn in a small session instead. Only in that window: later, the note itself would be the
   * expensive reread. Never while it works, waits for you, for an answer or for something in the background.
   */
  _idleRenewDue(t, at = now()) {
    if (!this.settings.renewIdle || !t.sessionId || t.noteRequested) return false;
    const r = this._rt(t);
    if (r.isRunning || r.approvals?.size || r.backgroundTasks?.length || r.pendingSwitch || r.pendingRelay || r.limit || r.resumeAt || r.waitingTimer || t.queued?.length) return false;
    const used = r.context?.used ?? 0;
    if (used < Math.max(IDLE_RENEW.minContext, this._renewLimit(r, t) * IDLE_RENEW.share)) return false;
    const idle = at - (t.items?.at(-1)?.date ?? 0);
    const later = (this._cacheTtl ? this._cacheTtl(t) : CACHE_TTL.other) - CACHE_TTL.other;
    return idle >= IDLE_RENEW.after + later && idle < IDLE_RENEW.until + later;
  }

  /**
   * How long the provider keeps this thread's prompt in its cache: an hour for Claude Code with a subscription,
   * five minutes for an API key and for the others (as far as they say).
   */
  _cacheTtl(t) {
    const a = this._account(t);
    return a?.kind === 'claude' && !a.usesAPIKey && isSubscription(a) ? CACHE_TTL.claudePlan : CACHE_TTL.other;
  }

  /**
   * The agent's own compaction (Claude Code's /compact, Codex's thread/compact/start, agy's /compact): it summarises
   * its older context in place and keeps its session, with no note turn and nothing handed over. Its turn isn't
   * work: it isn't reported to a team, and what waits goes after it. False if this agent can't (no session, a CLI
   * without it, one that took it as a message on this subscription) or compacted a moment ago: then the caller
   * renews with a handoff note. `forTask`: it makes room for a new task, which waits for it.
   */
  _compact(t, why, { forTask = false } = {}) {
    const s = this.agents.get(t.id);
    const r = this._rt(t);
    if (!s?.compact || !t.sessionId || r.isRunning || r.compacting || this.settings.compact === false) return false;
    if (t.noCompact === t.sessionId || (t.compactedAt && now() - t.compactedAt < COMPACT.again)) return false;
    if (this.compactAsText?.has(t.accountId)) return false;
    const used = r.context?.used ?? 0;
    r.compacting = { at: now(), used, forTask };
    r.isRunning = true;
    r.turnStartedAt = now();
    r.turnItems = [];
    r.statusLine = i18n.t('Compacting the context…');
    t.compactedAt = now();
    this._append(t, { id: uuid(), kind: 'notice', text: `${why}: ${i18n.t('the agent compacts its context with its own command, without a handoff note')}` });
    this._changed(t);
    clearTimeout(r.compactTimer);
    r.compactTimer = setTimeout(() => { if (r.compacting) { try { s.interrupt?.(); } catch {} this._compactDone(t, false); } }, COMPACT.timeout * 1000);
    r.compactTimer.unref?.();
    Promise.resolve().then(() => s.compact()).then((ok) => { if (!ok && r.compacting) this._compactDone(t, false); }, () => { if (r.compacting) this._compactDone(t, false); });
    return true;
  }

  /**
   * A compaction ended (`ok`: the agent says it compacted): the thread goes on with what waits for it. If it
   * couldn't, this session doesn't try again, and one with its context full is renewed with its handoff note; so is
   * one making room for a new task, whatever its size, before the task goes. A CLI that took the command as a
   * message (the model answered "I can't run /compact") won't do better next time: no session on that subscription
   * tries again until the host restarts. An Antigravity researcher spent four of them in a day that way, and its
   * context grew from 66 k to 126 k tokens while each one said "Contexto compactado".
   */
  _compactDone(t, ok, { goOn = true } = {}) {
    const r = this._rt(t);
    const c = r.compacting;
    if (!c) return;
    r.compacting = null;
    clearTimeout(r.compactTimer);
    r.isRunning = false;
    r.statusLine = null;
    r.finishedAt = Date.now();
    if (ok) { r.context = null; r.sessionTokens = 0; }
    else t.noCompact = t.sessionId ?? true;
    if (!ok && c.asText && t.accountId) (this.compactAsText ??= new Set()).add(t.accountId);
    const failed = c.asText ? i18n.t('The agent took its compaction command as a message and compacted nothing: on this subscription it is renewed with its handoff note instead')
      : i18n.t("The agent couldn't compact its context: it is renewed with its handoff note when its context is full");
    this._append(t, { id: uuid(), kind: 'notice', text: ok ? `${i18n.t('Context compacted')}${c.used ? ` (${i18n.t('it was at {k} k tokens', { k: Math.round(c.used / 1000) })})` : ''}` : failed });
    this._changed(t);
    this._saveThread(t);
    if (!goOn) return;
    if (!ok && (t.team ? this.teams.renewIfFull(t, { forTask: c.forTask }) : this._maybeRenewSolo(t))) return;
    this._checkRestart();
    this._next(t);
  }

  watchIdleRenew(at = now()) {
    if (!this.settings.renewIdle) return 0;
    let started = 0;
    for (const t of this.threads.values()) {
      if (!this._idleRenewDue(t, at)) continue;
      t.renewIdle = true;
      const ok = t.team ? this.teams.renewIdle(t) : this._maybeRenewSolo(t);
      if (ok) started++; else t.renewIdle = false;
    }
    return started;
  }

  /**
   * You ask for a fresh session now (the button), whatever the size of this one: at once if the agent is idle,
   * else when its turn ends. `on: false` takes back a renewal that was still waiting.
   */
  renewNow(t, on = true, clean = false) {
    if (!on) { t.renewWanted = false; t.cleanWanted = false; this._changed(t); return { started: false }; }
    if (clean) return this.cleanStart(t);
    if (t.noteRequested || this.teams.memberOf(t)?.noteRequested) throw new Error(i18n.t('This agent is already renewing its session'));
    if (!t.sessionId) throw new Error(i18n.t("This agent doesn't have a session to renew yet"));
    t.renewWanted = true;
    const started = t.team ? this.teams.renewNow(t) : this._maybeRenewSolo(t);
    this._changed(t);
    return { started };
  }

  /** What the agents may be told of this thread: everything since it was last started clean (cleanStart). */
  _known(t) {
    return t.contextFrom ? t.items.filter((i) => (i.date ?? 0) >= t.contextFrom) : t.items;
  }

  /**
   * A clean session: the agent starts over with nothing handed over, no note turn, no summary and no trace (what
   * came before stays in the thread for you to read, and no agent is told of it again). A team member gets the
   * team's instructions and memory and its task. If it is working, when its turn ends.
   */
  cleanStart(t, { quiet = false } = {}) {
    const r = this._rt(t);
    if (r.isRunning) {
      t.cleanWanted = true;
      t.renewWanted = false;
      r.statusLine = i18n.t('It starts a clean session when this turn ends');
      this._changed(t);
      return { started: false };
    }
    const member = this.teams.memberOf(t);
    const used = r.context?.used ?? 0;
    this.agents.get(t.id)?.close();
    this.agents.delete(t.id);
    t.cleanWanted = false;
    t.renewWanted = false;
    t.noteRequested = false;
    if (member) { member.noteRequested = false; member.renewedForTask = member.renewedByUser = member.renewedIdle = false; }
    t.sessionId = null;
    t.sessions = {};
    t.handoffPending = false;
    t.freshSession = false;
    t.handoffNote = null;
    t.catchUpFrom = null;
    t.lastTrace = null;
    t.contextFrom = t.sessionFrom = now();
    if (t.team) { t.teamPrimed = false; t.cleanSession = true; }
    r.carry = null;
    r.context = null;
    r.sessionTokens = 0;
    if (!quiet) this._append(t, { id: uuid(), kind: 'notice', text: `${i18n.t('New session, started clean')}${used ? ` (${i18n.t('the last one was at {k} k tokens of context', { k: Math.round(used / 1000) })})` : ''}: ${t.team ? i18n.t("the next message carries only the team's instructions and memory and its task") : i18n.t('the agent starts without what was said before, which stays here for you')}` });
    this._changed(t);
    this._saveThread(t);
    return { started: true };
  }

  /** The note turn ended: keep the note and start over (the next message carries it). */
  _renewSolo(t, turn) {
    const r = this._rt(t);
    t.noteRequested = false;
    if (r.stopRequested || r.limitHit) return; // stopped or out of quota: no note, no renewal
    const note = turn.filter((i) => i.kind === 'assistant' && i.text?.trim()).map((i) => i.text.trim()).at(-1);
    if (note) t.handoffNote = { text: note.slice(0, 6000), at: now() };
    const used = r.context?.used ?? 0;
    this.agents.get(t.id)?.close();
    this.agents.delete(t.id);
    t.sessionId = null;
    t.sessions = {}; // the older ones are longer still: none is resumed after this
    t.handoffPending = true;
    t.freshSession = true;
    r.sessionTokens = 0;
    r.context = null;
    this._append(t, { id: uuid(), kind: 'notice', text: `${i18n.t('Session renewed')}${used ? ` (${i18n.t('it was at {k} k tokens of context', { k: Math.round(used / 1000) })})` : ''}: ${note ? i18n.t('the next message carries its handoff note, a summary and the trace') : i18n.t('the next message carries a summary and the trace')}` });
    this._changed(t);
  }

  /** The thread's agent can't take a turn now: it hit its limit, or its model has no quota left. */
  _outOfQuota(t) {
    const r = this._rt(t);
    const a = this._account(t);
    if (r.limit && (!r.limit.accountId || r.limit.accountId === t.accountId)) return true;
    return !!a && (this._exhausted(a, t.model || 'default') || !!this._limitedUntil(a.id, t.model));
  }

  /**
   * Until when a limit hit earlier still holds (0: it doesn't). A usage reading taken after the hit that shows
   * room in the model's windows wins over it: the limit was a short one, or the quota came back early.
   */
  _limitedUntil(accountId, model) {
    const m = this.modelLimits;
    if (!m) return 0;
    const a = this.accountsById.get(accountId);
    let until = 0;
    for (const key of [`${accountId}|${model || 'default'}`, `${accountId}|*`]) {
      const raw = m.get(key);
      if (!raw) continue;
      const e = typeof raw === 'number' ? { until: raw, at: 0 } : raw;
      if (e.until <= now()) { m.delete(key); continue; }
      const read = a?.status?.updatedAt ?? 0;
      if (read > e.at + 5 && windowsFor(a, key.endsWith('|*') ? undefined : model).length && !this._exhausted(a, key.endsWith('|*') ? undefined : model)) { m.delete(key); continue; }
      until = Math.max(until, e.until);
    }
    return until;
  }

  /** How much quota is used for a model (without one, the account's family with most left). */
  _used(a, model) {
    if (a?.kind === 'gemini' && model === undefined) return Math.min(...['default', 'claude'].map((m) => this._used(a, m)));
    return Math.max(0, ...windowsFor(a, model).map((w) => w.percent));
  }

  /** The account that holds a provider's subscription: the first of its kind that signs in with a plan. */
  _subscriptionOf(provider) {
    return this.accounts.find((a) => a.provider === provider && isSubscription(a)) ?? null;
  }

  /** The subscription `account` would duplicate if it signed in with its provider's plan (null: none). */
  _secondSubscription(account) {
    if (!SUBSCRIPTION_TYPES.has(account?.provider)) return null;
    const first = this._subscriptionOf(account.provider);
    return first && first.id !== account.id ? first : null;
  }

  /**
   * One subscription per provider. An account signed in with a provider's plan next to an earlier one (possible
   * only in data from before this rule) is never used: no turn starts on it and no work moves to it. Returns the
   * subscription it duplicates, or null.
   */
  _extraSubscription(account) {
    if (!account || !isSubscription(account) || account.status?.loggedIn !== true) return null;
    const first = this.accounts.find((a) => a.provider === account.provider && isSubscription(a) && a.status?.loggedIn === true);
    return first && first.id !== account.id ? first : null;
  }

  /** A subscription and model a thread can move to now (signed in, offering it, with quota, under `maxUsed` %). */
  _usableTarget(accountId, model, maxUsed = 100) {
    const a = this.accountsById.get(accountId);
    if (!a || a.def?.hidden || a.status?.loggedIn === false || this._extraSubscription(a) || !this._offers(a, model) || this._exhausted(a, model) || this._limitedUntil(a.id, model)) return false;
    return this._used(a, model) < maxUsed;
  }

  /**
   * Whether an account takes a model now: in the list it gave last (Codex's comes from the account itself) and
   * not refused by it since. «default», or an account that hasn't said yet: yes. A relay plan made before the
   * list changed named a model the account no longer has: a team's executors relayed to Codex · gpt-6.1-sol on a
   * ChatGPT account that doesn't take it, failed every message, and went back and forth.
   */
  _offers(a, model) {
    if (!model || model === 'default' || !a) return true;
    const refused = this.refusedModels?.get(`${a.id}|${model}`);
    if (refused && refused > now()) return false;
    return !a.models?.length || a.models.some((m) => m.id === model);
  }

  /**
   * The account refused the thread's model: it isn't offered for a day, the account's list is read again, and a
   * thread an automatic relay put there goes on with the account's strongest model it takes. A model you chose
   * stays: you're told what the account offers.
   */
  _modelRefused(t, account) {
    const model = t.model || 'default';
    if (model === 'default') return;
    this.refusedModels ??= new Map();
    this.refusedModels.set(`${account.id}|${model}`, now() + 86400);
    if (!this.config.fakeAgent) this._refreshAccount(account)?.catch?.(() => {});
    const next = this._offeredModel(account, model);
    if (t.home && next && next !== model) {
      this._append(t, { id: uuid(), kind: 'notice', text: i18n.t("{account} doesn't take {model}: it goes on with {next}", { account: account.name, model: this._modelName(account, model), next: this._modelName(account, next) }) });
      this.select(t, account.id, next, false, true);
      return;
    }
    const offered = (account.models ?? []).filter((m) => m.id !== 'default' && this._offers(account, m.id)).map((m) => this._modelName(account, m.id));
    this._append(t, { id: uuid(), kind: 'notice', text: offered.length ? i18n.t("{account} doesn't take {model} with this sign-in: choose another model for this thread ({models})", { account: account.name, model: this._modelName(account, model), models: offered.join(', ') }) : i18n.t("{account} doesn't take {model} with this sign-in: choose another model for this thread", { account: account.name, model: this._modelName(account, model) }) });
  }

  /** The model a plan's target runs on `a`: its own, or, if `a` no longer takes it, `a`'s strongest that it takes. */
  _offeredModel(a, model, tier = 'heavy') {
    if (!a || this._offers(a, model)) return model;
    const hidden = a.def?.hiddenModels ?? [];
    const best = a.models.filter((m) => m.id !== 'default' && !hidden.includes(m.id) && this._offers(a, m.id)).sort((x, y) => modelScore(y, tier) - modelScore(x, tier))[0];
    return best?.id ?? null;
  }

  /** The best model with quota for a role: the strongest («heavy») or a cheap, able one («light»). */
  _smartTarget(t, tier, includeCurrent = false) {
    const current = includeCurrent ? null : this._account(t);
    const out = [];
    for (const a of this.accounts) {
      for (const m of a.models.filter((x) => !(a.def?.hiddenModels ?? []).includes(x.id))) {
        // The same account only for another model with its own quota (Antigravity's families).
        if (a.id === current?.id && (a.kind !== 'gemini' || (m.id || 'default') === (t.model || 'default'))) continue;
        if (!this._usableTarget(a.id, m.id)) continue;
        const used = this._used(a, m.id);
        // An orchestrator stays in its model's family when it can: another family thinks and plans differently,
        // and the team loses its thread with every change.
        const same = t.team?.role === 'orchestrator' && family(m.id, m.name) === family(t.home?.model ?? t.model, this._modelName(this._account(t), t.home?.model ?? t.model)) ? 15 : 0;
        out.push({ accountId: a.id, model: m.id, score: modelScore(m, tier) + same - (used >= 90 ? 50 : used / 5) });
      }
    }
    out.sort((x, y) => y.score - x.score);
    return out[0] ? { accountId: out[0].accountId, model: out[0].model } : null;
  }

  /** Where a thread's plan sends it when its model runs out (null: nowhere with quota). */
  _planTarget(t, plan) {
    const current = this._account(t);
    const other = (x) => !(x.accountId === current?.id && (current.kind !== 'gemini' || (x.model || 'default') === (t.model || 'default')));
    if (plan.mode === 'mostQuota') {
      const best = this.accounts.filter((a) => a !== current && this._usableTarget(a.id, a.defaultModel)).sort((x, y) => this._used(x) - this._used(y))[0];
      return best ? { accountId: best.id, model: best.defaultModel } : null;
    }
    if (plan.mode === 'chain') {
      // A model its account no longer takes gives way to that account's strongest: you chose the account.
      const targets = plan.targets.map((x) => {
        const model = this._offeredModel(this.accountsById.get(x.accountId), x.model);
        if (!model) return null;
        return model === x.model ? x : { accountId: x.accountId, model, gone: x.model };
      }).filter(Boolean);
      const ok = targets.filter((x) => other(x) && this._usableTarget(x.accountId, x.model));
      // One nearly used up is only taken when there's nothing better.
      return ok.find((x) => this._usableTarget(x.accountId, x.model, 90)) ?? ok[0] ?? null;
    }
    if (plan.mode === 'smart') return this._smartTarget(t, plan.tier);
    return null;
  }

  /** The turn hit the quota: follow the thread's plan (or the host's): relay after a countdown, or wait. */
  _onLimit(t) {
    const r = this._rt(t);
    const plan = t.limitPlan ?? this.settings.limitPlan;
    const current = this._account(t);
    this._clearLimitTimers(t);
    // You chose to wait here the last time this thread ran out: it keeps waiting until you say otherwise.
    if (r.waitChosen) { this._waitForQuota(t); return; }
    if (plan.mode === 'ask') return;
    // A team agent you paused to save quota: it stays stopped (you can still relay it or carry on from its thread).
    if (t.team && isPaused(this.teams.memberOf(t))) {
      this._append(t, { id: uuid(), kind: 'notice', text: i18n.t('Paused: it neither moves to another model nor carries on by itself when its quota comes back') });
      this._changed(t);
      return;
    }
    const target = plan.mode === 'wait' ? null : this._planTarget(t, plan);
    if (!target) {
      // Waiting by choice, or nowhere else with quota: the same agent carries on when its quota comes back.
      if (plan.mode !== 'wait') this._append(t, { id: uuid(), kind: 'notice', text: i18n.t('No other model in the plan has quota: the same agent carries on when it has quota again') });
      this._waitForQuota(t);
      return;
    }
    const delay = this.settings.relayDelay;
    r.pendingRelay = { ...target, at: now() + delay };
    r.relayTimer = setTimeout(() => this._relayNow(t), delay * 1000);
    this._changed(t);
  }

  /**
   * The thread waits for its own model to have quota again and then carries on there, same provider, same
   * session. With a known reset time it resumes then; without one (a pay-per-use balance, a limit that
   * doesn't say) the account is checked every few minutes.
   */
  _waitForQuota(t) {
    const r = this._rt(t);
    const account = this._account(t);
    clearTimeout(r.relayTimer);
    r.pendingRelay = null;
    const resets = [r.limit?.resetsAt, ...(account?.status?.windows ?? []).filter((w) => w.percent >= 99).map((w) => w.resetsAt)].filter((x) => x && x > now());
    const known = resets.length ? Math.max(...resets) + 30 : null;
    r.resumeUnknown = !known;
    r.resumeAt = known ?? now() + QUOTA_POLL;
    r.relayTimer = setTimeout(() => this._checkQuotaBack(t), Math.min(2 ** 31 - 1, Math.max(5, r.resumeAt - now()) * 1000));
    this._changed(t);
  }

  /** Time to look: carry on if the quota (or the balance) is back, else look again in a few minutes. */
  async _checkQuotaBack(t) {
    const r = this._rt(t);
    const account = this._account(t);
    if (!account || r.isRunning) return;
    try { await this._refreshAccount(account); } catch {}
    const s = account.status ?? {};
    // A balance says it plainly; otherwise the windows (and, with a reset time, the time itself).
    const back = typeof s.balance === 'number' ? s.balance > 0.01 : !this._exhausted(account, t.model || 'default') && s.loggedIn !== false;
    if (back || !r.resumeUnknown) {
      this.modelLimits?.delete(`${account.id}|${t.model || 'default'}`);
      this.modelLimits?.delete(`${account.id}|*`);
      this._resumeAfterLimit(t);
      return;
    }
    r.resumeAt = now() + QUOTA_POLL;
    r.relayTimer = setTimeout(() => this._checkQuotaBack(t), QUOTA_POLL * 1000);
    this._changed(t);
  }

  _relayNow(t) {
    const r = this._rt(t);
    const target = r.pendingRelay;
    this._clearLimitTimers(t);
    if (!target) return;
    t.queuePaused = false;
    const to = this.accountsById.get(target.accountId);
    // Where it was: it goes back there when that quota comes back.
    t.home ??= { accountId: t.accountId, model: t.model, ...(t.effort ? { effort: t.effort } : {}) };
    const home = this.accountsById.get(t.home.accountId);
    this._append(t, { id: uuid(), kind: 'notice', accountId: target.accountId, text: `${i18n.t('Relevo handed over automatically to {account} · {model}', { account: to?.name ?? '?', model: this._modelName(to, target.model) })}${home ? `: ${i18n.t('it will go back to {account} · {model} as soon as its quota is back', { account: home.name, model: this._modelName(home, t.home.model) })}` : ''}${target.gone ? ` (${i18n.t('{account} no longer offers {model}, the one in its plan', { account: to?.name ?? '?', model: target.gone })})` : ''}` });
    this.select(t, target.accountId, target.model, true, true, target.effort);
  }

  /**
   * Before a turn: back to the model it had before an automatic relay once its quota is back, or, with a plan
   * that relays, off a model about to run out (so the turn isn't cut halfway).
   */
  _preTurnSwitch(t) {
    const r = this._rt(t);
    if (r.backgroundTasks?.length || r.pendingSwitch) return;
    const plan = t.limitPlan ?? this.settings.limitPlan;
    if (t.home) {
      const h = t.home;
      if (h.accountId === t.accountId && (h.model || 'default') === (t.model || 'default')) t.home = null;
      else if (plan.mode !== 'ask' && this._usableTarget(h.accountId, h.model, 95)) {
        const a = this.accountsById.get(h.accountId);
        t.home = null;
        this._append(t, { id: uuid(), kind: 'notice', accountId: h.accountId, text: i18n.t('Back to {account} · {model}: it has quota again', { account: a.name, model: this._modelName(a, h.model) }) });
        this.select(t, h.accountId, h.model, false, true, h.effort ?? null);
        return;
      }
    }
    // Off for this agent: it uses its model to the end, and the plan applies when the quota actually runs out.
    if (plan.mode === 'ask' || plan.mode === 'wait' || t.earlySwitch === false) return;
    const a = this._account(t);
    const used = this._used(a, t.model || 'default');
    const limited = this._limitedUntil(a?.id, t.model);
    if (used < 97 && !limited) return;
    const target = this._planTarget(t, plan);
    if (!target) return;
    t.home ??= { accountId: a.id, model: t.model, ...(t.effort ? { effort: t.effort } : {}) };
    const to = this.accountsById.get(target.accountId);
    this._append(t, { id: uuid(), kind: 'notice', accountId: target.accountId, text: used >= 97 ? i18n.t('Relevo handed over early to {account} · {model}: {from} is at {percent} % and the turn would be cut halfway', { account: to.name, model: this._modelName(to, target.model), from: a.name, percent: Math.round(used) }) : i18n.t('Relevo handed over early to {account} · {model}: {from} is out of quota (it hit its limit; until {time}) and the turn would be cut halfway', { account: to.name, model: this._modelName(to, target.model), from: a.name, time: clock(limited) }) });
    this.select(t, target.accountId, target.model, false, true, target.effort);
  }

  _resumeAfterLimit(t) {
    const r = this._rt(t);
    this._clearLimitTimers(t);
    r.limit = null;
    t.queuePaused = false;
    if (!r.isRunning) this._startTurn(t, 'Sigue con la tarea donde lo dejaste.');
  }

  _limitAction(t, action) {
    const r = this._rt(t);
    if (action === 'relayNow') this._relayNow(t);
    else if (action === 'resumeNow') this._resumeAfterLimit(t);
    else if (action === 'wait') { r.waitChosen = true; this._waitForQuota(t); }
    else if (action === 'cancelRelay' || action === 'cancelResume') { r.waitChosen = false; this._clearLimitTimers(t); this._changed(t); }
    else if (r) this._changed(t);
  }

  // MARK: - Limits and housekeeping

  refreshUsage() {
    this._rescanCLIs();
    return Promise.all(this.accounts.filter((a) => !a.def?.hidden).map((a) => this._refreshAccount(a)));
  }

  /**
   * The agents' programs: a path set from the apps (Settings › Subscriptions) wins; the others are looked for
   * again while any is missing, so a CLI installed after the host started works without restarting it.
   */
  _rescanCLIs(force = false) {
    const custom = this.state.settings.cliPaths ?? {};
    const current = this.config.bins ?? {};
    const missing = Object.values(current).some((b) => !b);
    const found = (force || missing) && this.config.findBins ? this.config.findBins() : current;
    const next = {};
    for (const k of new Set([...Object.keys(current), ...Object.keys(found), ...Object.keys(custom)])) {
      next[k] = custom[k] && fs.existsSync(custom[k]) ? custom[k] : (found[k] ?? current[k] ?? null);
    }
    if (JSON.stringify(next) === JSON.stringify(current)) return false;
    for (const [k, v] of Object.entries(next)) if (v && v !== current[k]) this.log(`${k}: ${v}`);
    this.config.bins = next;
    this._buildAccounts();
    this._broadcastSnapshot();
    return true;
  }

  /** When the iPhone connects: accounts signed out (maybe since logged in over ssh) or not probed lately. */
  _refreshStale() {
    for (const a of this.accounts) {
      if (a.def?.hidden) continue; // hidden: not asked until you show it again
      if (a.status?.loggedIn === false || !a.status?.updatedAt || now() - a.status.updatedAt > STALE_AFTER_S) this._refreshAccount(a);
    }
  }

  _missingCLI(a) {
    const name = { claude: 'claude', api: 'claude', codex: 'codex', antigravity: 'agy' }[a.def?.type] ?? a.def?.command ?? a.agentName;
    return i18n.t("can't find “{program}” on {host}. Install it or say where it is in Settings › Subscriptions › {account} › Program.", { program: name, host: this.config.name, account: a.name });
  }

  async _refreshAccount(a) {
    a = this.accountsById.get(a.id) ?? a;
    // One at a time; asked again meanwhile (its settings or sign-in just changed): once more when it ends.
    if (a.refreshing) { a.refreshAgain = true; return; }
    a.refreshing = true;
    this._broadcastSnapshot();
    let result;
    try {
      if (!this.config.fakeAgent && !a.bin) throw new Error(this._missingCLI(a));
      result = this.config.fakeAgent ? fakeProbe() : await a.probe({ bin: a.bin, env: a.env, cwd: this.config.dataDir, home: a.home });
    } catch (e) {
      result = { loggedIn: a.status?.loggedIn ?? null, windows: a.status?.windows ?? [], error: i18n.t("Couldn't check the account: {error}", { error: e.message }) };
    }
    // The subscription may have been rebuilt while it was asked (a change to it, a new sign-in): the answer goes
    // to the one in use now, which otherwise would stay «checking» for good.
    const cur = this.accountsById.get(a.id) ?? a;
    const again = a.refreshAgain || cur.refreshAgain;
    for (const x of new Set([a, cur])) { x.refreshing = false; x.refreshAgain = false; }
    if (result.models) cur.models = result.models;
    cur.status = {
      loggedIn: result.loggedIn, plan: result.plan, email: result.email, windows: result.windows ?? [],
      error: result.error, note: result.note ?? null, payPerUse: result.payPerUse || undefined, updatedAt: now(),
      // What a server of your own gives a request (serverContextWindow): null, it didn't say; absent, not reached.
      contextWindow: result.contextWindow,
    };
    this._saveState();
    this._broadcastSnapshot();
    if (again && this.accountsById.has(cur.id)) return this._refreshAccount(cur);
  }

  _housekeeping() {
    // Idle agent processes hold memory: close them; the next message resumes the same session.
    for (const [id, s] of this.agents) {
      const t = this.threads.get(id);
      if (!t) continue;
      // Never one with something running in the background (closing it would kill its build or emulator).
      if (s.alive && !s.turnActive && !this._rt(t).approvals.size && !this._rt(t).backgroundTasks?.length && Date.now() - s.lastActive > IDLE_CLOSE_MS) s.close(true);
    }
    // Agents' temporary files live on the data disk; remove what's older than a day (in the background: a big
    // build's temporaries take a while to delete).
    const dayAgo = Date.now() - 24 * 3600_000;
    (async () => {
      for (const name of await fs.promises.readdir(this.config.tmpDir)) {
        const p = path.join(this.config.tmpDir, name);
        try { if ((await fs.promises.stat(p)).mtimeMs < dayAgo) await fs.promises.rm(p, { recursive: true, force: true }); } catch {}
      }
    })().catch(() => {});
    // Codex keeps every session's rollout; old ones only matter for resuming threads untouched for a month.
    if (Date.now() - (this.lastPrune ?? 0) > 6 * 3600_000) {
      this.lastPrune = Date.now();
      prune(path.join(this.config.codexHome, 'sessions'), Date.now() - CODEX_SESSIONS_DAYS * 86_400_000);
      prune(path.join(this.config.codexHome, 'log'), Date.now() - 7 * 86_400_000);
    }
  }

  // MARK: - Remote objects

  _remoteAccount(a) {
    const s = a.status;
    return clean({
      id: a.id, kind: a.kind, name: a.name, agentName: a.agentName, symbol: a.symbol, tint: a.tint, usesAPIKey: !!a.usesAPIKey,
      hidden: a.def?.hidden || undefined,
      status: s ? clean({
        loggedIn: s.loggedIn, plan: s.plan, email: s.email, error: s.error, note: s.note,
        windows: (s.windows ?? []).map(remoteWindow), noPlan: false, exhausted: this._exhausted(a), updatedAt: s.updatedAt,
      }) : null,
      models: modelList(a.models).map((m) => clean({ id: m.id, name: m.name, detail: m.detail, efforts: m.efforts, defaultEffort: m.defaultEffort, daybreak: m.daybreak, hidden: (a.def?.hiddenModels ?? []).includes(m.id) || undefined })),
      defaultModel: a.defaultModel, refreshing: a.refreshing,
    });
  }

  _snapshot() {
    const projects = this.projects();
    const known = new Set(projects.map((p) => p.id));
    const threads = [...this.threads.values()]
      .filter((t) => known.has(t.projectId))
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((t) => {
        const r = this._rt(t);
        let last = null;
        for (let i = t.items.length - 1; i >= 0 && !last; i--) if (t.items[i].kind === 'assistant' || t.items[i].kind === 'user') last = t.items[i];
        return clean({
          id: t.id, projectId: t.projectId, title: t.title, updatedAt: t.updatedAt, isRunning: r.isRunning,
          needsApproval: r.approvals.size > 0, accountId: t.accountId, preview: last?.text?.slice(0, 160) ?? null, isWaiting: !!r.backgroundTasks?.length,
          context: r.context ?? undefined, sessionTokens: r.sessionTokens || undefined,
          worktree: t.worktree ? t.worktree.branch : null, team: t.team ?? null, attention: t.attention ?? null,
          hidden: t.hidden || undefined, order: t.order ?? undefined,
        });
      });
    const settings = this.settings;
    return {
      macName: this.config.name, accounts: this.accounts.map((a) => this._remoteAccount(a)), projects, threads,
      autoRelay: settings.limitPlan.mode !== 'ask', pushReady: this.activityPush.ready,
      // Beyond the shared protocol (the Mac and the iPhone ignore unknown fields).
      hostFeatures: HOST_FEATURES, hostVersion: this.config.version ?? 'dev', hostUpdate: this.update ?? undefined, hostPlatform: process.platform, hostCLIs: this.config.bins ?? {},
      hostTeams: this.teams.list.map((x) => ({ id: x.id, projectId: x.projectId, goal: x.goal, status: x.status, auto: x.auto, held: x.held.length, decisions: (x.decisions ?? []).map((d) => clean({ id: d.id, text: d.text, by: d.by, at: d.at, pinned: d.pinned || undefined })),
        milestones: (x.milestones ?? []).map((m) => clean({ id: m.id, text: m.text, done: m.done, at: m.at, doneAt: m.doneAt, parent: m.parent })),
        board: this.teams.boardFor(x),
        audit: x.audit?.accountId ? clean({ accountId: x.audit.accountId, model: x.audit.model, effort: x.audit.effort, every: x.audit.every, onMilestone: x.audit.onMilestone || undefined, orchestratorAsks: x.audit.orchestratorAsks || undefined, lastAt: x.audit.lastAt, threadId: x.audit.threadId, running: (() => { const at = x.audit.threadId && this.threads.get(x.audit.threadId); return at ? this._rt(at).isRunning || undefined : undefined; })() }) : undefined,
        findings: (x.findings ?? []).map((f) => ({ id: f.id, topic: f.topic, summary: f.summary, links: f.links ?? [], by: f.by, at: f.at })),
        budget: x.budget ?? undefined,
        taskEffort: x.taskEffort ?? undefined,
        chores: x.chores?.length ? x.chores.map((c) => ({ id: c.id, text: c.text, every: c.every, lastAt: c.lastAt })) : undefined,
        guard: x.members.every((m) => { const t = this.threads.get(m.threadId); return !t || this._guarded(t); }),
        leadApproves: x.leadApproves !== false,
        leadForcePush: x.leadForcePush === true || undefined,
        asks: this.teams.openAsks(x).length ? this.teams.openAsks(x).map((q) => ({ id: q.id, text: q.text, by: q.by, at: q.at })) : undefined,
        heldList: this.teams.heldList(x), pausedBy: x.pausedBy ?? undefined, workDirs: x.workDirs ?? [],
        members: x.members.map((m) => { const t = this.threads.get(m.threadId); return clean({ threadId: m.threadId, role: m.role, name: m.name, notes: m.notes, paused: isPaused(m) || undefined, accountId: t?.accountId, model: t?.model ?? 'default', effort: (m.taskEffort ? m.taskEffort.base : t?.effort) ?? undefined, taskEffort: m.taskEffort?.effort ?? undefined, daybreak: t?.daybreak || undefined, task: m.task ?? undefined, stash: m.stash?.length || undefined, fallback: t ? fallbackOf(t.limitPlan) : undefined, home: t?.home && this.accountsById.has(t.home.accountId) ? { accountId: t.home.accountId, model: t.home.model || 'default' } : undefined, today: this.teams.todayOf(m) }); }) })),
      hostSettings: { ...settings, limitPlanSummary: this._planSummary(settings.limitPlan), accounts: this._accountDefs() },
      hostPush: { configured: !!this._apnsConfig(), teamId: this.state.push?.apns?.teamId ?? null, keyId: this.state.push?.apns?.keyId ?? null,
        devices: Object.entries(this.state.push?.devices ?? {}).map(([id, d]) => { const la = this.state.push?.activities?.[id]; return { id, name: d.name, environment: d.environment, at: d.at, liveActivity: !!(la?.activityToken || la?.pushToStartToken) }; }) },
      hostProviders: {
        api: Object.entries(API_PRESETS).map(([id, p]) => ({ id, name: i18n.t(p.name), keyURL: p.keyURL ?? null })),
        // `key`: it can also be added with an API key (Gemini CLI with a Gemini API key).
        acp: Object.entries(ACP_PRESETS).map(([id, p]) => clean({ id, name: i18n.t(p.name), login: !!p.login, key: p.key ? { name: i18n.t(p.key.name), keyURL: p.key.keyURL, placeholder: p.key.placeholder } : undefined })),
      },
    };
  }

  /** Tokens (and how many of them came from the prompt cache) and cost of a thread's turns since midnight (host time), remembered until it changes. */
  _spendToday(t) {
    const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
    const since = midnight.getTime() / 1000;
    const key = `${since}|${t.items.length}|${t.items[t.items.length - 1]?.usage?.tokens ?? 0}`;
    if (t._spend?.key === key) return t._spend.value;
    let tokens = 0, cached = 0, cost = 0, estimated = false;
    for (let i = t.items.length - 1; i >= 0; i--) {
      const it = t.items[i];
      if ((it.date ?? 0) < since) break;
      if (!it.usage) continue;
      tokens += it.usage.tokens ?? 0;
      // A turn that doesn't say its cached part leaves the day's unknown, rather than short.
      cached = it.usage.tokens && it.usage.cacheShare == null ? null : cached == null ? null : cached + (it.usage.tokens ?? 0) * (it.usage.cacheShare ?? 0);
      cost += it.usage.cost ?? 0;
      if (it.usage.costEstimated) estimated = true;
    }
    const value = tokens ? clean({ tokens, cached: cached == null ? undefined : Math.round(cached), cost: Math.round(cost * 1000) / 1000, estimated }) : undefined;
    Object.defineProperty(t, '_spend', { value: { key, value }, writable: true, configurable: true, enumerable: false });
    return value;
  }

  _runtime(t) {
    const r = this._rt(t);
    const account = this._account(t);
    const candidates = this.accounts
      .filter((a) => a !== account && a.status?.loggedIn !== false && !this._exhausted(a))
      .map((a) => ({ accountId: a.id, model: a.defaultModel }));
    return clean({
      isRunning: r.isRunning, statusLine: r.statusLine, limit: r.limit ? clean(r.limit) : null, mode: t.mode, guard: this._guarded(t),
      selectedAccountId: account?.id, selectedModel: t.model, selectedEffort: t.effort, relayCandidates: candidates,
      queued: t.queued.map((q) => clean({ id: q.id, text: q.text, agent: q.from ? true : undefined })), queuePaused: t.queuePaused,
      parked: (() => { const p = t.team && this.teams.memberOf(t)?.parked; return p ? { text: p.text, from: p.from?.name ?? i18n.t('Orchestrator'), at: p.at } : null; })(),
      usage: windowsFor(account, t.model).map(remoteWindow), backgroundTasks: (r.backgroundTasks ?? []).map((b) => ({ id: b.id, description: b.description, startedAt: b.startedAt })),
      limitPlan: t.limitPlan ? { ...t.limitPlan, summary: this._planSummary(t.limitPlan) } : null,
      defaultLimitPlan: { ...this.settings.limitPlan, summary: this._planSummary(this.settings.limitPlan) },
      earlySwitch: t.earlySwitch !== false, renewAt: t.renewAt ?? null, renewWanted: t.renewWanted || undefined, cleanWanted: t.cleanWanted || undefined, hostRenewAt: Number(this.settings.renewAt ?? RENEW_DEFAULT),
      pendingRelay: r.pendingRelay ?? null, resumeAt: r.resumeAt ?? null, resumeUnknown: r.resumeUnknown || undefined, canWait: true,
      // Where it goes back to once that quota returns (it is on a fallback now).
      home: t.home && this.accountsById.has(t.home.accountId) ? { accountId: t.home.accountId, model: t.home.model || 'default' } : undefined,
      suggestion: r.suggestionDismissed ? null : r.suggestion ?? null,
    });
  }

  /** A thread's newest items for a client: `limit` of them (the iPhone opens with fewer and asks for more), or the usual. */
  _remoteThread(t, limit) {
    const n = Number(limit) > 0 ? Math.min(Math.round(Number(limit)), MAX_STORED_ITEMS) : SENT_ITEMS;
    return clean({ id: t.id, title: t.title, items: t.items.slice(-n), totalItems: t.totalItems, runtime: this._runtime(t), worktree: t.worktree ?? null });
  }

  /**
   * What the iPhone Live Activity shows: one view of the host, on what matters most right now. A team is one
   * unit seen from its orchestrator (with a line per agent), not whichever of its agents happens to be
   * working; a thread on its own is another. Most urgent first: something waits for you (a permission, a
   * question, a held command), the orchestrator is done and talking to you, work going on, out of quota,
   * finished a moment ago.
   */
  _activity() {
    const RANK = { needsYou: 5, ready: 4, working: 3, limit: 2, finished: 1, idle: 0 };
    const recent = (t) => this._rt(t).finishedAt && Date.now() - this._rt(t).finishedAt < 10 * 60_000;
    // A permission the orchestrator is deciding isn't waiting for you (yet).
    const asks = (t) => [...this._rt(t).approvals.keys()].map((id) => this._item(t, id))
      .filter((i) => i && !(i.reviewBy && !i.escalated && !i.resolution));
    const stateOf = (t) => {
      const r = this._rt(t);
      if (asks(t).length || t.attention?.kind === 'guard') return 'needsYou';
      if (r.isRunning) return 'working';
      if (r.backgroundTasks?.length) return 'background';
      if (r.approvals.size) return 'reviewing';
      if (r.limit || r.resumeAt || r.pendingRelay) return 'limit';
      return 'free';
    };
    const plain = (s, n) => (s ? String(s).replace(/\s+/g, ' ').trim().slice(0, n) : null);
    const lastSaid = (t) => { for (let i = t.items.length - 1; i >= 0; i--) if (t.items[i].kind === 'assistant' && t.items[i].text?.trim()) return t.items[i]; return null; };
    const units = [];
    const inTeam = new Set();
    for (const team of this.teams.list) {
      const members = team.members.map((m) => ({ m, t: this.threads.get(m.threadId) })).filter((x) => x.t);
      if (!members.length) continue;
      for (const { t } of members) inTeam.add(t.id);
      const lead = members.find((x) => x.m.role === 'orchestrator') ?? members[0];
      const states = members.map((x) => ({ ...x, state: stateOf(x.t) }));
      const asking = states.find((x) => x.state === 'needsYou');
      const busy = states.filter((x) => ['working', 'background', 'reviewing'].includes(x.state));
      const talking = lead.t.attention && lead.t.attention.kind !== 'guard' ? lead.t.attention : null;
      const phase = asking ? 'needsYou' : busy.length ? 'working' : talking ? 'ready'
        : states.some((x) => x.state === 'limit') ? 'limit' : recent(lead.t) ? 'finished' : 'idle';
      const focus = asking?.t ?? (busy.find((x) => x.m.role === 'orchestrator') ?? busy[0])?.t ?? lead.t;
      let headline;
      if (asking) {
        const ask = asks(asking.t)[0];
        headline = ask?.questions?.length ? i18n.t('{name} has a question for you', { name: asking.m.name }) : ask ? i18n.t('{name} needs your permission', { name: asking.m.name }) : `${asking.m.name}: ${plain(asking.t.attention?.text, 140)}`;
      } else if (phase === 'working') {
        const r = this._rt(focus);
        const who = team.members.find((m) => m.threadId === focus.id)?.name;
        const doing = r.isRunning ? plain(readableStatus(r.statusLine, r.statusLine === r.statusCommand), 140) : r.backgroundTasks?.length ? i18n.t('waiting for {what}', { what: plain(r.backgroundTasks[0].description, 100) ?? i18n.t('a background job') })
          : i18n.t('waiting for {name} to decide on a permission', { name: lead.m.name });
        headline = `${who}: ${doing || i18n.tc('activity', 'working')}`;
      } else if (talking) headline = plain(talking.text, 160);
      else if (phase === 'limit') headline = i18n.t('Out of quota: it carries on by itself as soon as the quota is back');
      else headline = plain(lastSaid(lead.t)?.text, 160);
      const done = (team.milestones ?? []).filter((x) => x.done).length;
      const project = this.projects().find((p) => p.id === team.projectId)?.name;
      units.push({
        phase, focus, lead: lead.t, headline, team,
        title: `${i18n.t('Team')}${project ? ` · ${project}` : ''}`,
        detail: [team.status === 'paused' ? i18n.tc('activity', 'Paused') : null, team.milestones?.length ? i18n.t('Milestones {done}/{total}', { done, total: team.milestones.length }) : null, plain(team.goal?.split('\n')[0], 60)].filter(Boolean).join(' · '),
        agents: states.map((x) => ({ name: x.m.name, role: x.m.role, state: x.state })),
        at: Math.max(...members.map((x) => x.t.updatedAt ?? 0)),
      });
    }
    for (const t of this.threads.values()) {
      if (inTeam.has(t.id)) continue;
      const state = stateOf(t);
      const phase = state === 'needsYou' ? 'needsYou' : state === 'working' || state === 'background' ? 'working'
        : state === 'limit' ? 'limit' : recent(t) ? 'finished' : 'idle';
      if (phase === 'idle') continue;
      const r = this._rt(t);
      const headline = phase === 'working' ? (r.isRunning ? plain(readableStatus(r.statusLine, r.statusLine === r.statusCommand), 140) : i18n.t('Waiting for {what}', { what: plain(r.backgroundTasks?.[0]?.description, 100) ?? i18n.t('a background job') }))
        : phase === 'finished' ? plain(lastSaid(t)?.text, 160) : plain(r.statusLine, 140);
      units.push({ phase, focus: t, lead: t, headline, title: t.title, at: t.updatedAt ?? 0 });
    }
    units.sort((a, b) => RANK[b.phase] - RANK[a.phase] || b.at - a.at);
    const top = units.find((u) => u.phase !== 'idle');
    const all = [...this.threads.values()];
    const running = all.filter((t) => this._rt(t).isRunning).length;
    const waiting = all.filter((t) => asks(t).length).length;
    if (!top) return clean({ phase: 'idle', threadId: null, threadTitle: '', running, waiting, updatedAt: now() });
    const focus = top.focus;
    let approval = null;
    const ask = asks(focus)[0];
    if (top.phase === 'needsYou' && ask && !ask.questions?.length) approval = clean({ itemId: ask.id, title: ask.title ?? ask.text, detail: ask.output, options: ask.options ?? [] });
    // The lead's model for a team (who you deal with), the thread's own otherwise.
    const who = top.team ? top.lead : focus;
    const account = this._account(who);
    return clean({
      // `ready` is new: older apps don't know it, so it travels as `finished` with the reason in `headline`.
      phase: top.phase === 'ready' ? 'finished' : top.phase, ready: top.phase === 'ready' || undefined,
      threadId: approval ? focus.id : top.team ? (top.phase === 'needsYou' ? focus.id : top.lead.id) : focus.id,
      threadTitle: top.title ?? '', accountName: account?.name, symbol: account?.symbol, tint: account?.tint, model: who.model,
      statusLine: top.headline ?? null, detail: top.detail || undefined, agents: top.agents,
      // Other things going on besides the one shown.
      others: units.filter((u) => u !== top && u.phase !== 'idle').length || undefined,
      approval, running, waiting, updatedAt: now(),
    });
  }

  // MARK: - Pushing changes

  _changed(t, structural = true) {
    t.updatedAt = Math.max(t.updatedAt, now() - 0.001);
    this._saveThread(t);
    this._schedulePatch(t);
    if (structural) this._broadcastSnapshot();
    this._broadcastActivity();
  }

  _schedulePatch(t) {
    const r = this._rt(t);
    if (r.patchTimer) return;
    r.patchTimer = setTimeout(() => {
      r.patchTimer = null;
      const ids = r.dirty;
      r.dirty = new Set();
      const upserts = t.items.filter((i) => ids.has(i.id));
      const patch = { id: t.id, title: t.title, upserts, totalItems: t.totalItems, runtime: this._runtime(t), worktree: t.worktree ?? null };
      for (const peer of this.peers) if (peer.greeted && peer.subscribed === t.id) peer.send({ threadPatch: { _0: patch } });
      this._broadcastSnapshot();
    }, 120);
  }

  _broadcastSnapshot() {
    if (this.snapshotTimer) return;
    this.snapshotTimer = setTimeout(() => {
      this.snapshotTimer = null;
      for (const peer of this.peers) if (peer.greeted) this._sendSnapshot(peer);
    }, 300);
  }

  /** The whole snapshot on hello; after that only what changed, to clients that take patches. */
  _sendSnapshot(peer, force = false) {
    const snap = JSON.parse(JSON.stringify(this._snapshot())); // as the peer will read it (no undefined)
    const prev = peer.lastSnapshot;
    peer.lastSnapshot = snap;
    if (force || !prev) { peer.send({ snapshot: { _0: snap } }); return; }
    const patch = diffSnapshot(prev, snap);
    if (!patch) return;
    peer.send(peer.patches ? { snapshotPatch: { _0: patch } } : { snapshot: { _0: snap } });
  }

  _broadcastActivity() {
    if (this.activityTimer) return;
    this.activityTimer = setTimeout(() => {
      this.activityTimer = null;
      const state = this._activity();
      for (const peer of this.peers) if (peer.greeted) this._sendActivity(peer, false, state);
      this.activityPush.deliver(state);
    }, 500);
  }

  _sendActivity(peer, force = false, state = this._activity()) {
    const key = JSON.stringify({ ...state, updatedAt: 0 });
    if (!force && key === peer.lastActivity) return;
    peer.lastActivity = key;
    peer.send({ activity: { _0: state } });
  }
}
