// State and plumbing of the desktop app: the connection to this machine's Relevo service (/ws), every paired
// host's shared state, requests with replies, and the Mac's formatters (Formatters, TokenFormat).

import { applyServerMessage, emptyHostData, Client, uuid } from './state.mjs';
import { toast } from './kit.mjs';
import { t, tn, tc, language, setLanguage, locale, LANGUAGES } from './i18n.mjs';
import './i18n-es.mjs';

export { Client, uuid, toast, t, tn, tc, language, setLanguage, locale, LANGUAGES };

export const app = {
  hosts: new Map(), // id → { info, data }
  pairingLink: null,
  update: null,
  loadedVersion: null,
  live: false,
  ws: null,
  sel: load('selection', null), // { host, thread }
  expanded: new Set(load('expandedProjects', null) ?? []), // host/project keys (absent = expanded)
  collapsedProjects: new Set(load('collapsedProjects2', [])),
  /** The orchestrator's requests you folded, per chat («host/thread» → the newest one then: a newer one unfolds them). */
  foldedAsks: new Map(load('foldedAsks', [])),
  /** The sidebar lists the threads and projects you hid as well (dimmed). */
  showHidden: load('showHidden', false),
  /** Image previews you closed («itemId|path»). */
  hiddenImages: new Set(load('hiddenImages', [])),
  showTools: load('showTools', true),
  showTurnUsage: load('showTurnUsage', true),
  drafts: new Map(load('drafts', [])),
  older: new Map(),
  requests: new Map(),
  logins: new Map(),
  images: new Map(),
  pendingCreate: new Map(),
  notified: new Map(),
  expandedItems: new Set(),
  sidebarWidth: load('sidebarWidth', 280),
  sidebarHidden: load('sidebarHidden', false),
};

/**
 * What a message between agents is (its label: «informe», «tarea T12», «investigación para Ejecutor 1»), in the
 * page's language. Labels are written by the host in Spanish because agents read them; only the page translates.
 */
const MESSAGE_LABELS = {
  'informe': 'report', 'informe de investigación': 'research report', 'informe para ti': 'report for you',
  'espera (no necesita respuesta)': 'waiting (no answer needed)', 'error': 'error', 'pregunta': 'question',
  'respuesta': 'answer', 'tarea': 'task', 'tarea pausada': 'task paused', 'urgente': 'urgent', 'investigación': 'research',
  'aviso': 'notice', 'auditoría': 'audit', 'búsqueda': 'search', 'cambios en el equipo': 'team changes',
  'comprobación': 'check', 'consulta': 'consultation', 'integración': 'integration', 'mensaje': 'message',
  'permiso': 'permission', 'permiso denegado': 'permission denied', 'petición': 'request', 'reinicio': 'restart',
  'reintento': 'retry', 'sesión nueva': 'new session', 'traspaso': 'handoff', 'varios mensajes': 'several messages',
  'vigilante': 'watchdog', 'tarea periódica': 'periodic task', 'tareas periódicas': 'periodic tasks', 'registro': 'log',
  'decisión': 'decision', 'hito': 'milestone',
};
export function messageLabel(label) {
  if (!label || language() === 'es') return label;
  const m = /^(.*?)(?: para (.+?))?(?: (T\d+))?$/.exec(String(label));
  const word = MESSAGE_LABELS[m[1].toLowerCase()];
  if (!word) return label;
  return [word, m[2] ? `for ${m[2]}` : null, m[3] ?? null].filter(Boolean).join(' ');
}

/** The text written in index.html (marked data-i18n), in the language in use. */
export function localizePage() {
  document.documentElement.lang = language();
  for (const el of document.querySelectorAll('[data-i18n]')) {
    el.dataset.i18n ||= el.textContent.trim();
    el.textContent = t(el.dataset.i18n);
  }
}

export function load(key, fallback) {
  try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; }
}
export function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

/** Re-render hooks set by the main window (keeps modules free of import cycles at load time). */
export const hooks = { render() {}, renderThread() {}, onServer() {}, onInit() {}, onUpdate() {}, select() {} };

// MARK: - Lookups

export const host = (id) => app.hosts.get(id);
export const snap = (id) => host(id)?.data.snapshot;
export const nameOf = (h) => h?.data.snapshot?.macName ?? h?.info.name ?? t('the host');
export const has = (hostId, feature) => snap(hostId)?.hostFeatures?.includes(feature) ?? false;
export const accountOf = (hostId, id) => snap(hostId)?.accounts.find((a) => a.id === id);
export const modelOf = (account, id) => account?.models.find((m) => m.id === id);
export function modelName(account, id) {
  const name = modelOf(account, id)?.name ?? (!id || id === 'default' ? t('Default') : id);
  // A host names its default model «Default (Opus)» in its own language: only the model's name is shown.
  return /^(?:Default|Predeterminado) \((.+)\)$/.exec(name)?.[1] ?? name;
}
export const visibleModels = (account) => (account?.models ?? []).filter((m) => !m.hidden);
// Antigravity's families (Gemini, Claude/GPT) have their own quotas, each with a weekly and a 5-hour window.
const family = (w) => (/claude|gpt/i.test(`${w.id} ${w.label}`) ? 'Claude/GPT' : 'Gemini');
/** Per family on Antigravity, the tightest of its windows: «[['Gemini', 26], ['Claude/GPT', 0]]». */
const familyPercents = (ws) => {
  const m = new Map();
  for (const w of ws) m.set(family(w), Math.max(m.get(family(w)) ?? 0, w.percent));
  return [...m];
};
// The account has the room of the freest family.
export const maxPercent = (account) => {
  const ws = account?.status?.windows ?? [];
  if (account?.kind === 'gemini' && ws.length > 1) return Math.max(0, Math.min(...familyPercents(ws).map(([, p]) => p)));
  return Math.max(0, ...ws.map((w) => w.percent));
};
/** «40% used», or per family on Antigravity («Gemini 26% · Claude/GPT 100%»). */
export const usageText = (account) => {
  const ws = account?.status?.windows ?? [];
  if (account?.kind === 'gemini' && ws.length > 1) return familyPercents(ws).map(([f, p]) => `${f} ${Math.round(p)}%`).join(' · ');
  return t('{percent}% used', { percent: Math.round(maxPercent(account)) });
};
export const threadOf = (hostId, threadId) => host(hostId)?.data.threads.get(threadId);
export const summaryOf = (hostId, threadId) => snap(hostId)?.threads.find((t) => t.id === threadId);
export const projectOf = (hostId, projectId) => snap(hostId)?.projects.find((p) => p.id === projectId);

// MARK: - Connection

export function connect() {
  const ws = new WebSocket(`ws://${location.host}/ws`);
  ws.binaryType = 'arraybuffer';
  const decoder = new TextDecoder();
  app.ws = ws;
  ws.onopen = () => { app.live = true; document.getElementById('offline').hidden = true; };
  ws.onmessage = (e) => {
    try { onEvent(JSON.parse(typeof e.data === 'string' ? e.data : decoder.decode(e.data))); } catch (err) { console.error(err); }
  };
  ws.onclose = () => {
    app.live = false;
    document.getElementById('offline').hidden = false;
    setTimeout(connect, 1500);
  };
}

export function post(event) {
  if (app.ws?.readyState === WebSocket.OPEN) app.ws.send(JSON.stringify(event));
  else toast(t("No connection to this computer's Relevo service"));
}
export const sendTo = (hostId, message) => post({ type: 'client', host: hostId, message });

// Messages you sent that haven't reached their host yet: written without a connection (they go as soon as it's
// back, even after closing the window), or sent on one that may have died. Hosts that list "sendAck" confirm each
// message by its id and take a repeat once, so an unconfirmed one goes again; with others it goes once, as before.
app.outbox = load('outbox', []).filter((m) => Date.now() - m.at < 2 * 86_400_000);
const saveOutbox = () => save('outbox', app.outbox);
const linkUp = (hostId) => app.ws?.readyState === WebSocket.OPEN && host(hostId)?.info.state === 'connected';

/** Sends your message, or keeps it until the host is back. */
export function sendMessage(hostId, { threadId, text, ask = null, now = false }) {
  const m = { id: uuid(), hostId, threadId, text, ask, now, at: Date.now(), sentAt: null, tries: 0 };
  const up = linkUp(hostId);
  if (!up || has(hostId, 'sendAck')) app.outbox.push(m);
  if (up) transmit(m);
  else toast(t('No connection to {host}: the message will be sent as soon as it is back', { host: host(hostId)?.info.name ?? t('the host') }));
  saveOutbox();
}

function transmit(m) {
  sendTo(m.hostId, { [m.now ? 'sendNow' : 'send']: { threadId: m.threadId, text: m.text, ...(m.ask != null ? { ask: m.ask } : {}), id: m.id } });
  m.sentAt = Date.now();
  m.tries += 1;
  if (!has(m.hostId, 'sendAck')) { dropOutgoing(m.id); return; } // an older host can't confirm it: sent once, as before
  setTimeout(() => {
    const x = app.outbox.find((o) => o.id === m.id);
    if (x && linkUp(x.hostId) && x.tries < 4) { transmit(x); saveOutbox(); }
  }, 20_000);
}

/** The host is back: what never went goes now, what went unconfirmed goes again. */
export function flushOutbox(hostId) {
  const mine = app.outbox.filter((m) => m.hostId === hostId && (m.sentAt == null || has(hostId, 'sendAck')));
  if (!mine.length || !linkUp(hostId)) return;
  for (const m of mine) { m.tries = 0; transmit(m); }
  saveOutbox();
  hooks.render();
}

export function dropOutgoing(id) {
  const before = app.outbox.length;
  app.outbox = app.outbox.filter((m) => m.id !== id);
  if (app.outbox.length !== before) saveOutbox();
}

/** Rewrites one still waiting for its connection (once sent, the host has it: edit it in the queue). */
export function editOutgoing(id, text) {
  const m = app.outbox.find((o) => o.id === id);
  if (!m || m.sentAt != null) return false;
  m.text = text;
  saveOutbox();
  return true;
}

export const outgoingFor = (hostId, threadId) => app.outbox.filter((m) => m.hostId === hostId && m.threadId === threadId);

// Also every few seconds, for a host that came back while this window wasn't told (the service restarted…).
setInterval(() => {
  for (const id of new Set(app.outbox.filter((m) => m.sentAt == null).map((m) => m.hostId))) flushOutbox(id);
}, 5000);

/** A request with a fresh requestId; resolves the host's reply ({ ok, error, … }). */
export function request(hostId, message, timeout = 90_000) {
  const [name] = Object.keys(message);
  const requestId = uuid();
  message[name] = { ...message[name], requestId };
  return new Promise((resolve) => {
    const timer = setTimeout(() => { app.requests.delete(requestId); resolve({ ok: false, error: 'El host no ha respondido a tiempo' }); }, timeout);
    app.requests.set(requestId, (reply) => { clearTimeout(timer); app.requests.delete(requestId); resolve(reply); });
    sendTo(hostId, message);
  });
}
export const requester = (hostId) => (message) => request(hostId, message);

/** Creates a thread; resolves its id (null if the host didn't). */
export function createThread(hostId, projectId) {
  const requestId = uuid();
  return new Promise((resolve) => {
    app.pendingCreate.set(requestId, resolve);
    sendTo(hostId, Client.newThread(projectId, requestId));
    setTimeout(() => { if (app.pendingCreate.delete(requestId)) resolve(null); }, 8000);
  });
}

function adopt(h) {
  const data = emptyHostData();
  data.snapshot = h.snapshot;
  data.activity = h.activity;
  for (const t of h.threads ?? []) data.threads.set(t.id, t);
  const { snapshot, threads, activity, ...info } = h;
  app.hosts.set(h.id, { info, data });
}

function onEvent(ev) {
  switch (ev.type) {
    case 'init':
      if (app.loadedVersion && ev.update?.current && ev.update.current !== app.loadedVersion) { location.reload(); return; }
      app.loadedVersion = ev.update?.current ?? null;
      app.update = ev.update ?? null;
      app.hosts.clear();
      for (const h of ev.hosts) adopt(h);
      app.pairingLink = ev.pairingLink;
      hooks.onInit();
      hooks.render();
      break;
    case 'host': {
      const h = host(ev.host.id);
      if (!h) break;
      const was = h.info.state;
      h.info = ev.host;
      if (was !== 'connected' && ev.host.state === 'connected' && app.sel?.host === ev.host.id) sendTo(ev.host.id, Client.subscribe(app.sel.thread));
      if (was !== 'connected' && ev.host.state === 'connected') setTimeout(() => flushOutbox(ev.host.id), 1500); // after its snapshot (what it can do)
      hooks.render();
      break;
    }
    case 'hostAdded': adopt(ev.host); hooks.render(); break;
    case 'hostRemoved': app.hosts.delete(ev.host); hooks.render(); break;
    case 'toast': toast(ev.text); break;
    case 'update': app.update = ev.update; hooks.render(); hooks.onUpdate(); break;
    case 'server': {
      const h = host(ev.host);
      if (!h) break;
      const msg = ev.message;
      const name = applyServerMessage(h.data, msg);
      const a = msg[name] ?? {};
      if (name === 'created') { const resolve = app.pendingCreate.get(a.requestId); if (resolve) { app.pendingCreate.delete(a.requestId); resolve(a.threadId); } }
      else if (name === 'reply' && !app.requests.has(a.requestId) && app.outbox.some((m) => m.id === a.requestId)) {
        dropOutgoing(a.requestId);
        if (!a.ok && a.error) toast(a.error);
        hooks.render();
      } else if (name === 'reply' || name === 'image') app.requests.get(a.requestId)?.(a);
      else if (name === 'loginOutput') app.logins.get(a.requestId)?.(a);
      else if (name === 'toast') toast(a._0);
      hooks.onServer(ev.host, name, a);
      break;
    }
    default: break;
  }
}

// MARK: - Formatters (MainView.swift Formatters, TokenUsage.swift)

// Numbers in the language in use: «4.2k» and «$1.25» in English, «4,2k» and «$1,25» in Spanish.
const formats = new Map();
const nf = (opts) => {
  const key = `${locale()}|${JSON.stringify(opts)}`;
  return formats.get(key) ?? formats.set(key, new Intl.NumberFormat(locale(), opts)).get(key);
};
const nf1 = { format: (v) => nf({ maximumFractionDigits: 1, minimumFractionDigits: 1 }).format(v) };
const nf0 = { format: (v) => nf({ maximumFractionDigits: 0 }).format(v) };

/** 950 · 4.2k · 12k · 350k · 4.2M */
export function shortTokens(n) {
  n = Math.round(n || 0);
  if (n < 1000) return String(n);
  if (n < 10_000) return `${nf1.format(n / 1000)}k`;
  if (n < 1_000_000) return `${nf0.format(n / 1000)}k`;
  return `${nf1.format(n / 1_000_000)}M`;
}
/** $0.042 · $1.25 · $120 */
export function usd(v) {
  v = v || 0;
  const digits = v < 0.1 ? 3 : v < 100 ? 2 : 0;
  return `$${nf({ minimumFractionDigits: digits, maximumFractionDigits: digits }).format(v)}`;
}
/** «42%» in English, «42 %» in Spanish. */
export const pct = (v) => (language() === 'es' ? `${Math.round(v)} %` : `${Math.round(v)}%`);
export const grouped = (n) => new Intl.NumberFormat(locale()).format(Math.round(n || 0));

/** "available now" · "at 14:30" · "tomorrow 9:00" · "Mon 9:00" · "17 Nov 2026, 14:30" */
export function reset(at) {
  if (!at) return null;
  const d = new Date(at * 1000), now = new Date();
  if (d <= now) return t('available now');
  const time = d.toLocaleTimeString(locale(), { hour: 'numeric', minute: '2-digit' });
  const tomorrow = new Date(now); tomorrow.setDate(now.getDate() + 1);
  if (d.toDateString() === now.toDateString()) return t('at {time}', { time });
  if (d.toDateString() === tomorrow.toDateString()) return t('tomorrow {time}', { time });
  if (d - now < 7 * 86_400_000) return `${d.toLocaleDateString(locale(), { weekday: 'short' }).replace('.', '')} ${time}`;
  return d.toLocaleString(locale(), { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

const relativeFormats = new Map();
/** "5 min. ago", "2 hr. ago", "3 days ago" (RelativeDateTimeFormatter .short) */
export function relative(at) {
  const code = language();
  const rtf = relativeFormats.get(code) ?? relativeFormats.set(code, new Intl.RelativeTimeFormat(code, { style: 'short', numeric: 'auto' })).get(code);
  const s = at - Date.now() / 1000;
  const a = Math.abs(s);
  if (a < 60) return rtf.format(Math.round(s), 'second');
  if (a < 3600) return rtf.format(Math.round(s / 60), 'minute');
  if (a < 86_400) return rtf.format(Math.round(s / 3600), 'hour');
  if (a < 30 * 86_400) return rtf.format(Math.round(s / 86_400), 'day');
  return rtf.format(Math.round(s / (30 * 86_400)), 'month');
}

/** Time of a message: "14:05" today, "yesterday 14:05", "12 Nov 14:05" (seconds since 1970). */
export function clock(at) {
  if (!at) return '';
  const d = new Date(at * 1000), today = new Date();
  const hm = d.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' });
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((day(today) - day(d)) / 86_400_000);
  if (diff === 0) return hm;
  if (diff === 1) return t('yesterday {time}', { time: hm });
  return `${d.toLocaleDateString(locale(), { day: 'numeric', month: 'short', ...(d.getFullYear() !== today.getFullYear() ? { year: 'numeric' } : {}) })} ${hm}`;
}
export const fullDate = (at) => (at ? new Date(at * 1000).toLocaleString(locale(), { dateStyle: 'full', timeStyle: 'medium' }) : '');

export const usageColor = (p) => (p >= 90 ? 'var(--red)' : p >= 70 ? 'var(--orange)' : 'var(--usage-green)');

// Labels in these tables are English: translate them where they are shown, with t().
export const EFFORTS = { none: 'No reasoning', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Very high', max: 'Maximum', ultra: 'Ultra', disabled: 'Off', enabled: 'On' };
export const effortName = (e) => (EFFORTS[String(e).toLowerCase()] ? t(EFFORTS[String(e).toLowerCase()]) : e ? e[0].toUpperCase() + e.slice(1) : 'Auto');
export const MODES = [
  ['ask', 'Ask permission', 'hand.raised', 'The agent asks for approval before running commands or editing.'],
  ['autoEdit', 'Auto-edit', 'pencil.line', 'Edits project files without asking; asks permission for commands.'],
  ['full', 'Full access', 'bolt.shield', 'No confirmations. Use it only in projects you trust.'],
  ['plan', 'Plan only', 'list.bullet.clipboard', 'Read-only: analyses and proposes a plan without touching anything.'],
];
export const PLAN_SUMMARY = { ask: 'tell me', mostQuota: 'the one with most quota', wait: 'wait for the reset', smart: 'automatic' };
export const CHART_COLORS = {
  gemini: ['#2a78d6', '#3987e5'], claude: ['#eb6834', '#d95926'], codex: ['#1baf7a', '#199e70'], deepseek: ['#eda100', '#c98500'],
  anthropic: ['#c96442', '#d4734f'], grok: ['#5f6672', '#9aa1ad'], opencode: ['#8c6a4f', '#b08b6c'], other: ['#e34948', '#e66767'],
};
export const isDark = () => matchMedia('(prefers-color-scheme: dark)').matches;
export const chartColor = (provider) => (CHART_COLORS[provider] ?? CHART_COLORS.other)[isDark() ? 1 : 0];
export const providerOf = (kind = '') => (kind.startsWith('api:') ? kind.slice(4) : kind.split(':')[0]) || 'other';

/** Copy text to the clipboard with the Mac's toast. */
export async function copyText(text, done = t('Copied')) {
  try { await navigator.clipboard.writeText(text); toast(done); } catch { toast(t("Couldn't copy it")); }
}
