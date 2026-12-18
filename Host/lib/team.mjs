// Teams: several agents on one project, each in its own thread, coordinated by an orchestrator agent.
//
// - The orchestrator plans, hands out tasks, answers the others' questions and unblocks them. It writes
//   orders as tags in its replies (<relevo:tarea para="Ejecutor 1">…</relevo:tarea>, …) and Relevo delivers
//   them as messages to the right thread.
// - Executors do the work. When a turn ends Relevo sends the orchestrator a short report; a question
//   (<relevo:pregunta>…</relevo:pregunta>, or the agent's own question card) goes to the orchestrator instead
//   of waiting for you.
// - The researcher only finds things out: existing libraries, open source projects, issues and docs that
//   shorten the way, so an executor doesn't spend the night reinventing what is already solved.
//
// It works with any agent (Claude, Codex, Antigravity, ACP): it only needs text in and text out. You can
// talk to any of them at any time; automatic messages go on until the goal is met, you pause the team or its daily budget runs out.

import fs from 'node:fs';
import path from 'node:path';
import * as gitops from './gitops.mjs';
import { elideCode, clip, threadBrief } from './handoff.mjs';
import { isReadOnlyCommand, writesSomething, shellCommand } from './codex.mjs';
import { workDir, guardRoots } from './guard.mjs';
import { openLedger, OPEN_STATES } from './ledger.mjs';
import { commandLines, runMinutes, refusal, runLines, runText, checkText, sourceRefusal, took, RUN_MAX_LINES, RUN_MINUTES, RUN_MINUTES_MAX } from './run.mjs';
// `t` is a thread all through this file, so the text functions go by their module's name (i18n.t, i18n.tn, i18n.tc).
import * as i18n from './i18n.mjs';

const clean = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));

// English, like every table made when the module loads: translated where a name or a label is made from them
// (the host's language is set later). A member's name is made once, in that language, and stored with its team.
export const ROLES = {
  orchestrator: { label: 'Orchestrator', short: 'Orch.' },
  executor: { label: 'Executor', short: 'Ex.' },
  researcher: { label: 'Researcher', short: 'Res.' },
  auditor: { label: 'Auditor' },
};
/**
 * The role words of every language a team may have been made in, as norm() leaves them, the code's own first: a
 * team keeps the names it was made with, and an agent may write the word in either language.
 */
const ROLE_WORDS = { orchestrator: ['orchestrator', 'orquestador'], executor: ['executor', 'ejecutor'], researcher: ['researcher', 'investigador'] };

/** Bumped when the agents' instructions change: teams made before get them again. */
const RULES_VERSION = 18;
/** Minutes a task's check may take (the orchestrator's <relevo:comprobar tiempo="…"> changes it). */
const CHECK_MINUTES = 10;
/** How long something heavy waits for the heavy thing before it (a task stuck «en curso» isn't waited for forever). */
const HEAVY_WAIT_MAX = 120 * 60_000;
/** How often Relevo looks at the team's branches and worktrees besides after each turn (seconds). */
const GIT_CHECK = 300;
/** Closed tasks with work left on their branches told one by one up to this many; past it, one line with their numbers. */
const CLOSED_LIST_MAX = 4;
/** Kept results of runs that went well (avisa="si falla") go whole up to this many characters, then in a line each. */
const KEPT_RUNS_CHARS = 6000;
/** Below this much context, a new task in a fresh session isn't worth the handoff turn: it goes as it is. */
const RENEW_FOR_TASK_MIN = 60_000;
/**
 * Tokens a member's task has processed when the orchestrator first hears of it, then each time that doubles. Every
 * model call rereads the whole session: one executor's task of 127 steps went through 25 M tokens unnoticed. An
 * executor hears later than the rest: its code tasks that go well cost 3.5 to 5 M, build included.
 */
export const TASK_SPEND_WARN = 5_000_000;
export const TASK_SPEND_WARN_EXECUTOR = 10_000_000;
/**
 * Times a member's agent compacts its context by itself in one task when the orchestrator first hears of it, then
 * each time that doubles: one executor read whole files and logs, compacted every four minutes and went through
 * 10 M tokens before the warning above.
 */
export const TASK_COMPACT_WARN = 2;
/** Tokens, said short for the team: «850 k», «1,5 M». */
export const tokensShort = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1).replace('.', ',')} M` : `${Math.round(n / 1000)} k`);
/**
 * What some model calls came to, for the team: the total with its part read from the prompt cache apart, since a
 * subscription counts that part for far less. Only the total where an agent didn't say how much it read from there.
 */
export const spendShort = ({ tokens, cached, calls }) => `${tokensShort(tokens)} tokens en ${calls} llamada${calls === 1 ? '' : 's'} al modelo${cached == null ? '' : `: ${tokensShort(cached)} leídos de caché y ${tokensShort(Math.max(0, tokens - cached))} nuevos`}`;
/** The task a branch or worktree folder is for: t12-audio, relevo/T12, tarea-12_x → 12. */
/**
 * Branches kept as a record (a delivery, a backup): they are never the team's to tidy, whatever number they carry.
 * A team told to keep «one branch per delivery» would otherwise hear about each one, and Relevo could take away
 * the worktree of a delivery once its task closed.
 */
export const keptRef = (name) => /^(?:entregas?|respaldos?|releases?|backups?)\//i.test(String(name ?? ''));
/** A team's periodic chores: at most this many, no more often than every 10 minutes, no less than weekly. */
export const CHORES_MAX = 8;
const CHORE_MIN = 600, CHORE_MAX = 7 * 86400;
/** «4h», «30 min», «2 d», «90m», or a bare number of hours: seconds, or null if it isn't a period. */
export function chorePeriod(text) {
  const m = /^\s*(\d+(?:[.,]\d+)?)\s*(m|min|mins|minutos?|h|hs|horas?|d|d[ií]as?)?\s*$/i.exec(String(text ?? ''));
  if (!m) return null;
  const n = Number(m[1].replace(',', '.'));
  const unit = (m[2] ?? 'h').toLowerCase();
  const sec = n * (unit.startsWith('m') ? 60 : unit.startsWith('d') ? 86400 : 3600);
  return sec > 0 ? Math.round(Math.max(CHORE_MIN, Math.min(CHORE_MAX, sec))) : null;
}
/** «cada 4 h», «cada 30 min», «cada 2 días»: as the orchestrator reads it. */
export function choreEvery(sec) {
  if (sec % 86400 === 0) return `cada ${sec / 86400 === 1 ? 'día' : `${sec / 86400} días`}`;
  if (sec % 3600 === 0) return `cada ${sec / 3600} h`;
  return `cada ${Math.round(sec / 60)} min`;
}
/** The same as you read it, in the host's language: «every 4 h», «every 30 min», «every 2 days». */
function choreEveryShown(sec) {
  if (sec % 86400 === 0) return i18n.tn(sec / 86400, 'every day', 'every {n} days');
  if (sec % 3600 === 0) return i18n.t('every {n} h', { n: sec / 3600 });
  return i18n.t('every {n} min', { n: Math.round(sec / 60) });
}
export const taskOfRef = (name) => Number(/(?:^|[\/_.-])t(?:area)?[-_]?(\d{1,5})(?=$|[\/_.-])/i.exec(String(name ?? ''))?.[1]) || null;
/** The orchestrator gets a fresh session (with a brief of its own thread) past any of these. */
/**
 * When an agent starts a fresh session: only once its context is really full (this share of the model's
 * window, never past `cap`; with an unknown window, at `cap`). Counting turns or accumulated tokens renewed
 * the orchestrator about once an hour, and each renewal costs it what it hadn't saved.
 */
export const REFRESH = { share: 0.75, cap: 400_000 };
/** The agent's own handoff note before a renewal: kept this long (seconds) and at most this many characters. */
const NOTE_MAX = 6_000, NOTE_TTL = 24 * 3600;
// A message handed on to an agent (what is left in the mailbox, a message given again) goes whole up to this; past
// it, the start and where to read the rest. Never cut short without saying so: a review read to its third point is
// a wrong review.
export const LONG_MAX = 100_000;
// Where the auditor's reviews and answers are kept whole, inside the project's .relevo folder.
export const AUDITS_DIR = 'auditorias';
// What the orchestrator gets of a review kept in a file: its index, at most this long; an answer to its question
// longer than ANSWER_WHOLE_MAX also comes as an index. The orchestrator reads the file for what it acts on, so its
// conversation doesn't carry tens of thousands of characters it rereads with every call.
export const INDEX_MAX = 2000, ANSWER_WHOLE_MAX = 6000;
/** Decisions the team keeps (the oldest go first past this). */
const DECISIONS_MAX = 25; // besides the pinned ones
const PINNED_MAX = 24;
/** A goal longer than this is cut (it travels in the orchestrator's preamble). */
const GOAL_MAX = 8000;
const PIN_ORDER = new Set(['fijar', 'soltar']);
/** More orders of one kind than this in one message is a model stuck in a loop, not a plan. */
export const ORDER_FLOOD = 20;
/**
 * The kinds of order a message repeats over and over (a model stuck in a loop: «buscar 1, 2, 3…», «fijar 661,
 * soltar 661…»), with how many times and where the first one starts; [] when it's a normal message.
 * What makes a loop is the same order again and again, numbers apart: thirty milestones or tasks with thirty
 * different texts are a plan, however many they are (up to three times the limit: beyond that nobody wrote it).
 */
/** Orders about one task by its number: thirty of them for thirty tasks is a clean-up, not a loop. */
const BY_TASK = new Set(['cerrar', 'pausar', 'reanudar']);
export function orderFlood(text, max = ORDER_FLOOD) {
  const all = String(text ?? '');
  const tags = [...all.matchAll(/<relevo:([a-zA-ZñÑóÓ]+)\b/g)];
  const seen = new Map();
  tags.forEach((m, k) => {
    const type = m[1].toLowerCase().replace('ó', 'o');
    const end = Math.min(tags[k + 1]?.index ?? all.length, m.index + 400);
    const body = all.slice(m.index, end).replace(/<\/relevo:[^>]*>/g, '');
    const what = (BY_TASK.has(type) ? body : body.replace(/\d+/g, '')).replace(/\s+/g, ' ').trim().toLowerCase();
    if (!seen.has(type)) seen.set(type, { at: [], same: new Map() });
    const e = seen.get(type);
    e.at.push(m.index);
    e.same.set(what, (e.same.get(what) ?? 0) + 1);
  });
  return [...seen].filter(([, e]) => Math.max(...e.same.values()) > max || e.at.length > max * 3).map(([type, { at }]) => {
    // Where the loop starts: back from the end while they come one after another (not a single one said before).
    let i = at.length - 1;
    while (i > 0 && at[i] - at[i - 1] < 400) i--;
    return { type, n: at.length, at: at[i] };
  });
}
/** «#655, 658 y 659» → [655, 658, 659]. */
const decisionIds = (s) => [...new Set(String(s ?? '').match(/\d+/g)?.map(Number) ?? [])];
/** Open tasks listed at the end of each message to the orchestrator (when the board changed). */
const BOARD_SHOWN = 12;
/** Where the team's decisions are written in full, inside the project (kept out of git). */
export const DECISIONS_DIR = '.relevo';
/** Where the agents note what they'd delete but the orchestrator didn't see clear: cleaned up later, by you. */
export const PENDING_DELETES = 'borrados-pendientes.md';
/** Where an outside auditor leaves its reviews for the orchestrator (inside DECISIONS_DIR). */
export const INBOX = 'al-orquestador';
const DECISION_FULL_MAX = 8000;
/** Research reports the team keeps, and how many the agents are reminded of. */
const FINDINGS_MAX = 60, FINDINGS_SHOWN = 15;
/** A background job older than this (seconds) gets its agent asked to check it, then again every so often. */
export const BG_CHECK = Number(process.env.RELEVO_BG_CHECK ?? 1800);
/** From this hour (host time) each team that worked today gets its day's summary. */
const SUMMARY_HOUR = 21;


/** The whole team idle this long (seconds) wakes the orchestrator; an order «en curso» never received, after STUCK_AFTER. */
export const IDLE_NUDGE = Number(process.env.RELEVO_IDLE_NUDGE ?? 900);
const STUCK_AFTER = Math.min(600, IDLE_NUDGE);
/** A thread this quiet (seconds) has finished saying what it had to say. */
const QUIET = Math.min(20, IDLE_NUDGE / 3);
/** Orders that are messages for someone (the rest only change the team's memory). */
const MESSAGE_ORDERS = ['tarea', 'urgente', 'investigar', 'respuesta', 'integrar', 'fin', 'aprobar', 'denegar', 'consultar'];
/** The orchestrator's decision on a permission: it goes as soon as it's written, not at the end of its turn. */
const PERMIT_ORDERS = new Set(['aprobar', 'denegar', 'consultar']);
/** A permission the orchestrator hasn't decided in this long (seconds) goes to you. */
/**
 * Nothing waits long for a permission: the orchestrator has PERMIT_WAIT (seconds) to decide one, and one that's
 * yours (a disk, or one it passed on) waits USER_PERMIT_WAIT for you. Past that, Relevo denies it and the agent
 * looks for a way that doesn't need it: the team never stands still waiting for someone to say yes.
 */
export const PERMIT_WAIT = Number(process.env.RELEVO_PERMIT_WAIT ?? 120);
export const USER_PERMIT_WAIT = Number(process.env.RELEVO_USER_PERMIT_WAIT ?? 120);
const mins = (s) => (s < 60 ? `${s} s` : `${Math.round(s / 60)} min`);
/**
 * An orchestrator's turn with no output for this long (seconds), while someone waits for it, is cut (0: never).
 * Its turns take seconds; one that stays mute for minutes is far more often a reply lost on the model's side than a
 * long think, and the same message sent again is usually answered at once.
 */
export const LEAD_STALL = Number(process.env.RELEVO_LEAD_STALL ?? 240);
/**
 * A member's command that has gone this long (seconds) without ending or saying anything: the orchestrator hears,
 * once per command and with the command, to stop it or let it be (0: never). A search over a whole disk or a wait
 * for a process that never ends held tasks for 23 to 44 minutes with nobody told; a build can take some minutes,
 * and the orchestrator knows which one it ordered.
 */
export const TOOL_STALL = Number(process.env.RELEVO_TOOL_STALL ?? 600);
/**
 * The turn of a handoff note (any agent's): once the note is written and nothing more comes for NOTE_STALL
 * seconds, Relevo closes it and renews, so messages and permissions don't wait behind a turn that has nothing left
 * to give (a model's reply that hangs after the note kept an orchestrator's turn open six minutes). One that hasn't
 * written a word in NOTE_SILENT is closed too: the session renews without its note.
 */
export const NOTE_STALL = Number(process.env.RELEVO_NOTE_STALL ?? 60);
export const NOTE_SILENT = Number(process.env.RELEVO_NOTE_SILENT ?? 300);
/** Text (without orders) from which what an agent wrote in that turn counts as its note. */
const NOTE_MIN = 200;
/** An auditor's turn that ends without a word: how long (seconds) Relevo waits for it to carry on before giving up. */
const AUDIT_EMPTY_WAIT = Number(process.env.RELEVO_AUDIT_EMPTY_WAIT ?? 240);
/** A request of the orchestrator's for you: at most this long; closed ones kept for the record. */
const ASK_MAX = 2000;
const ASKS_KEPT = 40;
/** Empty orchestrator turns in a row Relevo answers by sending it the message again; past that, it tells you. */
const EMPTY_RETRIES = 2;
/** How long after its renewal an orchestrator with nothing on its way picks up by itself (ms). */
const RENEW_RESUME_MS = Number(process.env.RELEVO_RENEW_RESUME_MS ?? 3000);

// MARK: - Orders in the agents' replies

/** Every order there is, by the name of its tag: the one list the parser reads and Relevo names when a tag is none of them. */
const ORDER_NAMES = ['tarea', 'urgente', 'investigar', 'respuesta', 'pregunta', 'integrar', 'fin', 'decision', 'descartar', 'hito', 'hecho', 'aprobar', 'denegar', 'consultar', 'pedir', 'cerrar', 'registro', 'buscar', 'fijar', 'soltar', 'pausar', 'reanudar', 'auditor', 'periodica', 'objetivo', 'ejecutar', 'comprobar'];
/** The two that carry an accent in Spanish are read with it too. */
const ACCENTED = { decision: 'decisi[oó]n', periodica: 'peri[oó]dica' };
/** An order as it is written: <relevo:name …/>, or <relevo:name …>…</relevo:name>. */
const tagPattern = (name) => new RegExp(String.raw`<relevo:${name}([^>]*?)(?:\/>|>([\s\S]*?)<\/relevo:\1\s*>)`, 'gi');
const TAG = tagPattern(String.raw`(${ORDER_NAMES.map((n) => ACCENTED[n] ?? n).join('|')})\b`);
/** The same shape under any name: what would have been an order, had its name been one. */
const ANY_TAG = tagPattern(String.raw`([^\s/>]{1,40})(?=[\s/>])`);
const FENCED = /```[\s\S]*?(?:```|$)/g;
/** The same, to cut a text into what is outside blocks (even pieces) and the blocks (odd ones). */
const FENCES = /(```[\s\S]*?(?:```|$))/;
/** A code span on one line: `x` or ``x``. */
const INLINE_CODE = /``[^\n]*?``|`[^`\n]+`/g;
/**
 * A tag an agent only names, in a code span or block («la consulta formal con `<relevo:pedir>`»), is not an order.
 * Its «<» is hidden while the reply is read, keeping the length so positions still match the text; read as an
 * order, it would swallow everything up to the real tag's end, the real orders in between included. Only hidden, never
 * taken out: a block inside an order is part of it (the exact command a task has to run).
 */
const MENTION = '\u0000';
const hideMentions = (s) => s.replace(/<(?=\/?relevo:)/gi, MENTION);
function masked(text) {
  const parts = String(text ?? '').split(FENCES);
  // Code spans are looked for in what is outside the blocks, read as one text: then the blocks go back in their place.
  const outside = parts.filter((_, i) => i % 2 === 0).join('').replace(INLINE_CODE, hideMentions);
  let at = 0;
  return parts.map((part, i) => (i % 2 ? hideMentions(part) : outside.slice(at, at += part.length))).join('');
}
const unmasked = (s) => s.replaceAll(MENTION, '<');
/** What the orchestrator most likely meant by an order that doesn't exist: the one to use instead (all take para="…"). */
const ORDER_MEANT = new Map(Object.entries({
  encargar: 'tarea', asignar: 'tarea', delegar: 'tarea', encomendar: 'tarea',
  responder: 'respuesta', contestar: 'respuesta', reply: 'respuesta',
  interrumpir: 'urgente', parar: 'urgente',
}));
// The same as before attributes existed (the orders already marked as sent keep matching).
const orderSig = (o) => `${o.type}|${o.to ?? ''}|${o.body}${o.attrs ? `|${JSON.stringify(o.attrs)}` : ''}`;
/**
 * Whether an order of a message already went out. Up to 0.7.110 an order lost the code blocks in it, and went out and
 * was marked without them: that mark counts too, or an update would send it again (and run what a block held). Not if
 * the same message has another order that reads just so.
 */
function wentOut(it, o) {
  const sigs = it?.orderSigs;
  if (!sigs?.length) return false;
  if (sigs.includes(orderSig(o))) return true;
  const old = orderSig({ ...o, body: o.body.replace(FENCED, '').trim() });
  return old !== orderSig(o) && sigs.includes(old) && !parseOrders(it.text).some((x) => orderSig(x) === old);
}
/** An order's text on one line, for a title or a list: without the marks of its code blocks. */
const oneLine = (body) => String(body ?? '').replace(/```[^\n`]*\n|```/g, ' ').replace(/\s+/g, ' ').trim();
/** The board task a pending order carries. */
const taskIdOf = (p) => Number(p?.from?.taskId) || null;
/** An order's yes: a bare attribute, or sí / yes / true / 1. */
/** avisa="si falla" (also «fallo», «solo si falla», «error»): the orchestrator is woken only if the run goes wrong. */
const onlyIfFails = (v) => /fall|error/i.test(String(v ?? ''));
const yes = (v) => v === true || /^(s[ií]|yes|true|1)$/i.test(String(v ?? '').trim());
/** Numbers in a body that is only numbers («12», «T12, T13»): an id list, not a comment. */
const ONLY_IDS = /^\s*#?T?\d+(\s*[,y ]\s*#?T?\d+)*\s*$/i;
/**
 * A «decision» that is really a record of what was done or checked (a commit, a SHA, a deployment): it goes to
 * the log, where it can be searched, instead of filling the short list every agent reads. Not what you said.
 */
export function looksLikeRecord(text) {
  const s = String(text ?? '');
  if (/\busuario\b/i.test(s)) return false;
  return /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,64}\b/i.test(s) || /\bSHA-?256\b|\bFTP\b|\bdespleg|\brecuper[ao]/i.test(s);
}
/** What became of a message, as the orchestrator reads it: its instructions name these words, so they stay as they are. */
const RESULT = { sent: 'entregada', queued: 'en cola (la lee al terminar su turno)', bounced: 'no entregada: estaba a mitad de un turno', parked: 'pendiente: se la doy cuando termine su turno', held: 'retenida (equipo en pausa)', gone: 'no entregada: su hilo no existe', stashed: 'guardada para su próxima tarea', answered: 'respondida en su pregunta', approved: 'permitido', denied: 'denegado', escalated: 'pasado al usuario', nothing: 'no tenía ningún permiso esperando (ya estaba decidido)', replaced: 'sustituida por otra más reciente', dropped: 'descartada: le diste otra orden', paused: 'no entregada: está en pausa (la ha parado el usuario)' };
/** The same as you read it (the «Deliveries» notice in the chat, the board): English, translated where it is shown. */
const DELIVERY = { sent: 'delivered', queued: 'queued (it reads it when its turn ends)', bounced: 'not delivered: it was in the middle of a turn', parked: 'pending: it gets it when its turn ends', held: 'held (team paused)', gone: 'not delivered: its thread does not exist', stashed: 'kept for its next task', answered: 'answered in its question', approved: 'allowed', denied: 'denied', escalated: 'passed on to the user', nothing: 'it had no permission waiting (it was already decided)', replaced: 'replaced by a more recent one', dropped: 'discarded: it was given another order', paused: 'not delivered: it is paused (by the user)' };
/** An order's type as the person reads it in the deliveries notice. */
const ORDER_TYPES = { tarea: 'task', urgente: 'urgent order', investigar: 'research', respuesta: 'answer', auditor: 'auditor' };
const orderType = (type) => (ORDER_TYPES[type] ? i18n.tc('order', ORDER_TYPES[type]) : type);
const delivery = (result) => (DELIVERY[result] ? i18n.tc('delivery', DELIVERY[result]) : result);
/**
 * The states stored for a task, for a member's own work and for a request, as you read them in a notice or an
 * error. The stored values are protocol and stay as they are.
 */
const TASK_STATE = { pendiente: 'pending', 'en curso': 'in progress', bloqueada: 'blocked', hecha: 'done', pausada: 'paused', verificada: 'verified', descartada: 'discarded' };
const MEMBER_STATE = { 'en curso': 'in progress', bloqueado: 'blocked', esperando: 'waiting', 'esperando un trabajo en segundo plano': 'waiting for a background job', hecha: 'done' };
const ASK_STATE = { hecha: 'done', descartada: 'discarded', respondida: 'answered', retirada: 'withdrawn' };
const stateShown = (table, context, value) => (table[value] ? i18n.tc(context, table[value]) : value);
/** Who did something, as you read it: «usuario» is the value stored for you. */
const shownBy = (by) => (by === 'usuario' ? i18n.tc('by', 'user') : by);

// sesion="nueva": a fresh session after its handoff note; sesion="limpia": a clean one at once, without it;
// sesion="sigue": the same session as it is. Without it, `fallback`: 'auto' starts a task light once the last one
// is done (_deliver). Read the same way for a task and for an inquiry, so neither ignores what the lead asked for.
export function sessionRenew(attrs, fallback = 'auto') {
  const sesion = String(attrs?.sesion ?? attrs?.['sesión'] ?? '').trim();
  if (/^(limpia|clean)$/i.test(sesion)) return 'clean';
  if (/^(nueva|new|fresca)$/i.test(sesion)) return true;
  if (/^(sigue|misma|same|keep)$/i.test(sesion)) return false;
  return fallback;
}

/** The orders in a reply, outside code blocks and code spans: [{ type, to, body }]. A body keeps the blocks in it. */
export function parseOrders(text) {
  const plain = masked(text);
  const out = [];
  for (const m of plain.matchAll(TAG)) {
    // para="…" (or de="…" for integrar) anywhere among the attributes, quoted or not.
    const attr = /\b(?:para|de)\s*=\s*(?:["“']([^"”']+)["”']|([^\s"”'>/]+))/i.exec(m[2]);
    const to = (attr?.[1] ?? attr?.[2])?.trim() || null;
    // Every attribute (hito="7", tarea="12", estado="descartada", padre="7"), and bare flags as true.
    const attrs = {};
    for (const a of String(m[2] ?? '').matchAll(/([\p{L}_]+)(?:\s*=\s*(?:["“']([^"”']*)["”']|([^\s"”'>/]+)))?/gu)) attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? true;
    const o = { type: m[1].toLowerCase().replace('decisión', 'decision').replace('periódica', 'periodica'), to, body: unmasked((m[3] ?? '').trim()) };
    if (Object.keys(attrs).some((k) => k !== 'para' && k !== 'de')) o.attrs = attrs;
    out.push(o);
  }
  return out;
}

/**
 * The tags in a reply written like an order under a name that is none (<relevo:encargar>, <relevo:responder>): those
 * names, each once. Read as parseOrders reads the real ones (outside code blocks and spans, opened and closed, or closed in
 * themselves) and only in what is left once those are taken out, so what an order carries inside is never one, and
 * neither is a name merely mentioned (<relevo:encargar> with nothing closing it).
 */
export function unknownOrders(text) {
  const rest = masked(text).replace(TAG, ' ');
  return [...new Set([...rest.matchAll(ANY_TAG)].map((m) => m[1].toLowerCase()))];
}

/** How many of a turn's shell commands ran with no command at all (a tool call that lost its text). */
export function blankCommands(items) {
  return (items ?? []).filter((i) => i?.kind === 'tool' && /^(shell|bash|exec|exec_command|run_command|commandexecution|command)$/i.test(String(i.toolName ?? ''))
    && !String(i.text ?? '').trim() && !String(i.command ?? '').trim()).length;
}

/** The reply without the order tags (what's left is the agent's own comment). */
export function withoutOrders(text) {
  return unmasked(masked(text).replace(TAG, '')).replace(/\n{3,}/g, '\n\n').trim();
}

const norm = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]/g, '');
/** A normalised name with its role word in the code's language («ejecutor2» → «executor2»), to compare names made in different ones. */
const roleWord = (n) => {
  for (const [own, ...others] of Object.values(ROLE_WORDS)) for (const w of others) if (n.startsWith(w)) return own + n.slice(w.length);
  return n;
};

/** The member an order names: «Executor 1», «ejecutor1», «1», «researcher», «investigador»… */
/**
 * A folder the orchestrator names for a command run (en="…"): relative to the project or absolute, and only inside
 * it, through links too. → { path } or { error: 'outside' | 'missing', root }.
 */
export function projectFolder(root, name) {
  if (!root || !name) return { error: 'missing', root };
  const dir = path.resolve(root, name);
  const real = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };
  const within = (base, p) => { const rel = path.relative(base, p); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };
  if (!within(path.resolve(root), dir)) return { error: 'outside', root };
  const [r, d] = [real(root), real(dir)];
  if (!d) return { error: 'missing', root };
  if (r && !within(r, d)) return { error: 'outside', root };
  try { if (!fs.statSync(d).isDirectory()) return { error: 'missing', root }; } catch { return { error: 'missing', root }; }
  return { path: dir };
}

export function findMember(team, name) {
  const n = norm(name);
  if (!n) return null;
  return team.members.find((m) => norm(m.name) === n)
    ?? team.members.find((m) => m.role === 'executor' && norm(m.name).endsWith(n) && /^\d+$/.test(n))
    // Its role word in the other language: «Ejecutor 2» for a team made in English, «Executor 2» for one made in Spanish.
    ?? team.members.find((m) => roleWord(norm(m.name)) === roleWord(n))
    ?? team.members.find((m) => (ROLE_WORDS[m.role] ?? []).includes(n) && team.members.filter((x) => x.role === m.role).length === 1)
    // A name it had before you renamed it (the orchestrator may still use it for a while).
    ?? team.members.find((m) => (m.formerNames ?? []).some((x) => norm(x) === n))
    ?? null;
}

/**
 * You paused it to save quota: it stays in the team but takes no orders and starts no turn of its own (you can
 * still write to it in its thread). Never the orchestrator: pausing it is pausing the team.
 */
export const isPaused = (m) => !!m?.paused && m.role !== 'orchestrator';

/** A member's name as you typed it: one line, no quotes or angle brackets (it goes in para="…"), at most 32. */
export function memberName(s) {
  return String(s ?? '').replace(/["“”'<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 32);
}
const RESERVED = new Set(['relevo', 'usuario', 'tu', 'yo', 'todos', 'equipo', 'user', 'you', 'me', 'all', 'everyone', 'team']);

// MARK: - What each role is told

function rosterLine(host, team, m) {
  const t = host.threads.get(m.threadId);
  const a = t && host.accountsById.get(t.accountId);
  const where = t?.worktree ? ` · en su worktree (rama ${t.worktree.branch}, carpeta ${t.worktree.path})` : '';
  const what = m.role === 'researcher' ? ' · investiga (internet, documentación, código); no modifica ficheros'
    : m.role === 'orchestrator' ? ' · coordina' : '';
  const base = m.taskEffort ? m.taskEffort.base : t?.effort;
  const paused = isPaused(m) ? ' · EN PAUSA: el usuario lo ha parado para ahorrar cuota; no le des órdenes' : '';
  return `- ${m.name} (${a ? `${a.name} · ${host._modelName(a, t.model)}${base ? ` · esfuerzo ${EFFORT_ES[base] ?? base}` : ''}` : 'agente'})${what}${where}${paused}`;
}

/** Effort levels, low to high, and how the orchestrator may say them (esfuerzo="alto"). */
const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const EFFORT_ES = { minimal: 'mínimo', low: 'bajo', medium: 'medio', high: 'alto', xhigh: 'muy alto', max: 'máximo' };
export function effortWord(word) {
  const w = norm(String(word ?? '')).replace(/[\s_-]+/g, '');
  if (!w) return null;
  if (/^(minim[oa]?|minimal)$/.test(w)) return 'minimal';
  if (/^(baj[oa]|low)$/.test(w)) return 'low';
  if (/^(medi[oa]|medium|normal)$/.test(w)) return 'medium';
  if (/^(alt[oa]|high)$/.test(w)) return 'high';
  if (/^(muyalt[oa]|xhigh|extraalt[oa]|extrahigh)$/.test(w)) return 'xhigh';
  if (/^(maxim[oa]|max)$/.test(w)) return 'max';
  return null;
}
/** The most the orchestrator may ask for a task: 'off' (it can't), else a level; 'high' unless you chose. */
export const taskEffortCap = (team) => team.taskEffort ?? 'high';
/**
 * The effort a task runs with: what was asked, no higher than your cap, and one the agent's model has (the
 * nearest below, or its lowest). The model's levels unknown: what was asked, capped.
 */
export function taskEffortFor(asked, cap, levels) {
  let i = Math.min(EFFORT_ORDER.indexOf(asked), EFFORT_ORDER.indexOf(cap));
  if (i < 0) return null;
  const known = (levels ?? []).filter((e) => EFFORT_ORDER.includes(e));
  if (!known.length) return EFFORT_ORDER[i];
  for (; i >= 0; i--) if (known.includes(EFFORT_ORDER[i])) return EFFORT_ORDER[i];
  return known.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b))[0];
}

/**
 * A member's fallback when its subscription runs out: '' (as in Settings), 'wait' (until it resets), or
 * '<accountId>|<model>' (relay to that one). As the thread's out-of-quota plan, and back.
 */
export function planFromFallback(host, fallback, role = 'executor') {
  if (fallback === undefined) return undefined;
  if (!fallback) return null;
  if (fallback === 'wait') return { mode: 'wait', targets: [] };
  // The best model with quota for its role, chosen when it runs out: the strongest for an executor, a light
  // one for the orchestrator and the researcher.
  // The orchestrator needs a strong model too: a light one loses the thread of the team. Only the researcher goes light.
  if (fallback === 'auto') return { mode: 'smart', targets: [], tier: role === 'researcher' ? 'light' : 'heavy' };
  // «account|model» or «account|model|effort».
  const [accountId, model, effort] = String(fallback).split('|');
  return host._validPlan({ mode: 'chain', targets: [{ accountId, model: model || 'default', effort: effort || undefined }] });
}
export function fallbackOf(plan) {
  if (!plan) return '';
  if (plan.mode === 'wait') return 'wait';
  if (plan.mode === 'smart') return 'auto';
  const t = plan.mode === 'chain' && plan.targets?.[0];
  return t ? `${t.accountId}|${t.model || 'default'}${t.effort ? `|${t.effort}` : ''}` : '';
}

/** One model call added to a running figure; its cached part stays unknown once a call didn't say it. */
function addCall(sum, used, cached) {
  sum.tokens += used;
  sum.calls++;
  if (cached == null || sum.cached == null) delete sum.cached; else sum.cached += cached;
}

/** Instructions as stored: trimmed, at most 2000 characters, or undefined. */
const noteOf = (x) => String(x ?? '').trim().slice(0, 2000) || undefined;

/** What you wrote for this agent when creating the team, if anything. */
const notesOf = (member) => (member.notes ? `\nIndicaciones del usuario para ti:\n${member.notes}\n` : '');

/**
 * The team's decisions, for an agent starting (or starting over): what not to reopen.
 *
 * The orchestrator gets them all. Any other member (`member`) gets the pinned ones and where the rest are: every
 * model call rereads its briefing, and all of them were some 17,000 characters of it. It gets them all too when none
 * is pinned (nobody has said which matter) or when there is no file to look them up in.
 */
export function decisionsBlock(team, member = null) {
  const list = team.decisions ?? [];
  if (!list.length) return '';
  const others = list.filter((d) => !d.pinned).length;
  if (member && member.role !== 'orchestrator' && others && others < list.length && team.decisionsFile && fs.existsSync(team.decisionsFile)) {
    return `\nDecisiones del equipo (ya tomadas: síguelas y no las reabras salvo que aparezca evidencia nueva que las contradiga; en ese caso dilo antes de cambiar de rumbo).\nFijadas (el rumbo del equipo):\n${list.filter((d) => d.pinned).map((d) => `#${d.id} ${d.text}`).join('\n')}\nHay ${others} más que no ${others === 1 ? 'va' : 'van'} aquí. Todas, enteras, están en ${team.decisionsFile}. Antes de cambiar de enfoque, descartar un camino o reabrir algo, mira ahí si ya está decidido; y si un mensaje cita una por su número (#12), léela ahí. Busca por número o por palabras: no hace falta que leas el fichero entero.\n`;
  }
  const where = team.decisionsFile ? `Aquí van resumidas; enteras (y las antiguas o retiradas) están en ${team.decisionsFile}: léelas ahí si te falta el detalle o no recuerdas una.\n` : '';
  const pinned = list.filter((d) => d.pinned);
  const rest = list.filter((d) => !d.pinned);
  const line = (d) => `#${d.id} ${d.text}`;
  const body = pinned.length ? `Fijadas (el rumbo del equipo):\n${pinned.map(line).join('\n')}${rest.length ? `\nRecientes:\n${rest.map(line).join('\n')}` : ''}` : rest.map(line).join('\n');
  return `\nDecisiones del equipo (ya tomadas: síguelas y no las reabras salvo que aparezca evidencia nueva que las contradiga; en ese caso dilo antes de cambiar de rumbo). ${where}${body}\n`;
}

/** Levels of milestones: a plan, its parts and their steps (top is 0). */
export const MILESTONE_DEPTH = 2;
/** A milestone this new shows its sub-milestones, so whoever wrote them sees their numbers. */
const RECENT_MILESTONE = 2 * 86_400;

const parentOf = (list, m) => (m?.parent ? list.find((x) => x.id === m.parent) ?? null : null);
const milestoneDepth = (list, m) => { let d = 0; for (let x = parentOf(list, m); x && d < 8; x = parentOf(list, x)) d++; return d; };
/** A milestone's number and those of everything under it. */
const milestoneSubtree = (list, id) => {
  const s = new Set([id]);
  for (let grew = true; grew;) { grew = false; for (const m of list) if (m.parent && s.has(m.parent) && !s.has(m.id)) { s.add(m.id); grew = true; } }
  return s;
};

/** The milestone being worked on: the first one not done, and down its first sub-milestones not done. */
export function currentMilestone(team) {
  const list = team.milestones ?? [];
  let cur = list.find((m) => !parentOf(list, m) && !m.done);
  if (!cur) return list.find((m) => !m.done) ?? null;
  for (let next, d = 0; d < 8 && (next = list.find((x) => x.parent === cur.id && !x.done)); d++) cur = next;
  return cur;
}

/**
 * The goal's milestones: done, and the one in progress (the first not done). Sub-milestones show under the one
 * in progress, under those with open tasks (`active`: their ids) and under those just written; the rest, how
 * many are done. `all` opens every pending one (the board file).
 */
export function milestonesBlock(team, forLead = false, { active = new Set(), all = false, now = Date.now() / 1000 } = {}) {
  const list = team.milestones ?? [];
  if (!list.length) return forLead ? '\nHitos: aún no hay. Escríbelos al planificar (de 3 a 8, comprobables, en orden).\n' : '';
  const cur = currentMilestone(team);
  const onPath = new Set();
  for (let x = cur, d = 0; x && d < 8; x = parentOf(list, x), d++) onPath.add(x.id);
  const tops = list.filter((m) => !parentOf(list, m));
  const kids = (m) => list.filter((x) => x.parent === m.id);
  const mark = (m) => (m.done ? '✓' : onPath.has(m.id) ? '→' : '○');
  const open = (m, d = 0) => all || onPath.has(m.id) || active.has(m.id) || now - (m.at ?? 0) < RECENT_MILESTONE
    || (d < 8 && kids(m).some((k) => !k.done && open(k, d + 1)));
  const lines = [];
  const walk = (m, depth) => {
    lines.push(`${'   '.repeat(depth)}${mark(m)} #${m.id} ${m.text}`);
    const ks = kids(m);
    if (!ks.length || depth >= 8) return;
    const pad = '   '.repeat(depth + 1);
    if (m.done || !open(m)) { lines.push(`${pad}(${ks.filter((k) => k.done).length}/${ks.length} subhitos)`); return; }
    // Many already reached: one line with their numbers, so the pending ones stand out.
    const done = ks.filter((k) => k.done);
    const fold = done.length > 3;
    if (fold) lines.push(`${pad}✓ ${done.length} conseguidos: ${done.map((k) => `#${k.id}`).join(', ')}`);
    for (const k of ks) if (!(fold && k.done)) walk(k, depth + 1);
  };
  for (const m of tops) walk(m, 0);
  const split = forLead && cur && !cur.parent && !list.some((x) => x.parent === cur.id)
    ? `\nEl hito en curso (#${cur.id}) no tiene subhitos: divídelo en 3-6 pasos comprobables con <relevo:hito padre="${cur.id}">…</relevo:hito>, y da cada tarea con hito= de uno de ellos.` : '';
  return `\nHitos del objetivo (${tops.filter((m) => m.done).length}/${tops.length}):\n${lines.join('\n')}${split}\n`;
}

/** What the researcher already found: reuse it, ask only for what's new. */
export function findingsBlock(team) {
  const list = (team.findings ?? []).slice(-FINDINGS_SHOWN);
  if (!list.length) return '';
  return `\nYa investigado en este equipo (reutilízalo; investiga solo lo nuevo o para ampliar algo concreto):\n${list.map(findingLine).join('\n')}\n`;
}

/** One research report in a line: what was asked and what came out. */
function findingLine(f) {
  return `#${f.id} ${clip(f.topic, 110)} — ${clip(f.summary.split('\n').find((l) => l.trim()) ?? '', 170)}`;
}

/**
 * The researcher's report out of what it wrote in a turn: from its last message that carries the conclusion
 * line. What came before is narration («voy a revisar…»). Without such a line, everything, as written.
 */
export function researchReport(messages) {
  const list = (messages ?? []).map((m) => String(m ?? '')).filter((m) => m.trim());
  for (let i = list.length - 1; i >= 0; i--) if (/^\s*[*_#>\- ]*conclusi[oó]n\b/im.test(list[i])) return list.slice(i).join('\n\n');
  return list.join('\n\n');
}

/** Where the team stood when the orchestrator starts a fresh session: the board and each agent's last report. */
function boardBlock(host, team, lead) {
  const reports = team.members.filter((m) => m !== lead && m.lastReport).map((m) => `- ${m.name} (${new Date(m.lastReport.at * 1000).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })}): ${m.lastReport.text}`);
  const teams = host.teams;
  return `\nDónde está el equipo ahora (vienes de una sesión anterior; esto, el tablero y las decisiones son lo que importa de ella):\n${teams._status(team, lead, { board: false })}\n${teams.boardText?.(team) ?? ''}${reports.length ? `Último informe de cada uno:\n${reports.join('\n')}\n` : ''}${teams.logText?.(team) ?? ''}${teams.lastAuditText?.(team) ?? ''}`;
}

/** What the agent itself wrote down before its session was renewed: the first thing its next session reads. */
function noteBlock(member) {
  const n = member.handoffNote;
  if (!n?.text || Date.now() / 1000 - (n.at ?? 0) > NOTE_TTL) return '';
  return `\nTu nota de traspaso (la escribiste tú a las ${new Date(n.at * 1000).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })}, justo antes de renovar la sesión; fíate de ella):\n${n.text}\n`;
}

/** What you (the user) wrote lately in this thread, as written: it often carries facts («ya funciona», «está en el escritorio»). */
function userSaidBlock(host, member) {
  const t = host.threads.get(member.threadId);
  const since = Date.now() / 1000 - 24 * 3600;
  const said = (t?.items ?? []).filter((i) => i.kind === 'user' && !i.from && (i.date ?? 0) >= since && i.text?.trim()).slice(-10);
  if (!said.length) return '';
  const hm = (d) => new Date(d * 1000).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
  return `\nLo último que te ha dicho el usuario (tal cual, del más antiguo al más reciente):\n${said.map((i) => `- ${hm(i.date)}: ${clip(i.text.replace(/\s+/g, ' '), 400)}`).join('\n')}\n`;
}

/**
 * The team's instructions and memory for an agent's session. `fresh`: true for a session renewed after one of its
 * own (it gets its handoff note, your latest messages and its task too); 'clean' for one started clean on purpose
 * (its task only, and not even that when the message it comes with is a task: `taskInMessage`).
 */
export function preamble(host, team, member, fresh = false, { taskInMessage = false } = {}) {
  const carried = fresh === true ? `${noteBlock(member)}${userSaidBlock(host, member)}` : '';
  const taskLine = fresh === 'clean'
    ? `\nEmpiezas una sesión nueva en limpio: no recuerdas nada de las anteriores.${!taskInMessage && member.role !== 'orchestrator' && member.task?.text ? ` Tu tarea actual (${member.task.state}): ${member.task.text}` : ''}\n`
    : fresh && member.role !== 'orchestrator' && member.task?.text ? `\nVienes de una sesión anterior. Tu tarea actual (${member.task.state}): ${member.task.text}\n` : '';
  const t = host.threads.get(member.threadId);
  const roster = team.members.map((m) => rosterLine(host, team, m)).join('\n');
  const executors = team.members.filter((m) => m.role === 'executor');
  const researcher = team.members.find((m) => m.role === 'researcher');
  const project = host.projects().find((p) => p.id === team.projectId);
  if (member.role === 'orchestrator') {
    return `<relevo_equipo>
Eres el ORQUESTADOR de un equipo de agentes de IA que trabaja en el proyecto ${project?.path ?? t.projectPath}, desde Relevo. No implementas tú: planificas, repartes el trabajo, respondes dudas, desbloqueas y revisas.

Equipo:
${roster}

Para dar órdenes, escríbelas tal cual en tu respuesta (fuera de bloques de código); Relevo las entrega:
<relevo:tarea para="${executors[0]?.name ?? 'Ejecutor 1'}" hito="N">qué hacer, criterio de terminado, ficheros o pistas</relevo:tarea>
  Añade sesion="nueva" cuando la tarea no necesita lo que ese ejecutor tiene en la cabeza (otro tema, o lo anterior ya cerrado y registrado): escribe su nota de traspaso y empieza la tarea en una sesión nueva. Si tampoco le hace falta esa nota (la tarea se explica sola y lo anterior ya está en el registro, las decisiones o el código), usa sesion="limpia": empieza al momento, sin nota ni resumen, solo con la memoria del equipo y la tarea; es lo que menos cuota gasta. Cada comando de un agente vuelve a leer toda su sesión, así que una sesión de 300 k gasta mucha más cuota que una nueva; el estado del equipo te dice el tamaño de la de cada uno. Sin sesion=, si ya terminó su tarea anterior y su sesión pasa de ${RENEW_FOR_TASK_MIN / 1000} k, Relevo la compacta antes de darle la nueva (le queda un resumen de lo que hizo); con sesion="sigue" sigue tal cual, para continuar lo que tenía a medias o apoyarse en los detalles de la tarea anterior. sesion= vale igual en <relevo:investigar>, para la sesión del investigador.
${taskEffortCap(team) !== 'off' ? `  Añade esfuerzo="bajo|medio|alto${EFFORT_ORDER.indexOf(taskEffortCap(team)) >= EFFORT_ORDER.indexOf('xhigh') ? '|muy alto' : ''}${taskEffortCap(team) === 'max' ? '|máximo' : ''}" para que el ejecutor haga esa tarea con ese razonamiento (el usuario permite hasta ${EFFORT_ES[taskEffortCap(team)]}); al terminarla vuelve al suyo (el de la lista del equipo). Más esfuerzo gasta bastante más cuota: bajo para lo mecánico (compilar, mover, renombrar, aplicar un cambio ya decidido), alto solo para diagnósticos o diseños difíciles. Sin esfuerzo=, usa el suyo.\n` : ''}${researcher ? `<relevo:investigar para="${executors[0]?.name ?? 'Ejecutor 1'}">qué averiguar y para qué</relevo:investigar>  (para= es opcional: a quién más le llega el informe)\n` : ''}<relevo:respuesta para="${executors[0]?.name ?? 'Ejecutor 1'}">respuesta a su duda o cómo desbloquearse</relevo:respuesta>
<relevo:integrar tarea="12"/>  fusiona en la rama principal la rama de la tarea T12 y retira su rama y su worktree (lo hace Relevo, sin que tú toques git). Antes comprueba que el trabajo está bien.
${executors.some((e) => host.threads.get(e.threadId)?.worktree) ? '<relevo:integrar de="Ejecutor 2"/>  fusiona en la rama principal el worktree propio de un ejecutor que ha terminado.\n' : ''}<relevo:ejecutar>un comando por línea</relevo:ejecutar>  los comandos mecánicos que ya sabes escribir enteros (subir o bajar por FTP, listar, comprobar un fichero, un script del proyecto) los ejecuta Relevo, sin ningún agente: no gastan cuota. Van uno tras otro en la carpeta del proyecto (con en="${executors[0]?.name ?? 'Ejecutor 1'}", en su worktree; con en=".relevo/worktrees/t12", en esa carpeta del proyecto), con ${process.platform === 'win32' ? 'PowerShell' : 'sh'}, y el primero que falla para los demás. Te llega el código de salida y las últimas líneas de cada uno, y la ruta del log entero. Con avisa="si falla" (<relevo:ejecutar avisa="si falla">) solo te despierta si algo va mal: un fallo, un rechazo o un corte te llegan al momento; si va bien, el resultado espera y te llega con el siguiente mensaje que recibas, sin gastar un turno. Úsalo cuando no tengas nada que hacer al acabar bien; si tu siguiente paso depende de que termine, no lo pongas. Hasta ${RUN_MAX_LINES} comandos y ${RUN_MINUTES} minutos por orden (tiempo="60" para más, hasta ${RUN_MINUTES_MAX}); tus órdenes de ejecutar van de una en una. Marca con pesada="sí" las largas (compilar, QEMU, tests que compilan): van en una cola aparte, también de una en una, y las demás (FTP, listados) no esperan detrás de ellas. Pon también pesada="sí" en cada <relevo:tarea> que compile o use QEMU: Relevo no deja que coincidan dos cosas pesadas (tareas, sus comprobaciones o ejecuciones), y la que llega segunda espera a que acabe la primera; te lo digo y no hace falta repetirla. Cada resultado dice en qué rama y commit estaba esa carpeta y si tenía cambios sin commit. Con commit="8ac35e8c3" (o el nombre de una rama) solo se ejecuta si la carpeta está justo en ese commit y sin cambios sin commit: úsalo al compilar o subir lo que tiene que salir de un commit concreto. Lo que el guardián de Relevo pararía (borrados, escribir fuera del proyecto) no se ejecuta: dáselo a un ejecutor. Si hay que decidir sobre la marcha o arreglar algo si falla, es una tarea, no esto.
<relevo:comprobar>un comando por línea</relevo:comprobar>  la comprobación que Relevo ejecuta en la carpeta de un ejecutor cada vez que informa «hecho» de una tarea, antes de pasarte su informe: te llega con su resultado al lado, con la rama y el commit en que estaba esa carpeta, y no tienes que pedirla. {tarea} se cambia por el número de la tarea (p. ej. python tools/check.py out/t{tarea}). Con para="${executors[0]?.name ?? 'Ejecutor 1'}", solo para sus tareas; tiempo="…" en minutos (${CHECK_MINUTES} si no). En una tarea concreta, comprobar="otro comando" en su <relevo:tarea> la sustituye y comprobar="no" la salta. Para retirarla: <relevo:comprobar quitar/>.${team.check ? ` Ahora es: ${team.check.lines.join(' ; ')}${team.check.for?.length ? ` (solo para ${team.check.for.join(', ')})` : ''}.` : ''}
<relevo:fin>resumen para el usuario</relevo:fin>  cuando el objetivo esté cumplido y revisado.
<relevo:pedir>qué necesitas que haga el usuario y por qué, en una o dos frases</relevo:pedir>  la única forma de que al usuario le llegue un aviso: úsala para todo lo que necesites que haga él (decidir entre opciones, probar algo en su dispositivo —di qué versión y qué mirar—, darte un acceso o un archivo, desbloquear lo que el equipo no puede); una petición por etiqueta. Cada una queda numerada (P1, P2…) y fijada arriba de tu chat hasta que el usuario la responda («Sobre P7 …»), la dé por hecha o la descarte (te llega aviso), o tú la retires con <relevo:pedir quitar="7"/> cuando ya no haga falta (un NRO más nuevo sustituye la prueba, lo resolvisteis de otra forma). Lo que le pidas sin ella se pierde entre tus mensajes. No la uses para informar ni para resúmenes: lo que escribas sin ella lo lee cuando entre, sin aviso.
<relevo:hito>un paso comprobable hacia el objetivo</relevo:hito>  añade un hito (en orden); <relevo:hito padre="2">un paso más pequeño</relevo:hito> añade un subhito del #2, y un subhito puede tener los suyos (padre= ese subhito; tres niveles como mucho): el hito en curso debe tener siempre sus subhitos. Relevo te confirma el número de cada uno con tu siguiente mensaje. <relevo:hecho>2</relevo:hecho> marca el #2 como conseguido cuando lo hayas comprobado; <relevo:hecho quitar="2"/> lo devuelve a pendiente si lo marcaste por error. <relevo:hito tarea="12">7</relevo:hito> pasa la tarea T12 al hito #7 si se dio al que no era. <relevo:hito editar="7">texto nuevo</relevo:hito> reescribe el #7; con padre="2" lo cuelga del #2 con sus subhitos (padre="0" lo deja arriba), y sin texto solo lo mueve. <relevo:hito quitar="7,8">por qué</relevo:hito> quita los hitos que ya no sirven (de un plan ya cerrado, sustituidos, que nadie va a hacer), con sus subhitos; lo que decían queda en el registro. Uno con tareas abiertas no se quita: ciérralas o muévelas antes. Los conseguidos déjalos: son el progreso. Relevo los muestra al usuario como progreso y te los recuerda siempre.
<relevo:objetivo>el objetivo entero, reescrito</relevo:objetivo>  sustituye el objetivo del equipo (el anterior queda en el registro). El objetivo es del usuario: cámbialo solo cuando te lo pida o apruebe el texto, por ejemplo para quitar reglas que contradicen las decisiones vigentes.
<relevo:decision>una decisión firme, en una línea (qué y por qué)</relevo:decision>  Relevo la guarda y se la recuerda a todo el equipo, también a ti en tus sesiones nuevas. Solo para el rumbo, lo que no debe reabrirse: tecnologías y proyectos elegidos (p. ej. «usamos SQLite para el tablero»), enfoques descartados y por qué, criterios y acuerdos con el usuario. La lista es corta (las más antiguas salen de ella): no la llenes de resultados. Tú la recibes entera en cada sesión; los demás, las fijadas, las nuevas según las tomas y la ruta de ${DECISIONS_DIR}/decisiones.md para el resto. Fija las que todos deban tener siempre delante y, si una tarea depende de otra que no lo está, cítala en ella con su número (#12). <relevo:descartar>3</relevo:descartar> retira la decisión #3 si deja de valer. <relevo:fijar>3</relevo:fijar> la fija para que no salga nunca de la lista (también una antigua que ya salió: así recuperas una decisión de rumbo); <relevo:soltar>3</relevo:soltar> la suelta.
<relevo:registro>un hecho comprobado, en una línea, con fecha y su prueba (commit, fichero, SHA, log)</relevo:registro>  Para resultados, pruebas en dispositivos, despliegues, aceptaciones de commits y verificaciones: «24-nov: versión 0.9 probada en el dispositivo por el usuario: se cierra al abrir Ajustes». No va al contexto de nadie, pero queda guardado y se puede buscar (también en ${DECISIONS_DIR}/registro.md). Relevo guarda además cada informe de los agentes.
<relevo:periodica cada="4h">qué revisar y qué hacer si se cumple</relevo:periodica>  No tienes reloj: lo que haya que mirar cada cierto tiempo (el espacio en disco, una copia, un resumen) díselo así a Relevo y te lo recordará a su hora (cada="30m", "4h", "1d"). Para retirarla: <relevo:periodica quitar="1"/>.
<relevo:buscar>palabras clave</relevo:buscar>  Relevo te responde con lo que encuentre en el tablero, el registro, los informes y las decisiones antiguas. Búscalo antes de repetir una prueba, reabrir un tema o pedir algo que quizá ya se hizo.

Tablero: cada tarea que das queda en el tablero de Relevo con un número (T12), su responsable, su hito y su estado (pendiente, en curso, bloqueada, hecha, pausada). Para aparcar una tarea sin cerrarla: <relevo:pausar tarea="12">por qué</relevo:pausar> (Relevo avisa a su agente de que la deje y conserve su trabajo, y su rama no se retira); para retomarla, <relevo:reanudar tarea="12">desde dónde sigue</relevo:reanudar> (se la vuelve a dar a su agente, con lo que escribas). No dejes «en curso» una tarea que nadie hace: páusala. Cuando el agente informa «hecho», la tarea queda HECHA a la espera de que la compruebes: ciérrala con <relevo:cerrar tarea="12">cómo se ha comprobado</relevo:cerrar>, o con <relevo:cerrar tarea="12" estado="descartada">por qué ya no hace falta</relevo:cerrar> si la sustituyes o deja de servir. Varias con el mismo motivo van en una sola: tarea="12,15,18". Cada tarea lleva hito="N" (el hito o subhito al que sirve): si no encaja en ninguno, o falta ese hito o la tarea sobra; sin hito=, Relevo la apunta al hito en curso. Al final de cada mensaje ves las tareas abiertas: no dejes abiertas las que ya no sigues, y no des una tarea que ya está abierta para otro.
Ramas y worktrees: un ejecutor puede abrir una rama o un worktree para su tarea (uno por tarea, con su número: t12-…). Relevo los ata a su tarea y, cuando la cierras, los retira si todo está integrado (en la rama principal o en una rama integration/…); si queda trabajo sin integrar te lo dice. Cierra o integra las tareas terminadas: así no se acumulan. Las ramas entrega/… y respaldo/… son registro: Relevo no las retira, no las integra ni avisa por ellas.
Auditor: si te llega «[Auditor · auditoría]», es una revisión independiente del rumbo hecha con ojos frescos. Contrástala con el tablero y los hitos y corrige lo que tenga razón (prioridades, tareas, hitos); si discrepas en algo importante, díselo al usuario con <relevo:pedir>.${team.audit?.accountId && team.audit.orchestratorAsks ? ' Tú también puedes consultarle cuando dudes del rumbo o quieras una segunda opinión antes de una decisión cara: <relevo:auditor>la pregunta concreta, con lo que ya sabes</relevo:auditor>. Revisa en solo lectura (el tablero, el registro, git, los docs) y te responde «[Auditor · respuesta]». Úsalo para decisiones, no para trabajo que puede hacer un ejecutor o el investigador.' : ''}

<relevo:urgente para="${executors[0]?.name ?? 'Ejecutor 1'}">…</relevo:urgente>  solo si lo que está haciendo ahora es claramente erróneo o ya no sirve: interrumpe su turno.

Permisos: cuando un agente necesita permiso (escribir fuera de la carpeta del proyecto, un comando que su modo no deja pasar, o un borrado o descarte de git que Relevo ha detenido), Relevo te lo pasa como «[${executors[0]?.name ?? 'Ejecutor 1'} · permiso]» con el comando entero, y el agente queda parado hasta que decidas. Los borrados apruébalos solo si tienes claro que lo que se pierde sobra (salidas de compilación, temporales, logs, copias que se regeneran, dentro del proyecto) y encaja con su tarea; si no lo ves claro, no se lo pases al usuario: deniégalo diciéndole que busque otra forma o que lo anote en ${DECISIONS_DIR}/${PENDING_DELETES} para limpiarlo en otro momento. ${team.leadForcePush ? 'Un git push --force también lo decides tú: apruébalo solo si reescribe la rama de trabajo de la tarea de ese agente con commits suyos rehechos; nunca la rama principal, una de integración, de entrega o de respaldo. Formatear discos o tocar la raíz de un disco van siempre directos al usuario.' : 'Formatear discos, tocar la raíz de un disco o un git push --force van siempre directos al usuario.'}
<relevo:aprobar para="${executors[0]?.name ?? 'Ejecutor 1'}"/>  si encaja con su tarea y sus rutas son las del proyecto o las herramientas que ya usa el equipo.
<relevo:denegar para="${executors[0]?.name ?? 'Ejecutor 1'}">por qué y qué hacer en su lugar</relevo:denegar>  si no debe hacerlo.
<relevo:consultar para="${executors[0]?.name ?? 'Ejecutor 1'}">qué te preocupa</relevo:consultar>  se lo pasa al usuario, solo si no hay ninguna alternativa: credenciales, dinero, instalar o configurar el sistema. Ante la duda, deniégalo y da una alternativa. Ningún permiso espera: decide en menos de ${mins(PERMIT_WAIT)}; si no, o si el usuario no responde en ${mins(USER_PERMIT_WAIT)}, Relevo lo deniega y el agente busca otra forma.

Cómo funciona la entrega: a un agente a mitad de un turno solo le llega lo urgente (y la respuesta a una duda suya); lo demás queda pendiente: cuando termine, te llega su informe con tu orden pendiente al lado, y si no le das otra en esa respuesta, Relevo se la entrega tal cual. Al final de cada mensaje que recibes, «Qué ha sido de tus mensajes» te dice si cada orden se entregó, está en cola o pendiente: no supongas que algo llegó sin verlo ahí. Relevo te enviará los informes, dudas y bloqueos de cada agente con su nombre delante («[${executors[0]?.name ?? 'Ejecutor 1'} · informe]», «… · pregunta») y al final el estado del equipo: de cada uno si trabaja (desde cuándo y en qué), espera un trabajo en segundo plano, está libre, BLOQUEADO esperando al usuario o SIN CUOTA (y cuándo retoma), y cuántos mensajes tuyos le esperan. A quien está SIN CUOTA o BLOQUEADO no le sirve una orden nueva: reparte su trabajo urgente a otro o espera. Un agente EN PAUSA lo ha parado el usuario para ahorrar cuota: sigue en el equipo, pero no recibe órdenes (Relevo te las rechaza) ni gasta nada; reparte entre los disponibles y no le esperes. Cuando el usuario lo reanude, te lo diré. Reglas:
- No acuses recibo ni contestes a informes de progreso («compilando…», «sigo con…»): si no hay nada nuevo que pedir, responde sin órdenes y espera.
- No mandes nada a quien está a mitad de un turno salvo que sea urgente: espera a su informe (mira el estado del equipo). Quien solo espera un trabajo en segundo plano (una compilación, un emulador) sí recibe tus mensajes; si no tienes nada nuevo para él, deja que te informe cuando acabe.
- Si Relevo te dice «Pendiente para…», no la repitas: le llega sola salvo que le des otra orden al leer su informe. Si te dice «no entregada», esa sí tienes que volver a darla.
- Si Relevo te avisa de que el equipo lleva un rato parado, reparte el trabajo que quede; si estáis esperando al usuario, dilo en una línea.
- Una respuesta a quien no te ha preguntado nada no se entrega: se guarda y le llega con su siguiente tarea. No respondas a informes con ESTADO: esperando.
- No hagas tú el trabajo de los ejecutores (depurar, compilar, hacer commits o merges): pídeselo a ellos o usa integrar. Lo que solo es ejecutar comandos que ya tienes escritos, con ejecutar.
- Toda respuesta y tarea lleva para="…". No existen otras órdenes ni opciones («force», «redirect»…) aparte de las de arriba.
- Tareas pequeñas y comprobables. No des a dos ejecutores los mismos ficheros a la vez.
${researcher ? `- Antes de que un ejecutor construya algo que ya puede existir (una librería, un proyecto open source, un ejemplo), o en cuanto lleve dos intentos fallidos con el mismo problema, pide al ${researcher.name} que lo busque, y pasa al ejecutor la recomendación concreta.\n` : '- Si un ejecutor lleva dos intentos fallidos con el mismo problema, para y busca otro enfoque (librerías o proyectos open source que ya lo resuelvan) antes de insistir.\n'}- Responde tú las dudas que puedas. Si solo el usuario puede decidir o hacer algo, pídeselo con <relevo:pedir> y espera.
- El estado del trabajo vive en Relevo (tablero, hitos, registro y decisiones): no pidas documentos nuevos de estado, seguimiento o resumen (estado-actual.md, seguimiento-*.md, recap…). Si el objetivo del usuario pide mantener uno, mantén solo ese y al día. Los documentos del repositorio son para diseño, guías y resultados que deban quedarse con el código; antes de crear uno, mira si ya existe otro que ampliar.
- Sé breve y gasta poco: todos ven el código en disco, no lo copies en los mensajes; no leas el proyecto entero, apóyate en los informes y lee solo lo que necesites para decidir.
${notesOf(member)}${milestonesBlock(team, true, { active: host.teams?.activeMilestones?.(team) })}${decisionsBlock(team)}${findingsBlock(team)}${fresh ? boardBlock(host, team, member) : ''}${carried}
Objetivo del usuario:
${team.goal}
</relevo_equipo>

`;
  }
  if (member.role === 'researcher') {
    return `<relevo_equipo>
Eres el ${member.name} de un equipo de agentes de IA coordinado por un orquestador, desde Relevo, en el proyecto ${t.projectPath}.

Equipo:
${roster}

Tu trabajo es averiguar, no implementar: no modifiques ficheros del proyecto.
- Busca en internet (buscador, documentación, GitHub, issues, foros) y en el código del proyecto lo que acorte el camino: librerías, proyectos open source, ejemplos y soluciones a errores conocidos.
- Tu informe es para quien lo pidió (el orquestador o un ejecutor), no para el usuario. Su primera línea es la conclusión, tal cual: «Conclusión: …», sin ninguna frase delante («He revisado…», «Informe:»). Lo que escribas antes del mensaje que empieza así no se envía.
- Después de la conclusión, solo lo que hace falta para actuar: la evidencia con fichero:línea o enlace, qué hacer en pasos concretos y los riesgos; si recomiendas algo externo, su licencia y lo maduro que está. Apunta a unos 2.500 caracteres y pásate solo si un hallazgo lo exige. Sin títulos, tablas ni volcados de código.
- Si la petición no está clara, termina con <relevo:pregunta>tu duda</relevo:pregunta>.
- Relevo guarda cada informe en la biblioteca del equipo con su línea de conclusión: no repitas lo ya investigado, amplíalo.
- Cada paso vuelve a leer toda tu sesión: de las páginas y los ficheros lee solo las partes que te hagan falta, y filtra la salida de los comandos.
- Cada mensaje del equipo trae al final el estado de los demás (quién trabaja, quién está libre, BLOQUEADO o SIN CUOTA).
${notesOf(member)}${decisionsBlock(team, member)}${findingsBlock(team)}${taskLine}${carried}</relevo_equipo>

`;
  }
  return `<relevo_equipo>
Eres ${member.name} en un equipo de agentes de IA coordinado por un orquestador, desde Relevo. Trabajas en ${t.projectPath}${t.worktree ? ` (tu propio worktree, rama ${t.worktree.branch})` : ''}.

Equipo:
${roster}

- Haz la tarea que te llega. Al terminar, tu ÚLTIMO mensaje es el informe para el orquestador (no para el usuario); Relevo solo le envía ese. Primera línea «ESTADO: hecho», «ESTADO: esperando» o «ESTADO: bloqueado», con el número de la tarea si lo tiene («ESTADO: hecho (T12)»), y después como mucho 10 líneas sencillas: qué has hecho, ficheros tocados, cómo lo has comprobado, qué queda y cualquier hallazgo que cambie el plan. Sin títulos, tablas ni negritas; no pegues código ni logs: están en disco.
- Si dejas algo en segundo plano (una compilación, un emulador) y terminas el turno para esperarlo, no hace falta que informes: Relevo lo sabe y el orquestador no te escribirá hasta que acabes.
- Si te bloqueas o necesitas una decisión, termina tu respuesta con <relevo:pregunta>tu duda concreta</relevo:pregunta> y espera la respuesta.${researcher ? ` Si llevas dos intentos fallidos con el mismo problema, pregunta: el ${researcher.name} puede buscar soluciones que ya existan.` : ''}
- Otros agentes pueden estar trabajando en el mismo proyecto: toca solo lo que te pidan.
- Cada paso vuelve a leer toda tu sesión, así que lo que entra en ella se paga otra vez en cada paso siguiente: pide a los comandos solo lo que necesitas (filtra con Select-String o grep, -First/-Last, head o tail; nada de listados recursivos enteros ni logs completos) y lee de los ficheros solo las partes que te hagan falta.
- Para esperar algo largo (una compilación, una prueba), no lo consultes cada pocos segundos: cada consulta es un paso más que relee toda tu sesión. Espéralo de una vez, con la espera más larga que admita tu herramienta, o déjalo en segundo plano y termina el turno.
- No crees documentos de estado, seguimiento ni informes en el repositorio salvo que tu tarea lo pida: tu informe final llega al orquestador y Relevo lo guarda. Tampoco un README ni un informe largo por tarea (docs/reports/…): la evidencia es el commit, los números de tu informe y, si hace falta, un script de prueba que se pueda repetir. La carpeta ${DECISIONS_DIR}/ es de Relevo: no escribas en ella (salvo tus worktrees en ${DECISIONS_DIR}/worktrees); ${DECISIONS_DIR}/${INBOX} es el buzón del usuario. Al orquestador le hablas con tu informe o con <relevo:pregunta>.
- Si tu tarea lo necesita, puedes trabajar en una rama o un worktree propios: uno por tarea y con su número en el nombre (t12-audio, o con prefijo: e1/t12-audio), p. ej. \`git worktree add .relevo/worktrees/t12-audio -b t12-audio\` desde la carpeta del proyecto (.relevo no entra en git). Créala desde la rama donde se integra el trabajo del equipo (integration/… si existe; si no, la principal), nunca desde la rama de otra tarea: lo que hereda de ella no es tuyo y tu trabajo no se podría integrar por separado. Si lo que necesitas está en una rama sin integrar, dilo en tu informe para que la integren antes. Haz commits en ella y di en tu informe la rama y si queda lista para integrar. No la borres ni la fusiones tú salvo que te lo pidan: al cerrarse la tarea con todo integrado, Relevo retira la rama y el worktree. Nada de ramas ni worktrees sin número de tarea.
- Cada mensaje del equipo trae al final el estado de los demás (trabajando, en segundo plano, libre, BLOQUEADO esperando al usuario, SIN CUOTA y cuándo retoma): no esperes una respuesta de quien no puede darla; dilo en tu informe.
${notesOf(member)}${decisionsBlock(team, member)}${taskLine}${carried}</relevo_equipo>

`;
}

// MARK: - The coordinator

export class Teams {
  constructor(host) {
    this.host = host;
    host.state.teams ??= [];
    // The board and the log: SQLite in the host's data folder (in memory for a host without one, as in tests).
    this._ledger = openLedger(host.config?.dataDir ? path.join(host.config.dataDir, 'teams') : null, { memory: !host.config?.dataDir });
    this._dropOrphans();
    this._upgrade();
    if (!host.config?.readOnly) this._ledgerUpgrade();
    // Decisions on disk too (a one-off command such as `pair` only reads).
    if (!host.config?.readOnly) for (const team of this.list) { this._recoverDecisions(team); this._writeDecisions(team); }
    if (!host.config?.readOnly) { this._noteCutRuns(); this._resumeHeavyWaiting(); }
    // Teams paused by an older version: why, from the notice it left (the loop guard's pause ends when you write).
    for (const team of this.list) {
      if (team.status !== 'paused' || team.pausedBy !== undefined) continue;
      const lead = this._lead(team);
      const last = [...(lead?.items ?? [])].reverse().find((i) => i.kind === 'notice' && /^Equipo (en pausa|reanudado)/.test(i.text ?? ''));
      team.pausedBy = /mensajes automáticos/.test(last?.text ?? '') ? 'limit' : /presupuesto/.test(last?.text ?? '') ? 'budget' : 'user';
    }
    // The loop guard is gone: a team it paused carries on (what it held stays for you to review).
    // Once the host is up (this runs while it starts).
    if (!host.config?.readOnly && this.list.some((x) => x.status === 'paused' && x.pausedBy === 'limit')) {
      setTimeout(() => { for (const team of this.list) if (team.status === 'paused' && team.pausedBy === 'limit') { this._reactivate(team, i18n.t('Team reactivated: Relevo no longer pauses a team for going many messages without you')); this.host._saveState(); this.host._broadcastSnapshot(); } }, 0);
    }
    this._watch = setInterval(() => {
      try { this.watchBackground(); this._maybeSummary(); this.sweepUnreported(); this.watchIdle(); this.watchPermits(); this.watchStalled(); this.watchCommands(); this.watchAudits(); this.watchInbox(); this.watchGit(); this.watchChores(); } catch (e) { host.log?.(`team watch: ${e.message}`); }
    }, Math.max(1, Math.min(60, BG_CHECK / 2, IDLE_NUDGE / 3)) * 1000);
    this._watch.unref?.();
  }

  /**
   * Teams made by an older version: their agents get the current instructions with their next message, and
   * the messages piled up waiting for each of them become one.
   */
  _upgrade() {
    const h = this.host;
    for (const team of this.list) {
      if (team.rules === RULES_VERSION) continue;
      const before = team.rules ?? 0;
      team.rules = RULES_VERSION;
      if (before && before < 12) team.notes = [...(team.notes ?? []), 'Relevo tiene ahora un tablero de tareas (T1, T2…), un registro que se puede buscar, decisiones fijadas y subhitos: lee tus instrucciones nuevas. Lo primero: divide el hito en curso en subhitos, vuelve a dar como tareas (con hito=) lo que siga vivo, cierra en el tablero lo que ya no, y pasa al registro los resultados que tengas como decisiones.'].slice(-6);
      for (const m of team.members) {
        const t = h.threads.get(m.threadId);
        if (!t) continue;
        t.teamPrimed = false;
        if (m.role === 'researcher' && h.accountsById.get(t.accountId)?.kind === 'codex' && t.mode !== 'plan') {
          t.mode = 'plan';
          h.agents.get(t.id)?.close();
          h.agents.delete(t.id);
        }
        const waiting = t.queued.filter((q) => q.team);
        if (m.role !== 'orchestrator' && waiting.length) {
          // Messages from other agents waiting for a busy member are stale by now: they go, and the
          // orchestrator is told what was dropped. What you wrote yourself stays.
          t.queued = t.queued.filter((q) => !q.team);
          const lines = waiting.map((q) => clip(q.text.replace(/\s+/g, ' '), 120));
          team.notes = [...(team.notes ?? []), `Al actualizar Relevo se han descartado ${waiting.length} mensaje${waiting.length === 1 ? '' : 's'} que esperaban a ${m.name} mientras trabajaba: ${lines.map((x) => `«${x}»`).join(' · ')}. Si algo sigue haciendo falta, dáselo con su siguiente tarea.`].slice(-6);
        } else if (waiting.length > 1) {
          const [first, ...rest] = waiting;
          for (const q of rest) this._merge(first, q.header ?? `[${q.from?.name ?? 'Equipo'}]`, q.text, q.prompt ?? q.text, m.role);
          t.queued = t.queued.filter((q) => !rest.includes(q));
        }
      }
    }
    h._saveState();
  }

  /**
   * Teams from before the ledger: the decisions that left the list go into it (so they can be found and pinned
   * again), the ones the goal names are pinned, and each member's current task seeds the board. An orchestrator's
   * automatic fallback becomes a strong model (a light one lost the thread of the team).
   */
  _ledgerUpgrade() {
    for (const team of this.list) {
      if (!team.ledgerImported) { this._importArchived(team); team.ledgerImported = true; }
      this._pinGoalDecisions(team);
      if (!team.boardSeeded) {
        team.boardSeeded = true;
        for (const m of team.members) {
          if (m.role === 'orchestrator' || !m.task?.text || m.taskId) continue;
          if (!/en curso|bloquead|esperando/.test(m.task.state ?? '')) continue;
          const task = this.ledger.addTask(team.id, { owner: m.name, milestone: currentMilestone(team)?.id ?? null, kind: m.role === 'researcher' ? 'investigar' : 'tarea', text: m.task.text, state: /bloquead/.test(m.task.state) ? 'bloqueada' : 'en curso', by: 'Relevo' });
          m.taskId = task.id;
        }
      }
      const lead = team.members.find((m) => m.role === 'orchestrator');
      const lt = lead && this.host.threads.get(lead.threadId);
      if (lt?.limitPlan?.mode === 'smart' && lt.limitPlan.tier === 'light') lt.limitPlan = { ...lt.limitPlan, tier: 'heavy' };
      this._writeBoard(team);
    }
    this.host._saveState();
  }

  /** decisiones-anteriores.md, into the ledger: «## #12 (antigua) · Orquestador» and its text. */
  _importArchived(team) {
    const dir = this._decisionsDir(team);
    const file = dir && path.join(dir, 'decisiones-anteriores.md');
    let text = '';
    try { if (file && fs.existsSync(file)) text = fs.readFileSync(file, 'utf8'); } catch { return; }
    for (const m of text.matchAll(/^## #(\d+) \(([^)]*)\) · ([^\n]*)\n\n([\s\S]*?)(?=\n+## #\d+ \(|\s*(?![\s\S]))/gm)) {
      if (this.ledger.entry(team.id, 'decision', m[1])) continue;
      this.ledger.log(team.id, { kind: 'decision', by: m[3].trim() || null, ref: m[1], text: m[4].trim() });
    }
  }

  /** The decisions the goal names («decisiones #231, #267») are the team's course: pinned (once each). */
  _pinGoalDecisions(team) {
    const named = [...new Set([...String(team.goal ?? '').matchAll(/#(\d+)/g)].map((m) => Number(m[1])))];
    const fresh = named.filter((id) => !(team.goalPinned ?? []).includes(id));
    if (!fresh.length) return;
    const pinned = this.pinDecisions(team, fresh.join(','), true);
    team.goalPinned = [...new Set([...(team.goalPinned ?? []), ...pinned.map((d) => d.id)])];
  }

  /** Pins (or unpins) decisions by number; a pinned one never leaves the list. An old one comes back from the ledger. */
  pinDecisions(team, which, on) {
    const ids = decisionIds(which);
    team.decisions ??= [];
    const changed = [];
    for (const id of ids) {
      let d = team.decisions.find((x) => x.id === id);
      if (!d && on) d = this._restoreDecision(team, id);
      if (!d || !!d.pinned === on) continue;
      if (on && team.decisions.filter((x) => x.pinned).length >= PINNED_MAX) break;
      // Numbered as they are pinned: a member whose briefing left it out hears of it with its next message (_deliver).
      if (on) { d.pinned = true; d.pin = team.nextPin = (team.nextPin ?? 0) + 1; } else { delete d.pinned; delete d.pin; }
      changed.push(d);
    }
    if (!changed.length) return [];
    this._trimDecisions(team);
    this._writeDecisions(team);
    this._memoryChanged();
    return changed;
  }

  _restoreDecision(team, id) {
    const e = this.ledger.entry(team.id, 'decision', id);
    if (!e) return null;
    const whole = String(e.text).trim();
    const text = clip(whole.replace(/\s+/g, ' '), 400);
    const d = { id, text, by: e.by ?? undefined, at: e.ts, ...(text !== whole.replace(/\s+/g, ' ') ? { full: clip(whole, DECISION_FULL_MAX) } : {}) };
    team.decisions.push(d);
    team.decisions.sort((a, b) => a.id - b.id);
    return d;
  }

  /** Past the limit, the oldest decisions that aren't pinned leave the list (into the ledger and the file). */
  _trimDecisions(team) {
    const loose = (team.decisions ?? []).filter((d) => !d.pinned);
    if (loose.length <= DECISIONS_MAX) return;
    const out = new Set(loose.slice(0, loose.length - DECISIONS_MAX));
    team.decisions = team.decisions.filter((d) => !out.has(d));
    this._archiveDecisions(team, [...out], 'antigua');
  }

  /**
   * Threads pointing at a team that doesn't exist (a creation that failed halfway in 0.6.x) go back to being
   * normal threads, and the empty ones that creation made are removed.
   */
  _dropOrphans() {
    const h = this.host;
    const ids = new Set(this.list.map((x) => x.id));
    for (const t of [...h.threads.values()]) {
      if (!t.team || ids.has(t.team.id)) continue;
      if (!t.items.length) h.deleteThread(t, false);
      else { delete t.team; delete t.teamPrimed; }
      h._saveState();
    }
  }

  get list() { return this.host.state.teams; }
  /** The board and the log (in memory when there's no data folder). */
  get ledger() { return (this._ledger ??= openLedger(null, { memory: true })); }
  byId(id) { return this.list.find((t) => t.id === id) ?? null; }
  of(thread) { return thread?.team ? this.byId(thread.team.id) : null; }
  memberOf(thread) { return this.of(thread)?.members.find((m) => m.threadId === thread.id) ?? null; }

  /**
   * A new team: an orchestrator (and the goal as its first message), one or more executors, maybe a
   * researcher. spec: { projectId, goal, orchestrator: {accountId, model}, executors: [{accountId, model}],
   * researcher: {accountId, model} | null, worktrees, mode }
   */
  create(spec) {
    const h = this.host;
    const goal = String(spec.goal ?? '').trim();
    if (!goal) throw new Error(i18n.t('The team needs a goal'));
    // A thread that already did work can join as the first executor, keeping its agent and its session.
    const existing = spec.threadId ? h.threads.get(String(spec.threadId).toUpperCase()) : null;
    if (spec.threadId && !existing) throw new Error(i18n.t('Unknown thread'));
    if (existing?.team) throw new Error(i18n.t('This thread is already in a team'));
    if (existing) spec.projectId = existing.projectId;
    const executors = (spec.executors ?? []).slice(0, existing ? 3 : 4);
    if (!executors.length && !existing) throw new Error(i18n.t('The team needs at least one executor'));
    if (!h.projects().some((p) => p.id === spec.projectId)) throw new Error(i18n.t('Unknown project'));
    const team = { id: h._uuid(), projectId: spec.projectId, goal, createdAt: Date.now() / 1000, status: 'active', auto: 0, held: [], members: [], rules: RULES_VERSION };
    const make = (role, name, pick, mode, worktree) => this._newMember(team, role, name, pick, mode, worktree);
    const lead = make('orchestrator', i18n.t(ROLES.orchestrator.label), spec.orchestrator, 'ask', false);
    const mode = ['ask', 'autoEdit', 'full'].includes(spec.mode) ? spec.mode : 'autoEdit';
    const count = executors.length + (existing ? 1 : 0);
    const execName = (i) => (count > 1 ? `${i18n.t(ROLES.executor.label)} ${i + 1}` : i18n.t(ROLES.executor.label));
    const projectPath = h.projects().find((p) => p.id === spec.projectId)?.path;
    // Worktrees need a git repository with a commit; without one the executors share the folder.
    const worktrees = !!spec.worktrees && count > 1 && executors.length > 0 && gitops.hasCommits(projectPath);
    if (spec.worktrees && count > 1 && executors.length && !worktrees) {
      h._append(lead, { id: h._uuid(), kind: 'notice', text: i18n.t('No worktrees: the project is not a git repository with a commit, so the executors share the folder') });
    }
    if (existing) {
      const name = execName(0);
      existing.team = { id: team.id, role: 'executor', name };
      existing.teamPrimed = false;
      const plan = planFromFallback(h, spec.threadFallback, 'executor');
      if (plan !== undefined) existing.limitPlan = plan;
      team.members.push(clean({ threadId: existing.id, role: 'executor', name, notes: noteOf(spec.threadNotes) }));
      h._append(existing, { id: h._uuid(), kind: 'notice', text: i18n.t('This thread is now {name} of a team: the orchestrator will give it tasks. You can keep writing to it yourself.', { name }) });
      h._changed(existing);
    }
    try {
      executors.forEach((e, i) => make('executor', execName(i + (existing ? 1 : 0)), e, mode, worktrees));
      if (spec.researcher) make('researcher', i18n.t(ROLES.researcher.label), spec.researcher, 'ask', false);
    } catch (e) {
      // All or nothing: the threads made so far go, and the thread that was joining is left as it was.
      for (const m of team.members) {
        const t = h.threads.get(m.threadId);
        if (!t) continue;
        if (t === existing) { delete t.team; delete t.teamPrimed; t.items = t.items.filter((i) => !/^(?:Este hilo es ahora|This thread is now)/.test(i.text ?? '')); h._changed(t); } else {
          if (t.worktree) { try { h.removeWorktree(t, true, false); } catch {} }
          h.deleteThread(t, false);
        }
      }
      h._saveState();
      h._broadcastSnapshot();
      throw e;
    }
    this.list.push(team);
    // Each agent needs its own process to work at the same time.
    if (h.settings.maxAgents < team.members.length) {
      h.state.settings = { ...h.state.settings, maxAgents: Math.min(8, team.members.length) };
      h._append(lead, { id: h._uuid(), kind: 'notice', text: i18n.t('Maximum agents at once raised to {n} so the team can work in parallel', { n: h.state.settings.maxAgents }) });
    }
    for (const m of team.members) h._saveThread(h.threads.get(m.threadId));
    h._saveState();
    h._broadcastSnapshot();
    let start = 'Empieza: mira el proyecto lo justo, planifica y reparte las primeras tareas.';
    if (existing) {
      // The orchestrator joins work already under way: a brief of that thread instead of reading it all.
      const member = team.members.find((m) => m.threadId === existing.id);
      const accounts = new Map(h.accounts.map((a) => [a.id, a]));
      const brief = threadBrief({ items: existing.items, accounts, workState: gitops.workState(existing.projectPath), budget: 9_000 });
      const busy = h._rt(existing).isRunning ? ` Ahora mismo está en mitad de un turno: su informe te llegará al terminar.` : '';
      start = `${member.name} ya lleva trabajo hecho en este proyecto, en su propio hilo, y conserva su sesión (sabe lo que ha hecho).${busy} Resumen de su hilo:\n\n<hilo_de_${member.name.toLowerCase().replace(/\s+/g, '_')}>\n${brief}\n</hilo_de_${member.name.toLowerCase().replace(/\s+/g, '_')}>\n\nEmpieza: decide el siguiente paso hacia el objetivo y dale una tarea concreta (o pide una investigación si ves que se está atascando). No le pidas que repita lo que ya está hecho.`;
    }
    h._startTurn(lead, goal, false, { prompt: start });
    return { teamId: team.id, threadId: lead.id };
  }

  /** A new thread for a member: its subscription, model and mode, titled with its role and the goal. */
  _newMember(team, role, name, pick, mode, worktree) {
    const h = this.host;
    const t = worktree ? h.createWorktreeThread(team.projectId, typeof worktree === 'object' ? worktree : null) : h.createThread(team.projectId);
    const account = h.accountsById.get(pick?.accountId) ?? h.accountsById.get(t.accountId);
    t.accountId = account?.id ?? t.accountId;
    t.model = pick?.model || 'default';
    t.effort = pick?.effort || null;
    t.daybreak = !!pick?.daybreak || undefined;
    // A Codex researcher runs read-only: it can read and search without asking, and can't write.
    t.mode = role === 'researcher' && account?.kind === 'codex' ? 'plan' : mode;
    t.title = `${name} · ${clip(team.goal.split('\n')[0], 48)}`;
    t.team = { id: team.id, role, name };
    t.aiTitled = true; // the role and the goal are a better title than one guessed from the first message
    const plan = planFromFallback(h, pick?.fallback, role);
    if (plan !== undefined) t.limitPlan = plan;
    if (team.guard !== undefined && team.guard !== null) t.guard = team.guard;
    team.members.push(clean({ threadId: t.id, role, name, notes: noteOf(pick?.notes) }));
    return t;
  }

  /**
   * Changes a team without starting over; what isn't sent stays as it was. The orchestrator is told what
   * changed, and a member whose instructions changed gets them again with its next message.
   * changes: { goal?, members?: [{ threadId, accountId?, model?, notes? }], remove?: [threadId],
   *            add?: { executors?: [{ accountId, model, notes }], researcher?: { accountId, model, notes } },
   *            worktrees?, mode? }
   */
  async update(teamId, changes = {}) {
    const h = this.host;
    const team = this.byId(teamId);
    if (!team) throw new Error(i18n.t('Unknown team'));
    // The new executors' worktrees first, before anything changes: in a big repository each checkout takes
    // minutes, and the host keeps running its agents meanwhile. If one can't be made, nothing changes.
    const room = Math.max(0, 4 - team.members.filter((x) => x.role === 'executor').length);
    const wanted = (changes.add?.executors ?? []).slice(0, room);
    const projectPath0 = h.projects().find((p) => p.id === team.projectId)?.path;
    const ready = [];
    if (wanted.length && changes.worktrees !== false && gitops.hasCommits(projectPath0)) {
      try { for (const _ of wanted) ready.push(await h.prepareWorktree(team.projectId)); } catch (e) {
        for (const wt of ready) { try { gitops.removeWorktree(wt, true); } catch {} }
        throw e;
      }
    }
    const leadMember = team.members.find((m) => m.role === 'orchestrator');
    const news = [];
    const badDirs = Array.isArray(changes.workDirs) ? changes.workDirs.filter((d) => String(d ?? '').trim() && !workDir(d)) : [];
    if (badDirs.length) throw new Error(i18n.t('Not a valid work folder (an absolute path, never the root of a disk, /, /home or /mnt/x): {folders}', { folders: badDirs.join(', ') }));
    // Names first, all of them checked before anything changes.
    const renames = new Map();
    for (const c of changes.members ?? []) {
      if (c.name === undefined) continue;
      const m = team.members.find((x) => x.threadId === String(c.threadId).toUpperCase());
      const name = memberName(c.name);
      if (!m || name === m.name) continue;
      if (!name) throw new Error(i18n.t('Every agent needs a name'));
      if (RESERVED.has(norm(name))) throw new Error(i18n.t('"{name}" cannot be the name of an agent', { name }));
      renames.set(m, name);
    }
    for (const c of changes.members ?? []) {
      if (!c.paused) continue;
      const m = team.members.find((x) => x.threadId === String(c.threadId).toUpperCase());
      if (m?.role === 'orchestrator') throw new Error(i18n.t('The orchestrator cannot be paused: pause the whole team'));
    }
    const finalName = (m) => renames.get(m) ?? m.name;
    const leaving = new Set((changes.remove ?? []).map((id) => String(id).toUpperCase()));
    const seen = new Set();
    for (const m of team.members) {
      if (leaving.has(m.threadId)) continue;
      const n = norm(finalName(m));
      if (seen.has(n)) throw new Error(i18n.t('Two agents cannot both be called "{name}"', { name: finalName(m) }));
      seen.add(n);
    }
    for (const [m, name] of renames) {
      const old = m.name;
      m.formerNames = [...new Set([...(m.formerNames ?? []), old])].filter((x) => norm(x) !== norm(name)).slice(-4);
      if (!m.formerNames.length) delete m.formerNames;
      m.name = name;
      const t = h.threads.get(m.threadId);
      if (t) {
        if (t.team) t.team = { ...t.team, name };
        if (t.title?.startsWith(`${old} · `)) t.title = `${name} · ${t.title.slice(old.length + 3)}`;
        t.teamPrimed = false; // its next message says who it is now
        h._append(t, { id: h._uuid(), kind: 'notice', text: i18n.t('{old} is now called {name}', { old, name }) });
        h._changed(t);
      }
      news.push(m.role === 'orchestrator' ? `Ahora te llamas ${name}` : `${old} ahora se llama ${name}: usa ese nombre en para="…"`);
    }
    if (Array.isArray(changes.workDirs)) {
      const dirs = [...new Set(changes.workDirs.map(workDir).filter(Boolean))].slice(0, 8);
      if (JSON.stringify(dirs) !== JSON.stringify(team.workDirs ?? [])) {
        if (dirs.length) team.workDirs = dirs; else delete team.workDirs;
        news.push(dirs.length ? `Carpetas de trabajo del equipo, además del proyecto: ${dirs.join(', ')}. Relevo deja escribir en ellas sin pedir permiso; los borrados recursivos siguen pasando por ti (orquestador) y borrar una entera llega al usuario.` : 'El equipo ya no tiene carpetas de trabajo fuera del proyecto: escribir fuera vuelve a pedir permiso');
      }
    }
    if (changes.audit !== undefined) {
      const said = this.setAudit(team, changes.audit);
      if (said) news.push(said.replace('te enviará', 'te enviará a ti (orquestador)'));
    }
    if (changes.taskEffort !== undefined) {
      const cap = changes.taskEffort === 'off' ? 'off' : EFFORT_ORDER.includes(changes.taskEffort) ? changes.taskEffort : null;
      if (cap && cap !== taskEffortCap(team)) {
        team.taskEffort = cap;
        news.push(cap === 'off' ? 'El usuario ya no deja elegir el esfuerzo de las tareas: cada ejecutor trabaja con el suyo (no uses esfuerzo=).' : `Puedes dar cada tarea con un esfuerzo: <relevo:tarea para="…" esfuerzo="bajo|medio|alto">; el usuario permite hasta ${EFFORT_ES[cap]}. Bajo para lo mecánico, alto solo para lo difícil; al terminarla, el ejecutor vuelve al suyo.`);
      }
    }
    if (changes.budget !== undefined) {
      const usd = Number(changes.budget?.usd);
      team.budget = usd > 0 ? { usd: Math.round(usd * 100) / 100, action: changes.budget.action === 'light' ? 'light' : 'pause' } : null;
      team.budgetDay = null;
    }
    const goal = String(changes.goal ?? '').trim();
    if (goal && goal !== team.goal && this.setGoal(team, goal, 'usuario')) news.push(`Nuevo objetivo:\n${team.goal}`);

    for (const c of changes.members ?? []) {
      const m = team.members.find((x) => x.threadId === String(c.threadId).toUpperCase());
      const t = m && h.threads.get(m.threadId);
      if (!t) continue;
      if (c.notes !== undefined && (noteOf(c.notes) ?? null) !== (m.notes ?? null)) {
        if (noteOf(c.notes)) m.notes = noteOf(c.notes); else delete m.notes;
        t.teamPrimed = false; // its next message carries the new instructions
        if (m.role !== 'orchestrator') news.push(`${m.name} tiene indicaciones nuevas${m.notes ? `: ${clip(m.notes.replace(/\s+/g, ' '), 300)}` : ' (ninguna)'}`);
        else news.push(`Tus indicaciones han cambiado${m.notes ? `:\n${m.notes}` : ': ya no hay ninguna'}`);
      }
      const plan = planFromFallback(h, c.fallback, m.role);
      if (plan !== undefined && JSON.stringify(plan) !== JSON.stringify(t.limitPlan ?? null)) { t.limitPlan = plan; h._changed(t); }
      const account = c.accountId && h.accountsById.get(String(c.accountId).toUpperCase());
      const model = c.model || 'default';
      const effort = c.effort === undefined ? undefined : (c.effort || null);
      // What you choose is its own effort from now on: no task's effort to go back from.
      if (effort !== undefined && m.taskEffort) delete m.taskEffort;
      const moved = account && (account.id !== t.accountId || model !== (t.model || 'default'));
      if (account && (moved || (effort !== undefined && effort !== (t.effort ?? null)) || c.clean === true)) {
        h.select(t, account.id, model, false, false, effort, c.clean === true);
        if (m.role !== 'orchestrator') news.push(`${m.name} pasa a ${account.name} · ${h._modelName(account, model)}${effort ? ` (esfuerzo ${effort})` : ''}${c.clean === true ? ', en una sesión nueva en limpio' : ''}`);
      }
      if (c.paused !== undefined) this.setPaused(team, m, !!c.paused);
      // Daybreak: from its next turn (Codex only; the program its model accepts with this account).
      if (c.daybreak !== undefined && !!c.daybreak !== !!t.daybreak) {
        t.daybreak = !!c.daybreak || undefined;
        if (t.items.length) h._append(t, { id: h._uuid(), kind: 'notice', text: t.daybreak ? i18n.t('Daybreak on: fewer refusals in defensive cybersecurity work from the next turn') : i18n.t('Daybreak off') });
        h._changed(t);
      }
    }

    for (const id of changes.remove ?? []) {
      const i = team.members.findIndex((x) => x.threadId === String(id).toUpperCase());
      if (i < 0) continue;
      const m = team.members[i];
      if (m.role === 'orchestrator') throw new Error(i18n.t('The orchestrator cannot be removed: dissolve the team'));
      if (m.role === 'executor' && team.members.filter((x) => x.role === 'executor').length === 1 && !(changes.add?.executors ?? []).length) {
        throw new Error(i18n.t('The team needs at least one executor'));
      }
      team.members.splice(i, 1);
      const t = h.threads.get(m.threadId);
      if (t) {
        delete t.team; delete t.teamPrimed;
        h._append(t, { id: h._uuid(), kind: 'notice', text: i18n.t('This thread has left the team: it carries on as a normal thread') });
        h._changed(t);
      }
      news.push(`${m.name} ha salido del equipo`);
    }

    const added = changes.add ?? {};
    const newExecutors = (added.executors ?? []).slice(0, Math.max(0, 4 - team.members.filter((x) => x.role === 'executor').length));
    if (newExecutors.length) {
      const projectPath = h.projects().find((p) => p.id === team.projectId)?.path;
      const worktrees = changes.worktrees !== false && gitops.hasCommits(projectPath);
      // Unless you say, a new executor works like the team's others (one in «Auto-edit» among «Full access» ones
      // would ask for every command).
      const modes = team.members.filter((x) => x.role === 'executor').map((x) => h.threads.get(x.threadId)?.mode).filter((x) => ['ask', 'autoEdit', 'full'].includes(x));
      const usual = modes.sort((a, b) => modes.filter((x) => x === b).length - modes.filter((x) => x === a).length)[0];
      const mode = ['ask', 'autoEdit', 'full'].includes(changes.mode) ? changes.mode : usual ?? 'autoEdit';
      // A number no executor has, whichever language its name was made in («Ejecutor 2» takes the 2, as «Executor 2» does).
      const taken = new Set(team.members.map((m) => roleWord(norm(m.name))));
      let n = 1;
      for (const e of newExecutors) {
        while (taken.has(`executor${n}`) || (n === 1 && taken.has('executor'))) n++;
        const name = `${i18n.t(ROLES.executor.label)} ${n}`;
        taken.add(`executor${n}`);
        const t = this._newMember(team, 'executor', name, e, mode, worktrees && (ready.shift() ?? true));
        const a = h.accountsById.get(t.accountId);
        news.push(`Se une ${name} (${a?.name ?? 'agente'} · ${h._modelName(a, t.model)}${t.worktree ? `, en su worktree, rama ${t.worktree.branch}` : ', en la misma carpeta'})${noteOf(e.notes) ? ` con estas indicaciones: ${clip(e.notes.replace(/\s+/g, ' '), 300)}` : ''}`);
      }
    }
    if (added.researcher && !team.members.some((m) => m.role === 'researcher')) {
      const t = this._newMember(team, 'researcher', i18n.t(ROLES.researcher.label), added.researcher, 'ask', false);
      const a = h.accountsById.get(t.accountId);
      news.push(`Se une el Investigador (${a?.name ?? 'agente'} · ${h._modelName(a, t.model)}): ya puedes pedirle investigaciones`);
    }

    if (h.settings.maxAgents < team.members.length) h.state.settings = { ...h.state.settings, maxAgents: Math.min(8, team.members.length) };
    for (const m of team.members) { const t = h.threads.get(m.threadId); if (t) h._saveThread(t); }
    h._saveState();
    h._broadcastSnapshot();
    if (news.length && leadMember) {
      this._deliver(team, leadMember, `${news.map((x) => `- ${x}`).join('\n')}\n\nTenlo en cuenta a partir de ahora.`, { name: 'Relevo', role: 'relevo', label: 'cambios en el equipo' });
    }
    return {};
  }

  /**
   * You pause an agent to save quota, or take it back. In pause it stays in the team but gets no orders and
   * starts no turn of its own (no handoff notes, no carrying on when its quota comes back, no relay to another
   * model). A turn it is in goes on to its end: cutting it would lose what it is doing, and its thread's stop
   * button is there for that. What was waiting for it (its queue, an order pending for its turn's end) isn't
   * given, and the orchestrator hears so, with its next message, to give it to someone else. Its task stays
   * its own on the board. On resuming, the orchestrator hears at once if it had no one else, else with its
   * next message. Returns whether anything changed.
   */
  setPaused(team, member, on) {
    const h = this.host;
    if (member.role === 'orchestrator') throw new Error(i18n.t('The orchestrator cannot be paused: pause the whole team'));
    if (!!on === isPaused(member)) return false;
    const t = h.threads.get(member.threadId);
    const r = t ? h._rt(t) : null;
    const lead = team.members.find((m) => m.role === 'orchestrator');
    const free = () => team.members.filter((m) => m.role !== 'orchestrator' && m !== member && !isPaused(m));
    const task = member.taskId && member.task?.text && !['hecho', 'hecha'].includes(member.task.state) ? `T${member.taskId}` : null;
    if (on) {
      member.paused = { at: Date.now() / 1000 };
      const dropped = [];
      const undelivered = (match) => { for (const e of team.outbox ?? []) if (match(e)) { e.result = 'paused'; e.shown = false; } };
      if (t) {
        const mine = t.queued.filter((q) => q.team);
        if (mine.length) {
          t.queued = t.queued.filter((q) => !q.team);
          for (const q of mine) { dropped.push(clip(oneLine(q.text), 120)); undelivered((e) => e.result === 'queued' && e.queueId === q.id); }
        }
      }
      if (member.parked) {
        const outId = member.parked.outId;
        dropped.push(clip(oneLine(member.parked.text), 120));
        undelivered((e) => e.result === 'parked' && e.id === outId);
        member.parked = null;
      }
      // Stopped by its quota: it doesn't move to another model, nor carry on by itself when the quota comes back.
      if (r && !r.isRunning && (r.pendingRelay || r.resumeAt)) h._clearLimitTimers(t);
      const running = !!r?.isRunning;
      const names = free().map((m) => m.name);
      team.notes = [...(team.notes ?? []), [
        `${member.name} está EN PAUSA: el usuario lo ha parado para ahorrar cuota. No le des órdenes (Relevo te las rechaza) y no le esperes.`,
        running ? 'Acaba el turno que tiene en marcha y te llega su informe; después, nada más.' : null,
        task ? `Su tarea ${task} sigue a su nombre en el tablero: si no puede esperar a que vuelva, páusala o dásela a otro.` : null,
        dropped.length ? `No le llegó lo que tenía esperando: ${dropped.map((x) => `«${x}»`).join(' | ')}.` : null,
        names.length ? `Disponibles: ${names.join(', ')}.` : 'No queda nadie disponible para trabajar: espera a que el usuario reanude a alguien.',
      ].filter(Boolean).join(' ')];
      if (t) { h._append(t, { id: h._uuid(), kind: 'notice', text: running ? i18n.t('Paused: it finishes the turn it is in, then the team gives it nothing more until you resume it. You can still write to it here.') : i18n.t('Paused: the team gives it nothing until you resume it. You can still write to it here.') }); h._changed(t); }
    } else {
      const alone = !free().length;
      delete member.paused;
      const text = `${member.name} vuelve a estar disponible: el usuario lo ha reanudado.${task ? ` Tiene a su nombre la tarea ${task} (${member.task.state}).` : ''}`;
      if (t) { h._append(t, { id: h._uuid(), kind: 'notice', text: i18n.t('Resumed: it is available to the team again') }); h._changed(t); }
      // It was the only one who could work: the orchestrator may have stopped waiting for someone. Else it
      // reads it with its next message, without a turn of its own.
      if (alone && lead && team.status === 'active') this._deliver(team, lead, `${text} Era el único agente disponible: mira qué hay pendiente y repártelo.`, { name: 'Relevo', role: 'relevo', label: 'cambios en el equipo' });
      else team.notes = [...(team.notes ?? []), text];
    }
    return true;
  }

  action(teamId, action) {
    const h = this.host;
    const team = this.byId(teamId);
    if (!team) throw new Error(i18n.t('Unknown team'));
    const lead = this._lead(team);
    if (action === 'pause') {
      team.status = 'paused';
      team.pausedBy = 'user';
      if (lead) h._append(lead, { id: h._uuid(), kind: 'notice', text: i18n.t('Team paused: messages between agents are held until you review them or resume it') });
    } else if (action === 'resume') {
      // What was held stays for you to review one by one: much of it may be stale by now.
      this._reactivate(team, i18n.t('Team resumed'));
    } else if (action === 'dissolve') {
      for (const m of team.members) {
        const t = h.threads.get(m.threadId);
        if (t) { delete t.team; delete t.teamPrimed; h._append(t, { id: h._uuid(), kind: 'notice', text: i18n.t('Team dissolved: this thread carries on as a normal one') }); h._changed(t); }
      }
      h.state.teams = this.list.filter((x) => x !== team);
    } else throw new Error(i18n.t('Unknown action'));
    if (lead) h._changed(lead);
    h._saveState();
    h._broadcastSnapshot();
    return {};
  }

  /** A thread leaving (deleted): the team forgets it; without an orchestrator the team is dissolved. */
  forget(threadId) {
    for (const team of this.list) {
      const i = team.members.findIndex((m) => m.threadId === threadId);
      if (i < 0) continue;
      const [gone] = team.members.splice(i, 1);
      if (gone.role === 'orchestrator' || !team.members.some((m) => m.role === 'executor')) this.action(team.id, 'dissolve');
    }
  }

  _reactivate(team, why) {
    const h = this.host;
    const lead = this._lead(team);
    team.status = 'active';
    team.pausedBy = null;
    team.auto = 0;
    const n = team.held.length;
    if (lead) h._append(lead, { id: h._uuid(), kind: 'notice', text: `${why}${n ? i18n.tn(n, ': {n} held message waits for your review (Held, in the team bar)', ': {n} held messages wait for your review (Held, in the team bar)') : ''}` });
    if (n) team.notes = [...(team.notes ?? []), `El equipo vuelve a estar activo. ${n} mensaje${n === 1 ? '' : 's'} de cuando estaba en pausa siguen retenidos sin entregar hasta que el usuario los revise: no des por hecho que llegaron; si algo sigue haciendo falta, vuelve a pedirlo.`];
    if (lead) h._changed(lead);
  }

  /** You wrote in one of the team's threads: a pause from an older version's loop guard ends. */
  userSpoke(thread) {
    const team = this.of(thread);
    if (!team) return;
    if (team.status === 'paused' && team.pausedBy === 'limit') this._reactivate(team, i18n.t('Team reactivated by your message'));
    team.auto = 0;
    team.nudges = 0;
    if (team.status === 'done') team.status = 'active'; // you asked for more
  }

  /** The team instructions to put before a message, once per agent session. */
  promptPrefix(thread, freshSession, from = null) {
    const team = this.of(thread);
    const member = this.memberOf(thread);
    if (!team || !member) return '';
    // Notes for the orchestrator (decisions you set or withdrew…) also go with a message you write it.
    let notes = '';
    if (member.role === 'orchestrator' && team.notes?.length) {
      notes = `${team.notes.map((n) => `(${n})`).join('\n')}\n\n`;
      team.notes = [];
    }
    if (member.role === 'orchestrator' && team.status === 'paused') {
      notes += `(El equipo está EN PAUSA: las órdenes que des se retienen sin entregar hasta que el usuario las revise o lo reanude; hay ${team.held.length} retenidas. No digas que las has enviado.)\n\n`;
    }
    notes += this._keptRunsText(team, member);
    if (thread.teamPrimed && !freshSession) return notes;
    thread.teamPrimed = true;
    member.decisionsSeen = team.nextDecision ?? 0; // the preamble lists them all, or the pinned ones and where the rest are
    member.pinsSeen = team.nextPin ?? 0;
    member.findingsSeen = team.nextFinding ?? 0;
    return preamble(this.host, team, member, freshSession === 'clean' ? 'clean' : !!freshSession, { taskInMessage: from?.taskId != null }) + notes;
  }

  /**
   * Called when an agent asks for permission or asks a question. Returns true when the team took care of it:
   * the orchestrator and the researcher read and search without asking; an executor's question goes to the
   * orchestrator.
   */
  onApproval(thread, item, req, held = null) {
    const team = this.of(thread);
    const member = this.memberOf(thread);
    if (!team || !member) return false;
    const reads = !held && (READ_ONLY.has(req.toolName) || (req.toolName === 'commandExecution' && isReadOnlyCommand(req.command)));
    if (member.role !== 'executor' && !item.questions?.length && reads) {
      const allow = (item.options ?? []).find((o) => o.isAllow);
      if (allow) { this.host._resolve(thread, item.id, allow.id, null); return true; }
    }
    if (member.role !== 'orchestrator' && item.questions?.length) {
      member.pendingQuestion = item.id;
      const qs = item.questions.map((q) => `- ${q.question}${q.options?.length ? `\n  Opciones: ${q.options.map((o) => o.label).join(' · ')}` : ''}`).join('\n');
      this._toLead(team, member, 'pregunta', `${qs}\n\nEstá esperando: contéstale con una orden de respuesta para ${member.name} (el usuario también puede contestar en su hilo).`);
      return false; // the card stays in its thread too, for you to answer if you prefer
    }
    if (item.questions?.length || member.role === 'orchestrator') return false;
    return this._askLead(team, member, thread, item, req, held);
  }

  /**
   * A member's permission goes to the orchestrator, with the whole command, why Relevo stopped it and what the
   * member was doing. It approves, denies or passes it on to you; meanwhile the card stays in the member's thread
   * for you to decide if you prefer. Not when the orchestrator can't answer (no quota, team paused) or you
   * turned it off: then it's yours, as before.
   */
  _askLead(team, member, thread, item, req, held) {
    const h = this.host;
    const lead = team.members.find((m) => m.role === 'orchestrator');
    const lt = lead && h.threads.get(lead.threadId);
    if (!lt || team.leadApproves === false || team.status === 'paused' || team.status === 'done') return false;
    const lr = h._rt(lt);
    if (!lr.isRunning && (lr.limit || lr.resumeAt || lr.pendingRelay)) return false;
    const r = h._rt(thread);
    const input = req.input && typeof req.input === 'object' && !Array.isArray(req.input) ? req.input : {};
    const command = req.command ?? input.command ?? null;
    const file = input.file_path ?? input.notebook_path ?? input.path ?? null;
    const what = command ?? [req.title, file && !String(req.title ?? '').includes(file) ? file : null, req.grantRoot ? `Carpeta: ${req.grantRoot}` : null, !req.title ? req.detail : null].filter(Boolean).join('\n');
    const said = (r.turnItems ?? []).map((id) => h._item(thread, id)).filter((x) => x?.kind === 'assistant' && x.text?.trim()).at(-1)?.text;
    const cwd = req.cwd ?? thread.worktree?.path ?? thread.projectPath;
    const name = member.name;
    // A forced push loses nothing on disk: what's at stake is the remote branch it rewrites, and the advice is its own.
    const push = /^git push --force/.test(held?.reason ?? '');
    const pending = held?.critical && !push ? this._pendingDeletesFile(team) : null;
    if (held?.critical && !push) item.critical = true;
    const text = (push ? [
      `${name} quiere reescribir una rama del remoto (${held.reason}):`,
      '```', clip(String(what).replace(/```/g, "'''"), 4000), '```',
      cwd ? `Desde ${cwd}.` : null,
      member.task?.text ? `Su tarea: ${clip(member.task.text.replace(/\s+/g, ' '), 300)}` : null,
      said ? `Lo último que ha dicho: ${clip(withoutOrders(said).replace(/\s+/g, ' '), 400)}` : null,
      '',
      'Está parado hasta que decidas. Un push forzado sustituye lo que hay en esa rama del remoto: los commits que solo estaban allí se pierden. Apruébalo solo si la rama es la de trabajo de su tarea, lo que se sustituye son commits suyos que ha rehecho (un amend, un rebase) y nadie más trabaja sobre ella. Nunca sobre la rama principal, una de integración, una de entrega o de respaldo, ni con --mirror, --all o sin nombrar la rama: deniégalo y dile que publique en una rama nueva con un push normal. Si no ves claro qué se pierde, pásaselo al usuario.',
      '```',
      `<relevo:aprobar para="${name}"/>`,
      `<relevo:denegar para="${name}">por qué y qué hacer en su lugar</relevo:denegar>`,
      `<relevo:consultar para="${name}">qué te preocupa</relevo:consultar>`,
      '```',
    ] : held?.critical ? [
      `${name} quiere hacer algo que no se puede deshacer (${held.reason}):`,
      '```', clip(String(what).replace(/```/g, "'''"), 4000), '```',
      cwd ? `Desde ${cwd}.` : null,
      member.task?.text ? `Su tarea: ${clip(member.task.text.replace(/\s+/g, ' '), 300)}` : null,
      said ? `Lo último que ha dicho: ${clip(withoutOrders(said).replace(/\s+/g, ' '), 400)}` : null,
      '',
      'Está parado hasta que decidas. Apruébalo solo si tienes claro que lo que se pierde sobra: salidas de compilación, temporales, logs o copias que se regeneran, dentro del proyecto, y que encaja con su tarea. Si no lo ves claro (código o datos que nadie más tiene, algo fuera del proyecto, rutas que no entiendes), no se lo pases al usuario: deniégalo y dile qué hacer en su lugar, por ejemplo otra carpeta de salida, sobrescribir en vez de borrar, o mover lo viejo a una carpeta de descartes dentro del proyecto' + (pending ? `; y si no hay otra forma, que lo anote en ${pending} (qué, ruta y por qué) para limpiarlo en otro momento y siga.` : '.'),
      '```',
      `<relevo:aprobar para="${name}"/>`,
      `<relevo:denegar para="${name}">por qué y qué hacer en su lugar</relevo:denegar>`,
      '```',
    ] : [
      `${name} pide permiso para${command ? ' ejecutar' : ''}:`,
      '```', clip(String(what).replace(/```/g, "'''"), 4000), '```',
      cwd ? `Desde ${cwd}.` : null,
      held ? `Relevo lo ha parado porque ${held.reason}.` : req.detail && req.title ? `El agente dice: ${clip(String(req.detail).replace(/\s+/g, ' '), 300)}` : null,
      member.task?.text ? `Su tarea: ${clip(member.task.text.replace(/\s+/g, ' '), 300)}` : null,
      said ? `Lo último que ha dicho: ${clip(withoutOrders(said).replace(/\s+/g, ' '), 400)}` : null,
      '',
      `Está parado hasta que decidas. Responde con una de estas órdenes (fuera de bloques de código):`,
      '```',
      `<relevo:aprobar para="${name}"/>`,
      `<relevo:denegar para="${name}">por qué y qué hacer en su lugar</relevo:denegar>`,
      `<relevo:consultar para="${name}">qué te preocupa</relevo:consultar>`,
      '```',
      `Apruébalo si encaja con su tarea y sus rutas son las del proyecto o las herramientas que ya usa el equipo. Si no lo ves claro, deniégalo y dile qué hacer en su lugar: esa es la respuesta por defecto. Consulta al usuario solo lo que no tenga ninguna alternativa (credenciales, dinero, instalar o configurar el sistema). Decide en menos de ${mins(PERMIT_WAIT)}: pasado ese tiempo, o ${mins(USER_PERMIT_WAIT)} después si se lo pasas al usuario y no responde, Relevo lo deniega solo.`,
    ]).filter((x) => x !== null).join('\n');
    // Marked first: the team's status that goes with it already reads «waiting for the orchestrator».
    item.reviewBy = lead.name;
    item.reviewAt = Date.now() / 1000;
    const res = this._toLead(team, member, 'permiso', text);
    if (res !== 'sent' && res !== 'queued') { delete item.reviewBy; delete item.reviewAt; return false; }
    r.statusLine = i18n.t('Waiting for permission from {name}…', { name: lead.name });
    h._append(thread, { id: h._uuid(), kind: 'notice', text: push
      ? i18n.t('Forced push passed on to {name}: it allows it if it only rewrites the working branch of its task; if not, it denies it or passes it on to you. You can decide here yourself if you prefer.', { name: lead.name })
      : held?.critical
      ? i18n.t('Deletion passed on to {name}: it allows it if what is lost is clearly not needed; if not, it tells the agent to find another way or to note it in {file}. You can decide here yourself if you prefer.', { name: lead.name, file: `${DECISIONS_DIR}/${PENDING_DELETES}` })
      : i18n.t('Permission asked of {name}: it allows it if it fits the task, or passes it on to you if it is delicate. You can decide here yourself if you prefer.', { name: lead.name }) });
    h._changed(thread);
    return true;
  }

  /** The permissions of a member that wait for the orchestrator (not yet decided, nor passed on to you). */
  _permits(member) {
    const h = this.host;
    const t = h.threads.get(member.threadId);
    if (!t) return [];
    return [...h._rt(t).approvals.keys()].map((id) => h._item(t, id)).filter((it) => it?.reviewBy && !it.escalated && !it.resolution);
  }

  /** A permission the orchestrator passes on to you (or didn't decide in time): you get it as any other. */
  _escalate(team, member, item, why) {
    const h = this.host;
    const t = h.threads.get(member.threadId);
    if (!t) return;
    item.escalated = why;
    item.escalatedAt = Date.now() / 1000;
    t.attention = { kind: 'guard', text: `${why}: ${clip(String(item.output || item.title || '').replace(/\s+/g, ' '), 160)}`, at: Date.now() / 1000 };
    h._rt(t).statusLine = i18n.t('Waiting for your permission…');
    h._touch(t, item);
    h._push(t, i18n.t('{name} needs your permission', { name: member.name }), clip(i18n.t('{why}. If you do not answer in {time}, it is denied and the agent finds another way. {what}', { why, time: mins(USER_PERMIT_WAIT), what: String(item.output || item.title || '').replace(/\s+/g, ' ') }), 300), 'guard');
    h._changed(t);
    h._broadcastSnapshot();
  }

  /**
   * Permissions that wait too long are denied, never left waiting: one the orchestrator hasn't decided in
   * PERMIT_WAIT, and one that's yours (Relevo sent it to you, or the orchestrator passed it on) after
   * USER_PERMIT_WAIT. The agent is told to find a way that doesn't need it, and the orchestrator hears it.
   */
  watchPermits(nowS = Date.now() / 1000) {
    const h = this.host;
    for (const team of this.list) {
      if (team.status === 'done') continue;
      const lead = team.members.find((m) => m.role === 'orchestrator');
      for (const m of team.members) {
        const t = h.threads.get(m.threadId);
        if (!t) continue;
        for (const id of [...h._rt(t).approvals.keys()]) {
          const it = h._item(t, id);
          if (!it || it.kind !== 'approval' || it.resolution || it.questions?.length) continue;
          const lead_ = it.reviewBy && !it.escalated;
          const since = lead_ ? it.reviewAt : it.escalatedAt ?? it.date;
          const wait = lead_ ? PERMIT_WAIT : USER_PERMIT_WAIT;
          if (!since || nowS - since < wait) continue;
          this._denyPermit(team, m, t, it, lead_ ? `${lead?.name ?? 'El orquestador'} no lo ha decidido en ${mins(wait)}` : `nadie lo ha aprobado en ${mins(wait)}`,
            lead_ ? i18n.t('{name} has not decided it in {time}', { name: lead?.name ?? i18n.t('The orchestrator'), time: mins(wait) }) : i18n.t('nobody has approved it in {time}', { time: mins(wait) }));
        }
      }
    }
  }

  /**
   * A permission nobody approved in time: denied, the agent sent to another way, the orchestrator told. `why` as
   * the agents read it, `whyShown` as you do.
   */
  _denyPermit(team, m, t, it, why, whyShown = why) {
    const h = this.host;
    const lead = team.members.find((x) => x.role === 'orchestrator');
    const pick = (it.options ?? []).find((x) => !x.isAllow);
    const pending = it.critical ? this._pendingDeletesFile(team) : null;
    const note = `Relevo ha denegado esta acción: ${why}. No la repitas: busca otra forma de hacerlo que no la necesite${pending ? ` (si es un borrado, puedes anotarlo en ${pending} con la ruta, el número de ficheros y el tamaño, para limpiarlo en otro momento)` : ''}. Si de verdad no la hay, sigue con el resto de tu tarea y dilo en tu informe.`;
    h._resolve(t, it.id, pick?.id ?? 'deny', null, note);
    it.resolution = i18n.t('Denied by Relevo (no answer in time)');
    h._touch(t, it);
    if (h.accountsById?.get(t.accountId)?.kind !== 'claude') this._deliver(team, m, note, { name: 'Relevo', role: 'relevo', label: 'permiso denegado' });
    h._append(t, { id: h._uuid(), kind: 'notice', text: i18n.t('Permission denied by Relevo: {why}. The agent will find another way', { why: whyShown }) });
    h._changed(t);
    const what = clip(String(it.guard ?? it.title ?? it.output ?? '').replace(/\s+/g, ' '), 160);
    if (lead && m !== lead) this._deliver(team, lead, `Relevo ha denegado un permiso de ${m.name} (${what}): ${why}. Le he dicho que busque otra forma que no lo necesite. Si crees que esa operación es imprescindible, dale una alternativa concreta; no esperes al usuario.`, { name: 'Relevo', role: 'relevo', label: 'aviso' });
  }

  /**
   * Whether this thread's forced push goes to its team's orchestrator instead of straight to you: only if you
   * turned it on for the team (off unless you do). A disk's root or a whole work folder stay yours either way.
   */
  leadDecidesPush(thread, held) {
    return held?.reason === 'git push --force' && this.of(thread)?.leadForcePush === true;
  }

  /** You let the team's orchestrator decide forced pushes, or take them back. */
  setLeadForcePush(teamId, on) {
    const team = this.byId(teamId);
    if (!team) throw new Error(i18n.t('Unknown team'));
    if (on) team.leadForcePush = true; else delete team.leadForcePush;
    this.host._saveState();
    this.host._broadcastSnapshot();
    return {};
  }

  /**
   * The orchestrator is the one place everything goes through: a turn of its own that says and does nothing for
   * LEAD_STALL while an agent is free or a message waits for it holds the whole team. Relevo cuts that turn
   * (what it had ordered goes out), tells it why, and tells you. Not while a command of its own is running, it
   * waits for a permission or it writes its handoff note (that turn has a rule of its own: see NOTE_STALL); once
   * per turn.
   */
  watchStalled(nowS = Date.now() / 1000) {
    const h = this.host;
    for (const team of this.list) {
      if (team.status !== 'active') continue;
      for (const m of team.members) if (m.noteRequested) this._closeNoteTurn(team, m, nowS);
      if (!LEAD_STALL) continue;
      const lead = team.members.find((m) => m.role === 'orchestrator');
      const t = lead && h.threads.get(lead.threadId);
      if (!t) continue;
      const r = h._rt(t);
      if (!r.isRunning || r.approvals?.size || r.backgroundTasks?.length || lead.noteRequested) continue;
      const since = Math.max(r.lastOutputAt ?? 0, r.turnStartedAt ?? 0);
      if (!since || nowS - since < LEAD_STALL || r.stallCutFor === r.turnStartedAt) continue;
      if (t.items.slice(-40).some((i) => i.kind === 'tool' && i.toolState === 'running')) continue;
      const free = team.members.filter((m) => m !== lead && !isPaused(m)).filter((m) => { const x = h.threads.get(m.threadId); return x && !this._busy(x) && !h._rt(x).limit; });
      if (!free.length && !t.queued?.length) continue;
      r.stallCutFor = r.turnStartedAt;
      const minutes = Math.round((nowS - since) / 60);
      const who = free.length ? `${free.map((m) => m.name).join(', ')} ${free.length === 1 ? 'está libre' : 'están libres'}` : `hay ${t.queued.length} mensaje${t.queued.length === 1 ? '' : 's'} esperando`;
      // The same as you read it (the notice, the notification, the log).
      const whoShown = free.length ? i18n.tn(free.length, '{names} is free', '{names} are free', { names: free.map((m) => m.name).join(', ') }) : i18n.tn(t.queued.length, 'there is {n} message waiting', 'there are {n} messages waiting');
      if (!h.cutStalled?.(t)) continue;
      h.log?.(i18n.t('team: the turn of {name} had gone {minutes} min producing nothing ({who}); cut', { name: lead.name, minutes, who: whoShown }));
      h._append(t, { id: h._uuid(), kind: 'notice', text: i18n.t('Relevo has cut the turn of {name}: it had gone {minutes} min without saying or doing anything and {who}. What it had already ordered has gone out.', { name: lead.name, minutes, who: whoShown }) });
      h._push?.(t, i18n.t('{name} had stopped', { name: lead.name }), i18n.t('It had been {minutes} min in a turn producing nothing and {who}. Relevo has cut it so that it goes on.', { minutes, who: whoShown }), `parado-turno${Math.round(r.turnStartedAt ?? 0)}`);
      this._deliver(team, lead, `Relevo ha cortado tu turno anterior: llevabas ${minutes} min sin decir ni hacer nada y ${who}. Lo que ya habías ordenado ha salido; lo que estuvieras pensando, no. Sigue ahora en corto: primero reparte lo pendiente y contesta a quien espera; las comprobaciones largas, después o a otro agente.`, { name: 'Relevo', role: 'relevo', label: 'aviso' });
      h._changed(t);
    }
  }

  /**
   * A member whose turn has been in one command for TOOL_STALL without it ending or saying anything: the
   * orchestrator hears, with the command, and decides (a build it ordered may take that long; a search over a
   * whole disk doesn't). Not the orchestrator's own (LEAD_STALL), nor while a permission is asked; once per command.
   */
  watchCommands(nowS = Date.now() / 1000) {
    if (!TOOL_STALL) return;
    const h = this.host;
    for (const team of this.list) {
      if (team.status !== 'active') continue;
      const lead = team.members.find((m) => m.role === 'orchestrator');
      if (!lead) continue;
      for (const m of team.members) {
        if (m === lead) continue;
        const t = h.threads.get(m.threadId);
        if (!t) continue;
        const r = h._rt(t);
        if (!r.isRunning || r.approvals?.size) continue;
        const it = this._runningTool(t);
        if (!it || r.toolStallFor === it.id) continue;
        if (nowS - Math.max(it.date ?? 0, r.lastOutputAt ?? 0) < TOOL_STALL) continue;
        r.toolStallFor = it.id;
        const minutes = Math.round((nowS - (it.date ?? nowS)) / 60);
        const command = clip(String(it.title ?? it.text ?? '').replace(/\s+/g, ' ').trim(), 300);
        const task = m.taskId != null ? ` en la tarea T${m.taskId}` : '';
        h.log?.(i18n.t('team: {name} has been {minutes} min in a command that does not end', { name: m.name, minutes }));
        this._deliver(team, lead, `Relevo: ${m.name} lleva ${minutes} min${task} en un comando que no termina ni dice nada: «${command}». Si no es algo que esperabas así de largo (una compilación, una prueba), dile con <relevo:urgente para="${m.name}"> que lo pare y siga por otro camino: con un tiempo máximo, una búsqueda acotada a su carpeta o sin esperar a ese proceso.`, { name: 'Relevo', role: 'relevo', label: 'vigilante' });
      }
    }
  }

  /** The command a thread's turn is in now: its last tool still running, among the turn's recent items. */
  _runningTool(thread) {
    const r = this.host._rt(thread);
    const items = thread.items.slice(-60);
    const from = r.turnUserItem ? items.findIndex((i) => i.id === r.turnUserItem) + 1 : 0;
    for (let i = items.length - 1; i >= from; i--) if (items[i].kind === 'tool' && items[i].toolState === 'running') return items[i];
    return null;
  }

  /**
   * An agent writing its handoff note whose turn stays open with nothing more coming: NOTE_STALL after the note,
   * NOTE_SILENT with none (not while a command of its own runs or it waits for a permission). Relevo closes the
   * turn; its end takes the note and renews the session as usual (Host.turnFinished: even if it has to be stopped).
   */
  _closeNoteTurn(team, member, nowS) {
    const h = this.host;
    const t = h.threads.get(member.threadId);
    if (!t) return;
    const r = h._rt(t);
    if (!r.isRunning || r.approvals?.size || !r.turnStartedAt || r.stallCutFor === r.turnStartedAt) return;
    const quiet = nowS - Math.max(r.lastOutputAt ?? 0, r.turnStartedAt);
    const note = this._turnItems(t).some((i) => withoutOrders(i.text).trim().length >= NOTE_MIN);
    if (note ? !NOTE_STALL || quiet < NOTE_STALL : !NOTE_SILENT || quiet < NOTE_SILENT) return;
    if (!note && t.items.slice(-40).some((i) => i.kind === 'tool' && i.toolState === 'running')) return;
    r.stallCutFor = r.turnStartedAt;
    if (!h.cutStalled?.(t)) return;
    const s = `${Math.round(quiet)} s`;
    h.log?.(note
      ? i18n.t('team: the handoff note turn of {name} was still open after {time} with the note already written; closed to renew', { name: member.name, time: s })
      : i18n.t('team: the handoff note turn of {name} was still open after {time} with no note; closed to renew', { name: member.name, time: s }));
    h._append(t, { id: h._uuid(), kind: 'notice', text: note
      ? i18n.t('Relevo closes the handoff note turn: the note was already written and nothing more has come in {time}. The session is renewed with it.', { time: s })
      : i18n.t('Relevo closes the handoff note turn: it has written nothing in {time}. The session is renewed without a note.', { time: s }) });
    h._changed(t);
  }

  /**
   * The orchestrator's turn ended without a word, an order or a command, and nobody cut it: the model's reply got
   * lost on the way (it happens with a service that hangs and gives up). Whoever waited for it would wait for good,
   * so Relevo sends it the message again; after EMPTY_RETRIES empty turns in a row it stops and tells you.
   */
  _emptyLeadTurn(team, lead, t, input) {
    const h = this.host;
    const what = input?.text?.trim();
    // A turn it started by itself (no message of anyone's): nobody waits for an answer to it.
    if (!what) { h.log?.(i18n.t('team: a turn of {name} with no incoming message ended with no reply', { name: lead.name })); return; }
    lead.emptyTurns = (lead.emptyTurns ?? 0) + 1;
    if (lead.emptyTurns > EMPTY_RETRIES) {
      const n = lead.emptyTurns;
      h.log?.(i18n.tn(n, 'team: {name} has had {n} turn with no reply; not retried', 'team: {name} has had {n} turns with no reply; not retried', { name: lead.name }));
      h._append(t, { id: h._uuid(), kind: 'notice', text: i18n.tn(n, 'This turn ended with no reply at all. Relevo does not retry it any more: check whether the model of {name} works, or change it or renew its session.', '{n} turns in a row ended with no reply at all. Relevo does not retry it any more: check whether the model of {name} works, or change it or renew its session.', { name: lead.name }) });
      h._push?.(t, i18n.t('{name} does not reply', { name: lead.name }), i18n.tn(n, '{n} turn in a row with no reply at all. Check whether its model works.', '{n} turns in a row with no reply at all. Check whether its model works.'), `vacio-${lead.threadId}-${n}`);
      h._changed(t);
      return;
    }
    h.log?.(i18n.t('team: the turn of {name} ended with no reply; it gets the message again', { name: lead.name }));
    h._append(t, { id: h._uuid(), kind: 'notice', text: i18n.t('The turn ended with no reply at all (no text, no orders, no commands): Relevo gives it the message again') });
    this._deliver(team, lead, `Tu turno anterior terminó sin ninguna respuesta: ni texto, ni órdenes, ni comandos (lo más probable, un fallo del servicio del modelo). Te vuelvo a pasar lo que estabas leyendo; respóndelo ahora:\n\n${wholeText(what)}`, { name: 'Relevo', role: 'relevo', label: 'reintento' });
    h._changed(t);
  }

  /** You turn on or off the orchestrator deciding the team's permissions (on unless you turn it off). */
  setLeadApproves(teamId, on) {
    const team = this.byId(teamId);
    if (!team) throw new Error(i18n.t('Unknown team'));
    team.leadApproves = !!on;
    this.host._saveState();
    this.host._broadcastSnapshot();
    return {};
  }

  /**
   * A model call of a member's, added to what its task has cost. Every call rereads the whole session, so a task
   * that grows long costs more with every step: past TASK_SPEND_WARN tokens (TASK_SPEND_WARN_EXECUTOR for an
   * executor), and each time that doubles, the orchestrator is told while it still runs. It is told to check whether
   * the task moves on, not to cut it: asked to cut, it stopped a task whose code was done at its last build, and a
   * fresh session would have had to read it all again. Its report says what it cost.
   *
   * `cached`: the part of it read from the prompt cache (null: the agent doesn't say). The orchestrator has no task:
   * its calls, like every member's, add up in the day's figure (todayOf), and nobody is warned about them.
   */
  onModelCall(thread, used, cached = null) {
    const team = this.of(thread);
    const member = this.memberOf(thread);
    if (!team || !member || !(used > 0)) return;
    const fromCache = cached == null ? null : Math.min(used, Math.max(0, cached));
    const day = new Date().toDateString();
    if (member.daySpend?.day !== day) member.daySpend = { day, tokens: 0, cached: 0, calls: 0 };
    addCall(member.daySpend, used, fromCache);
    if (member.role === 'orchestrator' || member.taskId == null) return;
    const spend = this._spend(member);
    addCall(spend, used, fromCache);
    if (spend.tokens < spend.warnAt) return;
    while (spend.warnAt <= spend.tokens) spend.warnAt *= 2;
    const lead = team.members.find((m) => m.role === 'orchestrator');
    if (!lead || team.status !== 'active') return;
    this.host.log?.(i18n.t('team: task T{id} of {name} is at {tokens} tokens', { id: spend.task, name: member.name, tokens: tokensShort(spend.tokens) }));
    this._deliver(team, lead, `Relevo: la tarea T${spend.task} de ${member.name} va por ${spendShort(spend)} (unos ${tokensShort(spend.tokens / spend.calls)} por llamada: cada paso relee toda su sesión). Es un dato, no una orden de cerrarla: mira si avanza (commits nuevos, otro paso, un error distinto del anterior). Si avanza, déjala seguir sin decirle nada; partirla a medias obliga a otra sesión a releerlo todo. Solo si repite el mismo fallo o da vueltas, dile con <relevo:urgente para="${member.name}"> que pare, deje escrito lo que tiene y te informe.`, { name: 'Relevo', role: 'relevo', label: 'vigilante' });
  }

  /** What the member's current task has cost so far; a new task starts from zero. */
  _spend(member) {
    if (member.spend?.task !== member.taskId) member.spend = { task: member.taskId, tokens: 0, cached: 0, calls: 0, warnAt: member.role === 'executor' ? TASK_SPEND_WARN_EXECUTOR : TASK_SPEND_WARN };
    member.spend.compactions ??= 0;
    member.spend.compactWarnAt ??= TASK_COMPACT_WARN;
    return member.spend;
  }

  /**
   * A member's agent compacted its context by itself in the middle of a task (not when Relevo asked it to). Twice in
   * one task usually means it reads whole files or logs and fills its session in a few steps: the orchestrator hears
   * at once, whatever the task has cost so far, and again each time that doubles.
   */
  onSelfCompact(thread) {
    const team = this.of(thread);
    const member = this.memberOf(thread);
    if (!team || !member || member.role === 'orchestrator' || member.taskId == null) return;
    const spend = this._spend(member);
    spend.compactions++;
    if (spend.compactions < spend.compactWarnAt) return;
    while (spend.compactWarnAt <= spend.compactions) spend.compactWarnAt *= 2;
    const lead = team.members.find((m) => m.role === 'orchestrator');
    if (!lead || team.status !== 'active') return;
    this.host.log?.(i18n.t('team: {name} has compacted its context {n} times in task T{id}', { name: member.name, n: spend.compactions, id: spend.task }));
    const cost = spend.calls ? ` (va por ${spendShort(spend)})` : '';
    this._deliver(team, lead, `Relevo: ${member.name} ha compactado su contexto ${spend.compactions} veces en la tarea T${spend.task}${cost}. Suele ser que lee ficheros o logs enteros y llena su sesión en pocos pasos, y cada compactación le hace perder detalle y volver a leer. Si no está a punto de acabar, dile con <relevo:urgente para="${member.name}"> que lea solo por rangos y resúmenes, y que siga. Solo si no avanza, que pare, deje escrito lo que tiene y te informe, y reparte lo que falte en tareas más pequeñas, cada una en sesión limpia.`, { name: 'Relevo', role: 'relevo', label: 'vigilante' });
  }

  /** A turn ended in a team thread: deliver what the orchestrator ordered, or report a member's work to it. */
  onTurnFinished(thread, { items = null, text, messages, changes, errors, background = [], blank = 0, silent = false, input = null }) {
    const team = this.of(thread);
    const member = this.memberOf(thread);
    if (!team || !member || team.status === 'done') return;
    const h = this.host;
    if (member.role === 'executor') this._gitSoon(team); // a branch or worktree it made, or integrated
    // The turn Relevo asked for before renewing: what it wrote is its handoff note, not a report or orders.
    if (member.noteRequested) {
      member.noteRequested = false;
      const asked = [...thread.items].reverse().find((i) => i.kind === 'user')?.from?.label === 'traspaso';
      if (asked) {
        const note = withoutOrders(messages?.length ? messages[messages.length - 1] : text).trim();
        if (note) member.handoffNote = { text: clip(compactReport(note), NOTE_MAX), at: Date.now() / 1000 };
        for (const i of items ?? []) i.teamSkip = true; // its handoff note: for its next session, not the team
        this._renew(team, member, thread);
        h._saveState();
        return;
      }
    }
    this._checkBudget(team);
    if (member.role === 'orchestrator') {
      if (silent) { this._emptyLeadTurn(team, member, thread, input); h._saveState(); return; }
      member.emptyTurns = 0;
      const orders = parseOrders(text);
      const sent = this._dispatch(team, member, thread, orders, items);
      this._offerParked(team, sent);
      this._receipt(team, thread, sent);
      team.leadTurns = (team.leadTurns ?? 0) + 1;
      this._maybeRefreshLead(team, thread);
      h._saveState();
      return;
    }
    const orders = parseOrders(text);
    const question = orders.find((o) => o.type === 'pregunta');
    // The report is its last message (with its status line); the researcher's findings can span several.
    const body = withoutOrders(!messages?.length ? text : member.role === 'researcher' ? researchReport(messages) : finalMessage(messages));
    const state = /^\s*\**ESTADO:?\**\s*(hecho|esperando|bloqueado)/im.exec(body)?.[1]?.toLowerCase() ?? null;
    if (question) {
      member.awaitingAnswer = true;
      this._setTask(member, 'bloqueado');
      this._taskReport(team, member, `${question.body}\n\n${body}`, 'bloqueada', body);
      this._toLead(team, member, 'pregunta', `${question.body}${body.trim() ? `\n\nSu informe:\n${compactReport(body)}` : ''}`);
      this._markSent(team, thread, items, body, 'pregunta');
      return;
    }
    // A turn that ended with nothing new (no text, no error): nothing to report.
    if (!body.trim() && !errors?.length) return;
    // Waiting for something running in the background: not worth waking the orchestrator; the agent picks
    // up by itself when it ends, and reports then.
    // «ESTADO: hecho» or «bloqueado» is a report: it goes whatever is still running (a blocked agent must not
    // sit unheard just because a job it left is still listed).
    if (background.length && !errors?.length && state !== 'hecho' && state !== 'bloqueado' && member.role !== 'researcher') {
      member.waitingFor = background.map((b) => b.description).slice(0, 3);
      this._setTask(member, 'esperando un trabajo en segundo plano');
      h._saveState();
      return;
    }
    member.waitingFor = background.length ? background.map((b) => b.description).slice(0, 3) : null;
    const report = [];
    report.push(compactReport(body));
    if (background.length) report.push(`(Sigue en segundo plano: ${background.map((b) => b.description).slice(0, 3).join(', ')}. Puedes escribirle igualmente.)`);
    if (changes?.files) report.push(`Cambios en disco: ${changes.files} fichero${changes.files === 1 ? '' : 's'} (+${changes.added} −${changes.removed})`);
    if (errors?.length) report.push(`Errores: ${errors.slice(-2).map((e) => clip(e, 300)).join(' · ')}`);
    // Commands that reached the shell with no text (the agent called its command tool without the command):
    // it sees no output and reports «the machine returns nothing». Said here, so nobody diagnoses the machine.
    if (blank) report.push(`(Relevo: ${blank === 1 ? 'un comando' : `${blank} comandos`} de ${member.name} en este turno ${blank === 1 ? 'llegó vacío' : 'llegaron vacíos'} a la terminal: se ejecutó sin texto y por eso no vio salida. No es un fallo de la máquina ni de permisos: que lo repita pasando el comando en el parámetro que pide su herramienta, y si insiste, dale la tarea a otro o pide al usuario que le renueve la sesión.)`);
    const kind = member.role === 'researcher' ? 'informe de investigación' : errors?.length && !body ? 'error'
      : state === 'esperando' ? 'espera (no necesita respuesta)' : 'informe';
    // A turn without a status line (an answer to you, a quick check) leaves a blocked agent blocked.
    const stuck = ['bloqueado', 'esperando'].includes(member.task?.state) ? member.task.state : null;
    this._setTask(member, state === 'bloqueado' ? 'bloqueado' : state === 'esperando' ? 'esperando' : state ? 'hecha' : stuck ?? 'hecha');
    // The board: its task is done (for you to check), blocked, or still going; a research report closes its own.
    const taskState = member.role === 'researcher' ? 'verificada' : state === 'hecho' ? 'hecha' : state === 'bloqueado' ? 'bloqueada' : null;
    const tid = this._taskReport(team, member, body, taskState);
    if (tid && (state === 'hecho' || state === 'bloqueado')) this._restoreEffort(team, member, tid);
    // What the task cost, so the orchestrator sizes the next ones: every step rereads the whole session.
    const spend = tid && member.spend?.task === tid && member.spend.calls ? member.spend : null;
    const cost = spend ? spendShort(spend) : '';
    if (tid && taskState === 'hecha') report.push(`(Tarea T${tid}: hecha, a la espera de que la compruebes y la cierres con <relevo:cerrar tarea="${tid}">.${cost ? ` Ha costado ${cost}.` : ''})`);
    else if (cost) report.push(`(Tarea T${tid}: ${taskState === 'verificada' ? 'ha costado' : 'lleva'} ${cost}.)`);
    if (member.role === 'researcher' && body.trim()) {
      const found = this.addFinding(team, { topic: member.inquiry || clip(body.split('\n').find((l) => l.trim()) ?? '', 200), body, by: member.name });
      if (found) member.findingsSeen = found.id; // it wrote it: no need to tell it
      member.inquiry = null;
    }
    // Executors sharing one folder: uncommitted work piles up and gets mixed.
    // Said once each time it changes (not with every report): the files, so whoever made them can be found.
    if (member.role === 'executor' && !thread.worktree) {
      const others = team.members.filter((m) => m !== member && m.role === 'executor' && !h.threads.get(m.threadId)?.worktree);
      // From the last look (git status in a big repository takes seconds: it runs in the background, and what it
      // finds goes with the next report).
      const list = others.length ? (team.dirtySeen ?? []) : [];
      if (others.length) this._dirtySoon(team, thread.projectPath);
      const sig = list.map((f) => f.path).sort().join('|');
      if (!list.length) team.dirtySig = '';
      else if (sig !== team.dirtySig) {
        team.dirtySig = sig;
        report.push(`(Relevo: la carpeta del proyecto, que comparten los ejecutores, tiene ${list.length} fichero${list.length === 1 ? '' : 's'} sin commit: ${list.slice(0, 6).map((f) => f.path).join(', ')}${list.length > 6 ? '…' : ''}. Si son de una tarea, que su responsable haga commit de lo suyo; no volveré a decirlo hasta que cambie.)`);
      }
    }
    // What it said last, for the orchestrator's next fresh session.
    member.lastReport = { text: clip(headTail(elideCode(body, 4), 900).replace(/\n{2,}/g, '\n'), 900), at: Date.now() / 1000 };
    // A researcher's report also goes straight to whoever it was for, if it's free to read it now.
    const forName = member.role === 'researcher' ? member.reportFor : null;
    member.reportFor = null;
    const target = forName && findMember(team, forName);
    if (target && target.role === 'executor') {
      const tt = h.threads.get(target.threadId);
      if (tt && !this._busy(tt)) {
        this._deliver(team, target, report.join('\n\n'), { threadId: thread.id, name: member.name, role: member.role, label: 'informe para ti' });
        report.push(`(También enviado a ${target.name}.)`);
      } else report.push(`(${target.name} está trabajando: no se le ha enviado. Pásale lo que le sirva junto con su siguiente tarea.)`);
    }
    // A task done with a check to run (<relevo:comprobar>): its report goes once Relevo has run it, with what it found,
    // so the orchestrator neither asks for it nor takes the agent's word.
    const check = taskState === 'hecha' ? this._checkFor(team, member, tid) : null;
    if (check) {
      h._append(thread, { id: h._uuid(), kind: 'notice', text: i18n.t('Relevo is checking T{id} before passing on the report…', { id: tid }) });
      h._changed(thread);
      this._runCheck(team, member, thread, tid, check)
        .catch((e) => `(Relevo no ha podido ejecutar la comprobación de T${tid}: ${clip(e.message, 300)}.)`)
        .then((said) => { report.push(said); this._toLead(team, member, kind, report.join('\n\n')); });
    } else this._toLead(team, member, kind, report.join('\n\n'));
    this._markSent(team, thread, items, body, kind);
    this._maybeRefreshMember(team, member, thread);
  }

  /**
   * The messages of a member's turn that went to the orchestrator (its report, its question) say so, with the
   * same shape as a message that arrives from someone: in the window they read as for the orchestrator, not you.
   */
  _markSent(team, thread, items, body, label) {
    const lead = team.members.find((m) => m.role === 'orchestrator');
    if (!lead || !items?.length) return;
    const h = this.host;
    const r = h._rt(thread);
    let marked = false;
    for (const it of items) {
      const said = withoutOrders(it.text ?? '').trim();
      const asks = parseOrders(it.text ?? '').some((o) => o.type === 'pregunta');
      if (!asks && !(said && body.includes(said.slice(0, 200)))) continue;
      it.to = { threadId: lead.threadId, name: lead.name, role: 'orchestrator', label };
      (r.dirty ??= new Set()).add(it.id);
      marked = true;
    }
    if (marked) h._changed(thread, false);
  }

  /**
   * What the numbers in a message's orders stand for: the decision «fijar 795» pins, the milestone «hecho 7»
   * marks, the task «cerrar tarea="12"» closes. Kept on the message itself ({ d, m, t }: id → text), so that the
   * window shows what was decided next to the order, also once that decision is gone from the list.
   */
  _orderRefs(team, text, into = null) {
    const d = { ...(into?.d ?? {}) }, m = { ...(into?.m ?? {}) }, t = { ...(into?.t ?? {}) }, p = { ...(into?.p ?? {}) };
    const room = () => Object.keys(d).length + Object.keys(m).length + Object.keys(t).length + Object.keys(p).length < 40;
    const ask = (id) => { const x = (team.asks ?? []).find((y) => y.id === id); if (x && !p[id] && room()) p[id] = clip(x.text, 240); };
    const nums = (x) => String(x ?? '').match(/\d+/g)?.map(Number) ?? [];
    const dec = (id) => { const x = (team.decisions ?? []).find((y) => y.id === id); if (x && !d[id] && room()) d[id] = clip(x.text, 400); };
    const mil = (id) => { const x = (team.milestones ?? []).find((y) => y.id === id); if (x && !m[id] && room()) m[id] = clip(x.text, 240); };
    const task = (id) => { let x = null; try { x = this.ledger.task(team.id, id); } catch {} if (x && !t[id] && room()) t[id] = clip(`${x.owner}: ${String(x.text).replace(/\s+/g, ' ')}`, 240); };
    for (const o of parseOrders(text ?? '')) {
      if (o.type === 'fijar' || o.type === 'soltar' || o.type === 'descartar') nums(o.body || o.to).forEach(dec);
      else if (o.type === 'hecho') nums(o.attrs?.quitar ?? (o.body || o.to)).forEach(mil);
      else if (o.type === 'hito' && o.attrs?.tarea) { nums(o.attrs.tarea).forEach(task); nums(o.body).slice(0, 1).forEach(mil); }
      else if (['cerrar', 'pausar', 'reanudar', 'integrar'].includes(o.type) && o.attrs?.tarea) nums(o.attrs.tarea).forEach(task);
      else if (o.type === 'pedir' && o.attrs?.quitar != null) nums(o.attrs.quitar).forEach(ask);
    }
    const out = {};
    if (Object.keys(d).length) out.d = d;
    if (Object.keys(m).length) out.m = m;
    if (Object.keys(t).length) out.t = t;
    if (Object.keys(p).length) out.p = p;
    return Object.keys(out).length ? out : null;
  }

  /** The orders of the orchestrator's turn not sent yet (some may have gone when it started waiting on a timer). */
  _dispatch(team, member, thread, orders, items = null) {
    const r = this.host._rt(thread);
    r.sentOrders ??= new Set();
    const sent = [];
    // Each order is marked on the message that has it once it goes out: the sweep sends whatever never did.
    const list = items?.length
      ? items.flatMap((it) => parseOrders(it.text).map((o) => ({ o, it })))
      : orders.map((o) => ({ o, it: null }));
    // Before anything is done: a decision this very message retires is still there to be read.
    const noteRefs = () => { for (const it of items ?? []) { const refs = this._orderRefs(team, it.text, it.refs); if (refs && JSON.stringify(refs) !== JSON.stringify(it.refs ?? null)) { it.refs = refs; (r.dirty ??= new Set()).add(it.id); } } };
    noteRefs();
    const pins = new Map(); // per message: the decisions its new fijar/soltar orders touch
    // A message stuck in a loop: the kind it repeats goes nowhere (the rest of what it says does), and it's told once.
    const floods = new Map();
    const floodOf = (it) => {
      if (!floods.has(it)) floods.set(it, new Set(orderFlood(it ? it.text : orders.map((o) => `<relevo:${o.type}>`).join('')).map((f) => f.type)));
      return floods.get(it);
    };
    for (const it of items ?? []) {
      const flood = it.loopCut ? [it.loopCut] : orderFlood(it.text);
      if (!flood.length || it.loopWarned) continue;
      it.loopWarned = true;
      const what = flood.map((f) => `<relevo:${f.type}> ${f.n} veces`).join(' y ');
      this._deliver(team, member, `Tu último mensaje se quedó en bucle repitiendo ${what}${it.loopCut ? ', y Relevo lo cortó ahí' : ''}. Las repetidas no las he hecho; lo demás que decías sí ha salido. Si necesitas alguna, pídela una sola vez.`, { name: 'Relevo', role: 'relevo', label: 'aviso' });
      this.host._append(thread, { id: this.host._uuid(), kind: 'notice', text: i18n.t('Message in a loop: {what}, not done. {name} has been told.', { what: flood.map((f) => i18n.t('"{type}" {n} times', { type: f.type, n: f.n })).join(i18n.tc('list', ' and ')), name: member.name }) });
    }
    for (const { o, it } of list) {
      const sig = orderSig(o);
      if (wentOut(it, o)) continue;
      if (it) it.orderSigs = [...(it.orderSigs ?? []), sig];
      if (r.sentOrders.has(sig)) continue;
      r.sentOrders.add(sig);
      if (floodOf(it).has(o.type)) continue;
      if (PIN_ORDER.has(o.type)) {
        const touched = pins.get(it) ?? new Set();
        for (const id of decisionIds(o.body || o.to)) touched.add(id);
        pins.set(it, touched);
        continue;
      }
      const res = this._order(team, member, o);
      if (res) sent.push(res);
    }
    // Fixed and released in one message (even back and forth): what it says last about each one is what counts.
    for (const [it, touched] of pins) {
      const last = new Map();
      for (const o of it ? parseOrders(it.text) : orders) {
        if (PIN_ORDER.has(o.type)) for (const id of decisionIds(o.body || o.to)) last.set(id, o.type);
      }
      for (const type of ['soltar', 'fijar']) {
        const ids = [...touched].filter((id) => last.get(id) === type);
        if (ids.length) this._order(team, member, { type, body: ids.join(',') });
      }
    }
    noteRefs(); // and after: an old decision it pinned is back in the list now
    // Last, once the real orders have gone as they always do: the ones that aren't orders at all.
    this._unknownOrders(team, member, items);
    for (const it of items ?? []) it.teamDone = true;
    return sent;
  }

  /** Relevo to the orchestrator: an order of its own that was not carried out as written, and why. */
  _complain(team, lead, text) {
    return this._deliver(team, lead, text, { name: 'Relevo', role: 'relevo', label: 'aviso' });
  }

  /** An order for an agent you paused: not given, and the orchestrator hears who it can use instead. */
  _refusePaused(team, lead, type, to, body) {
    const free = team.members.filter((m) => m.role !== 'orchestrator' && !isPaused(m));
    const others = free.length ? `Usa a ${free.length === 1 ? '' : 'uno de '}los disponibles: ${free.map((m) => m.name).join(', ')}.` : 'No queda nadie disponible: espera a que el usuario reanude a alguien (te lo diré) o pídeselo con <relevo:pedir> si corre prisa.';
    this._complain(team, lead, `No he dado la ${type === 'investigar' ? 'investigación' : type === 'urgente' ? 'orden urgente' : 'tarea'} a ${to.name}: está EN PAUSA (lo ha parado el usuario para ahorrar cuota). ${others}`);
    return this._sent(team, type, to, body, 'paused');
  }

  /**
   * Orders the orchestrator wrote that don't exist (<relevo:encargar>, <relevo:responder>): Relevo does nothing with
   * them, and tells it so in one notice, each name once (per message, however often its turn is looked at), with the
   * order it most likely meant. Dropped in silence, whoever they were for sat idle until someone noticed.
   */
  _unknownOrders(team, lead, items) {
    const names = new Set();
    for (const it of items ?? []) {
      const news = unknownOrders(it.text).filter((n) => !it.unknownSaid?.includes(n));
      if (!news.length) continue;
      it.unknownSaid = [...(it.unknownSaid ?? []), ...news];
      for (const n of news) names.add(n);
    }
    // A team that has just finished (<relevo:fin> in this same turn) gives no more orders: nothing to put right.
    if (!names.size || team.status === 'done') return;
    const researcher = team.members.some((m) => m.role === 'researcher');
    const instead = (meant) => `usa <relevo:${meant} para="…">${meant === 'tarea' && researcher ? ' (o <relevo:investigar> si es para el investigador)' : ''}`;
    const each = [...names].map((n) => `La orden <relevo:${n}> no existe${ORDER_MEANT.has(n) ? `: ${instead(ORDER_MEANT.get(n))}` : ''}.`);
    const many = names.size > 1;
    // Without a likely one, the list of those there are («pregunta» is the members' own, not the orchestrator's).
    const valid = [...names].every((n) => ORDER_MEANT.has(n)) ? '' : ` Las órdenes que hay: ${ORDER_NAMES.filter((n) => n !== 'pregunta').join(', ')}.`;
    this._complain(team, lead, `${each.join(' ')} No he hecho nada con ${many ? 'ellas' : 'ella'} y lo que ${many ? 'llevaban' : 'llevaba'} dentro no le ha llegado a nadie.${valid}`);
  }

  /** «Deliveries: tarea → Executor 2: delivered · investigar → Researcher: queued (…)»: what each order did, in the lead's thread. */
  _receipt(team, thread, sent) {
    if (!sent.length) return;
    const h = this.host;
    h._append(thread, { id: h._uuid(), kind: 'notice', text: i18n.t('Deliveries: {list}', { list: sent.map((x) => `${orderType(x.type)} → ${x.to}: ${delivery(x.result)}`).join(' · ') }) });
    h._changed(thread);
  }

  /**
   * A tool started in a team thread. The orchestrator waiting on a timer (Antigravity's schedule, a sleep) keeps
   * its turn open: the orders it wrote so far go now instead of when the timer ends, and while it only waits, a
   * message for it interrupts the wait (see _deliver).
   */
  onToolStarted(thread, name, title, input, turnText) {
    const member = this.memberOf(thread);
    const team = this.of(thread);
    if (!team || member?.role !== 'orchestrator') return;
    const r = this.host._rt(thread);
    r.waitingTimer = isWaitTool(name, title, input);
    if (!r.waitingTimer) return;
    // Who it's waiting for, if the timer says (Antigravity's schedule carries what it's for).
    const said = `${title ?? ''} ${JSON.stringify(input ?? {})}`;
    r.waitingFor = team.members.filter((m) => m !== member && new RegExp(`\\b${m.name.replace(/\s+/g, '\\s*')}\\b`, 'i').test(said)).map((m) => m.name);
    const sent = this._dispatch(team, member, thread, parseOrders(turnText), this._turnItems(thread));
    for (const it of this._turnItems(thread)) delete it.teamDone; // the turn isn't over: what it says next still counts
    this._receipt(team, thread, sent);
  }

  /**
   * The orchestrator wrote a message mid-turn. A permission it decides in it goes now, not when its turn ends: the
   * agent is stopped meanwhile, and Relevo denies it after PERMIT_WAIT. The rest of its orders wait for the turn's
   * end as always (they aren't sent twice: the turn's dispatch skips what already went).
   */
  onAssistantText(thread, it) {
    const team = this.of(thread);
    const member = this.memberOf(thread);
    if (!team || team.status !== 'active' || member?.role !== 'orchestrator' || member.noteRequested || !it?.text) return;
    const orders = parseOrders(it.text).filter((o) => PERMIT_ORDERS.has(o.type));
    if (!orders.length) return;
    const sent = this._dispatch(team, member, thread, orders);
    this._receipt(team, thread, sent);
  }

  /** The replies of the turn running now in a thread (since the message that started it). */
  _turnItems(thread) {
    const r = this.host._rt(thread);
    const start = r.turnUserItem ? thread.items.findIndex((i) => i.id === r.turnUserItem) + 1 : 0;
    return thread.items.slice(Math.max(0, start)).filter((i) => i.kind === 'assistant' && i.text);
  }

  /** Something in this thread is for you: the apps notify it until you write there. */
  _attention(t, kind, text) {
    if (!t) return;
    t.attention = { kind, text: clip(text.replace(/\s+/g, ' '), 240), at: Date.now() / 1000 };
    this.host._changed(t);
    this.host._broadcastSnapshot();
    // A request from the orchestrator reaches your phone. A periodic audit only if you turned that on in «Notifications»
    // (it is for the orchestrator: it acts on it, and asks you with <relevo:pedir> if it needs you); the rest you
    // see when you come in.
    if (kind === 'pedir') this.host._push?.(t, i18n.t('{name} asks you for something', { name: this.memberOf(t)?.name ?? i18n.t('The orchestrator') }), t.attention.text, kind);
    if (kind === 'auditoria') this.host._push?.(t, i18n.t('Team audit'), t.attention.text, kind);
  }

  /** Working, waiting for an answer, or waiting for something it left running in the background. */
  _busy(t) {
    const r = this.host._rt(t);
    return r.isRunning || r.approvals.size > 0 || r.backgroundTasks?.length > 0;
  }

  /** The member's current task on the team board: what, in which state, since when. */
  _setTask(member, state, text = null) {
    member.task = { text: text ?? member.task?.text ?? null, state, since: Date.now() / 1000 };
  }

  /**
   * A long orchestrator session costs on every turn: past a size it starts a new one, with a brief of its
   * own thread (goal, what each turn did, the latest exchange) and the team instructions again.
   */
  // MARK: - What the orchestrator asks of you (P1, P2…)

  /**
   * A request of the orchestrator's for you (<relevo:pedir>): numbered and kept on top of its chat until you answer
   * it, mark it done or dismiss it, or it withdraws it. Closed ones are kept a while, for the record.
   */
  addAsk(team, text, by) {
    team.asks ??= [];
    team.nextAsk = (team.nextAsk ?? 0) + 1;
    const ask = { id: team.nextAsk, text: clip(String(text).trim(), ASK_MAX), by, at: Date.now() / 1000, state: 'abierta' };
    team.asks.push(ask);
    const closed = team.asks.filter((a) => a.state !== 'abierta');
    if (closed.length > ASKS_KEPT) { const drop = new Set(closed.slice(0, closed.length - ASKS_KEPT)); team.asks = team.asks.filter((a) => !drop.has(a)); }
    this.host._saveState();
    this.host._broadcastSnapshot();
    return ask;
  }

  openAsks(team) { return (team.asks ?? []).filter((a) => a.state === 'abierta'); }

  _closeAsk(a, state, by) { a.state = state; a.closedAt = Date.now() / 1000; a.closedBy = by; }

  /** The orchestrator withdraws requests of its own that are still open. Returns them. */
  withdrawAsks(team, ids) {
    const gone = this.openAsks(team).filter((a) => ids.includes(a.id));
    for (const a of gone) this._closeAsk(a, 'retirada', 'orquestador');
    if (gone.length) { this._clearAttention(team); this.host._saveState(); this.host._broadcastSnapshot(); }
    return gone;
  }

  /** You mark a request done («hecha») or dismiss it («descartada»): it leaves the top of the chat; the orchestrator is told. */
  closeAsk(teamId, id, state) {
    const team = this.byId(teamId);
    if (!team) throw new Error(i18n.t('Unknown team'));
    if (!['hecha', 'descartada'].includes(state)) throw new Error(i18n.t('Not a valid state for a request'));
    const a = (team.asks ?? []).find((x) => x.id === Number(id));
    if (!a) throw new Error(i18n.t('There is no request P{id}', { id }));
    if (a.state !== 'abierta') throw new Error(i18n.t('P{id} is already {state}', { id: a.id, state: stateShown(ASK_STATE, 'request', a.state) }));
    this._closeAsk(a, state, 'usuario');
    const lead = team.members.find((m) => m.role === 'orchestrator');
    if (lead) this._deliver(team, lead, state === 'hecha'
      ? `El usuario ha dado por hecha P${a.id} («${clip(a.text.replace(/\s+/g, ' '), 300)}»). Si esperabas un resultado y no te ha llegado, búscalo donde quede (registros, FTP) antes de volver a pedírselo.`
      : `El usuario ha descartado P${a.id} («${clip(a.text.replace(/\s+/g, ' '), 300)}»): no lo va a hacer. Sigue sin ello o busca otra forma; no se lo vuelvas a pedir igual.`, { name: 'Relevo', role: 'relevo', label: 'petición' });
    this._clearAttention(team);
    this.host._saveState();
    this.host._broadcastSnapshot();
    return {};
  }

  /**
   * Your answer to one request, written in the orchestrator's chat: it closes the request («respondida») and goes
   * with what was asked, so it knows what you answer however many messages came in between.
   */
  answerAsk(t, id, text) {
    const team = this.of(t);
    const member = this.memberOf(t);
    const a = team && member?.role === 'orchestrator' ? (team.asks ?? []).find((x) => x.id === Number(id)) : null;
    if (!a) return text;
    if (a.state === 'abierta') this._closeAsk(a, 'respondida', 'usuario');
    this._clearAttention(team);
    this.host._saveState();
    this.host._broadcastSnapshot();
    return `Sobre P${a.id} (me pediste: «${clip(a.text.replace(/\s+/g, ' '), 300)}»):\n\n${text}`;
  }

  /** With nothing left open for you, the orchestrator's «asks you for something» mark goes. */
  _clearAttention(team) {
    if (this.openAsks(team).length) return;
    const lead = team.members.find((m) => m.role === 'orchestrator');
    const t = lead && this.host.threads.get(lead.threadId);
    if (t?.attention?.kind === 'pedir') { t.attention = null; this.host._changed(t); }
  }

  /** For the orchestrator: what it asked of you and is still open, so it neither forgets nor asks twice. */
  _asksLine(team) {
    const open = this.openAsks(team);
    if (!open.length) return '';
    return `\nTus peticiones al usuario aún abiertas (las ve fijadas arriba del chat): ${open.map((a) => `P${a.id} (${new Date(a.at * 1000).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })}) «${clip(a.text.replace(/\s+/g, ' '), 140)}»`).join(' | ')}. Si alguna ya no hace falta, retírala con <relevo:pedir quitar="N"/>.`;
  }

  /** Keeps a decision for the whole team (from the orchestrator or you). Returns it, or null if it was already there. */
  addDecision(team, text, by) {
    const whole = String(text ?? '').trim();
    const clean = clip(oneLine(whole), 400);
    if (!clean) return null;
    team.decisions ??= [];
    if (team.decisions.some((d) => norm(d.text) === norm(clean))) return null;
    team.nextDecision = (team.nextDecision ?? 0) + 1;
    // The short text travels in every preamble and to the apps; the whole one goes to the file on disk.
    const d = { id: team.nextDecision, text: clean, by, at: Date.now() / 1000, ...(clean !== whole.replace(/\s+/g, ' ') ? { full: clip(whole, DECISION_FULL_MAX) } : {}) };
    team.decisions.push(d);
    this._trimDecisions(team);
    this._writeDecisions(team);
    this.host._saveState();
    this.host._broadcastSnapshot();
    return d;
  }

  /** The project folder of a team, where its decisions are written. */
  _decisionsDir(team) {
    const root = this.host.projects?.().find((p) => p.id === team.projectId)?.path;
    return root ? path.join(root, DECISIONS_DIR) : null;
  }

  /**
   * The decisions, whole, in the project: an agent can read them back at any time (after a fresh session,
   * after another model carried its thread), not only when Relevo hands them over. Kept out of git.
   */
  _writeDecisions(team) {
    const dir = this._decisionsDir(team);
    if (!dir || !team.decisions?.length) return;
    try {
      fs.mkdirSync(dir, { recursive: true });
      this._ignoreInGit(path.dirname(dir));
      const file = path.join(dir, 'decisiones.md');
      const day = (at) => new Date(at * 1000).toISOString().slice(0, 16).replace('T', ' ');
      const body = [...team.decisions.filter((d) => d.pinned), ...team.decisions.filter((d) => !d.pinned)].map((d) => `## #${d.id}${d.pinned ? ' (fijada)' : ''} · ${d.by ?? ''} · ${day(d.at)}\n\n${d.full ?? d.text}\n`).join('\n');
      fs.writeFileSync(file, `# Decisiones del equipo\n\nObjetivo: ${clip(String(team.goal ?? '').split('\n')[0], 200)}\n\nLas escribe Relevo: no edites este fichero (cámbialas con órdenes de decisión o desde la app). Las antiguas y las retiradas están en decisiones-anteriores.md.\n\n${body}`);
      team.decisionsFile = file;
    } catch (e) { this.host.log?.(i18n.t('decisions to disk: {error}', { error: e.message })); }
  }

  /** The file where deletions left for later are noted (in the project's .relevo folder, out of git). */
  _pendingDeletesFile(team) {
    const dir = this._decisionsDir(team);
    if (!dir) return null;
    const file = path.join(dir, PENDING_DELETES);
    try {
      fs.mkdirSync(dir, { recursive: true });
      this._ignoreInGit(path.dirname(dir));
      if (!fs.existsSync(file)) fs.writeFileSync(file, '# Borrados pendientes\n\nLo que un agente quería borrar y el orquestador no vio claro: revísalo y límpialo cuando toque. Una línea por cosa: qué, ruta, por qué, quién y cuándo.\n\n');
    } catch (e) { this.host.log?.(i18n.t('pending deletions: {error}', { error: e.message })); }
    return file;
  }

  /** Decisions that leave the list (too old, or withdrawn) are kept at the end of a second file. */
  _archiveDecisions(team, list, why) {
    // In the ledger too: found by «buscar», and pinned back if it turns out to matter.
    for (const d of list) { try { this.ledger.log(team.id, { kind: 'decision', by: d.by ?? null, ref: d.id, text: d.full ?? d.text, ts: d.at }); } catch {} }
    const dir = this._decisionsDir(team);
    if (!dir || !list.length) return;
    try {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'decisiones-anteriores.md');
      const head = fs.existsSync(file) ? '' : '# Decisiones anteriores del equipo\n\nYa no están en vigor como lista activa: las antiguas salieron por límite y las retiradas se anularon.\n\n';
      fs.appendFileSync(file, head + list.map((d) => `## #${d.id} (${why}) · ${d.by ?? ''}\n\n${d.full ?? d.text}\n\n`).join(''));
    } catch (e) { this.host.log?.(i18n.t('decisions to disk: {error}', { error: e.message })); }
  }

  /** The folder stays out of git (the agents' `git add -A` would otherwise pick it up). */
  _ignoreInGit(root) {
    const gitDir = path.join(root, '.git');
    try {
      if (!fs.statSync(gitDir).isDirectory()) return;
      const exclude = path.join(gitDir, 'info', 'exclude');
      const now = fs.existsSync(exclude) ? fs.readFileSync(exclude, 'utf8') : '';
      if (now.split(/\r?\n/).some((l) => l.trim() === `/${DECISIONS_DIR}/`)) return;
      fs.mkdirSync(path.dirname(exclude), { recursive: true });
      fs.appendFileSync(exclude, `${now && !now.endsWith('\n') ? '\n' : ''}/${DECISIONS_DIR}/\n`);
    } catch {}
  }

  /**
   * Decisions saved before the whole text was kept (cut at 400 characters): the whole one is still in the
   * orchestrator's messages.
   */
  _recoverDecisions(team) {
    const cut = (team.decisions ?? []).filter((d) => !d.full && d.text.endsWith('…'));
    if (!cut.length) return;
    const bodies = [];
    for (const it of this._lead(team)?.items ?? []) {
      if (it.kind !== 'assistant') continue;
      for (const m of String(it.text ?? '').matchAll(/<relevo:decisi[oó]n\b[^>]*>([\s\S]*?)<\/relevo:decisi[oó]n\s*>/gi)) bodies.push(m[1].trim());
    }
    for (const d of cut) {
      const key = norm(d.text.slice(0, -1)).slice(0, 200);
      const whole = bodies.find((b) => norm(b).startsWith(key));
      if (whole) d.full = clip(whole, DECISION_FULL_MAX);
    }
  }

  /** Withdraws decisions by number ("3", "#3, #5"). */
  dropDecisions(team, which) {
    const ids = new Set(String(which ?? '').match(/\d+/g)?.map(Number) ?? []);
    const gone = (team.decisions ?? []).filter((d) => ids.has(d.id));
    if (!gone.length) return [];
    team.decisions = team.decisions.filter((d) => !ids.has(d.id));
    this._archiveDecisions(team, gone, 'retirada');
    this._writeDecisions(team);
    this.host._saveState();
    this.host._broadcastSnapshot();
    return gone;
  }

  /** You add or withdraw a decision from the apps: the orchestrator hears it with its next message. */
  editDecisions(teamId, { add, remove, pin, unpin } = {}) {
    const team = this.byId(teamId);
    if (!team) throw new Error(i18n.t('Unknown team'));
    const lead = team.members.find((m) => m.role === 'orchestrator');
    if (pin != null || unpin != null) {
      const on = pin != null;
      const changed = this.pinDecisions(team, String(on ? pin : unpin), on);
      if (!changed.length && on && (team.decisions ?? []).filter((d) => d.pinned).length >= PINNED_MAX) throw new Error(i18n.t('There are already {n} pinned decisions: unpin one first', { n: PINNED_MAX }));
      if (changed.length) team.notes = [...(team.notes ?? []), `El usuario ha ${on ? 'fijado' : 'soltado'} ${changed.map((d) => `la decisión #${d.id}${on ? ` («${clip(d.text, 120)}»)` : ''}`).join(' y ')}`];
    }
    if (add) {
      const d = this.addDecision(team, add, 'usuario');
      if (!d) throw new Error(String(add).trim() ? i18n.t('That decision is already saved') : i18n.t('Write the decision'));
      team.notes = [...(team.notes ?? []), `El usuario ha fijado la decisión #${d.id}: ${d.text}`];
    }
    if (remove !== undefined && remove !== null) {
      const gone = this.dropDecisions(team, String(remove));
      if (gone.length) team.notes = [...(team.notes ?? []), `El usuario ha retirado ${gone.map((d) => `la decisión #${d.id} («${clip(d.text, 120)}»)`).join(' y ')}`];
    }
    if (lead) lead.decisionsSeen = team.nextDecision ?? 0; // told through the notes instead
    return {};
  }

  /** The milestones with open tasks on the board. */
  activeMilestones(team) {
    try { return new Set(this.ledger.tasks(team.id, { open: true, limit: 200 }).map((t) => t.milestone).filter(Boolean)); } catch { return new Set(); }
  }

  addMilestone(team, text, parent = null) {
    const clean = clip(String(text ?? '').replace(/\s+/g, ' ').trim(), 240);
    if (!clean) return null;
    team.milestones ??= [];
    if (team.milestones.some((m) => norm(m.text) === norm(clean))) return null;
    // Three levels at most (a plan, its parts, their steps): a deeper one hangs from the deepest allowed.
    const list = team.milestones;
    let up = parent ? list.find((m) => m.id === Number(parent)) ?? null : null;
    while (up && milestoneDepth(list, up) >= MILESTONE_DEPTH) up = parentOf(list, up);
    // Never a number already in use (a sub-milestone with its parent's number would hang from itself).
    team.nextMilestone = Math.max(team.nextMilestone ?? 0, ...list.map((x) => x.id)) + 1;
    const m = { id: team.nextMilestone, text: clean, done: false, at: Date.now() / 1000, ...(up ? { parent: up.id } : {}) };
    // After its siblings and theirs, so the list reads in order.
    const under = (x) => { for (let y = x, d = 0; y && d < 8; y = parentOf(list, y), d++) if (y.id === up.id) return true; return false; };
    const last = up ? list.findLastIndex(under) : -1;
    if (last >= 0) list.splice(last + 1, 0, m); else list.push(m);
    this._writeBoard(team);
    this._memoryChanged();
    return m;
  }

  /** Marks milestones done (or not) by number. Returns the ones that changed. */
  setMilestones(team, which, done) {
    const ids = new Set(String(which ?? '').match(/\d+/g)?.map(Number) ?? []);
    const changed = (team.milestones ?? []).filter((m) => ids.has(m.id) && m.done !== done);
    for (const m of changed) { m.done = done; m.doneAt = done ? Date.now() / 1000 : undefined; }
    if (changed.length) { this._writeBoard(team); this._memoryChanged(); }
    if (done && changed.length) this._milestoneReached(team, changed);
    return changed;
  }

  /**
   * Milestones that no longer serve (stale, replaced, from a plan already closed) leave the list with their
   * sub-milestones; what they said goes to the log. One that still has open tasks, or has them under it, stays:
   * those are closed or moved first. Returns { gone, blocked: [{ id, tasks }], missing }.
   */
  removeMilestones(team, which, why = '', by = null) {
    const list = team.milestones ?? [];
    const asked = [...new Set(String(which ?? '').match(/\d+/g)?.map(Number) ?? [])];
    const missing = asked.filter((id) => !list.some((m) => m.id === id));
    let open = [];
    try { open = this.ledger.tasks(team.id, { open: true, limit: 1000 }); } catch {}
    const drop = new Set();
    const blocked = [];
    for (const id of asked.filter((x) => !missing.includes(x))) {
      const under = milestoneSubtree(list, id);
      const busy = open.filter((t) => under.has(t.milestone)).map((t) => t.id);
      if (busy.length) blocked.push({ id, tasks: busy });
      else for (const x of under) drop.add(x);
    }
    const gone = list.filter((m) => drop.has(m.id));
    if (gone.length) {
      team.milestones = list.filter((m) => !drop.has(m.id));
      const why1 = clip(String(why ?? '').replace(/\s+/g, ' ').trim(), 300);
      const items = gone.map((m) => `#${m.id}${m.done ? ` (${i18n.tc('milestone', 'reached')})` : ''} ${clip(m.text, 160)}`).join(' · ');
      try { this.addLog(team, 'registro', why1 ? i18n.t('Milestones removed ({why}): {list}', { why: why1, list: items }) : i18n.t('Milestones removed: {list}', { list: items }), by); } catch {}
      this._writeBoard(team);
      this._memoryChanged();
    }
    return { gone, blocked, missing };
  }

  /**
   * A milestone's text rewritten, or the milestone hung from another one (parent 0: top level) with its
   * sub-milestones, within the three levels. Returns { m } or { error } (said to the orchestrator as it is).
   */
  editMilestone(team, id, { text = '', parent } = {}) {
    const list = team.milestones ?? [];
    const m = list.find((x) => x.id === id);
    if (!m) return { error: `No existe ningún hito #${id}.` };
    const clean = clip(String(text ?? '').replace(/\s+/g, ' ').trim(), 240);
    if (clean && clean !== m.text) {
      const same = list.find((x) => x !== m && norm(x.text) === norm(clean));
      if (same) return { error: `Ya hay un hito con ese texto: el #${same.id}.` };
    }
    let to;
    if (parent !== undefined) {
      to = parent ? list.find((x) => x.id === parent) ?? null : null;
      if (parent && !to) return { error: `No existe el hito #${parent} del que colgar el #${id}.` };
      const under = milestoneSubtree(list, id);
      if (to && under.has(to.id)) return { error: `El #${id} no puede colgar de sí mismo ni de uno de sus subhitos (#${to.id}).` };
      const height = (x, d = 0) => (d > 8 ? 0 : Math.max(0, ...list.filter((k) => k.parent === x.id).map((k) => 1 + height(k, d + 1))));
      if ((to ? milestoneDepth(list, to) + 1 : 0) + height(m) > MILESTONE_DEPTH) {
        return { error: `No caben más de ${MILESTONE_DEPTH + 1} niveles: el #${id} y sus subhitos no pueden colgar del #${to?.id}.` };
      }
    }
    const moves = parent !== undefined && (m.parent ?? null) !== (to?.id ?? null);
    if (!moves && (!clean || clean === m.text)) return { m, same: true };
    if (clean) m.text = clean;
    if (moves) {
      // The milestone and its sub-milestones, in their order, after the new parent's last one (or at the end).
      const under = milestoneSubtree(list, id);
      const block = list.filter((x) => under.has(x.id));
      const rest = list.filter((x) => !under.has(x.id));
      if (to) m.parent = to.id; else delete m.parent;
      const inside = (x) => { for (let y = x, d = 0; y && d < 8; y = parentOf(rest, y), d++) if (y.id === to.id) return true; return false; };
      const at = to ? rest.findLastIndex(inside) : rest.length - 1;
      rest.splice(at + 1, 0, ...block);
      team.milestones = rest;
    }
    this._writeBoard(team);
    this._memoryChanged();
    return { m };
  }

  /** The team's goal, rewritten (by you from the apps, or by the orchestrator when you ask): the old one stays in the log. */
  setGoal(team, goal, by = null) {
    const clean = clip(String(goal ?? '').trim(), GOAL_MAX);
    if (!clean || clean === team.goal) return false;
    const before = team.goal;
    team.goal = clean;
    try { this.addLog(team, 'registro', i18n.t('Goal changed. The previous one: {goal}', { goal: clip(String(before ?? '').replace(/\s+/g, ' '), 2000) }), by); } catch {}
    this._pinGoalDecisions(team);
    this._writeBoard(team);
    this._writeDecisions(team);
    this._memoryChanged();
    return true;
  }

  /**
   * A milestone reached: in the log, on your phone if you turned that on in «Notifications» (off unless you do), and the
   * auditor's review now (the right moment).
   */
  _milestoneReached(team, list) {
    const h = this.host;
    const text = list.map((m) => (m.parent ? i18n.t('Sub-milestone #{id} reached: {text}', { id: m.id, text: m.text }) : i18n.t('Milestone #{id} reached: {text}', { id: m.id, text: m.text }))).join(' · ');
    try { this.addLog(team, 'registro', text, 'Relevo'); } catch {}
    const lead = this._lead(team);
    if (lead) h._push?.(lead, list.some((m) => !m.parent) ? i18n.t('Milestone reached') : i18n.t('Sub-milestone reached'), clip(text, 200), 'hito');
    if (!team.audit?.accountId || !team.audit.onMilestone) return;
    const t = team.audit.threadId && h.threads.get(team.audit.threadId);
    if (t && this._busy(t)) return;
    try { this.runAudit(team.id); } catch (e) { h.log?.(i18n.t('audit on reaching a milestone: {error}', { error: e.message })); }
  }

  /** A research report into the team's library (its conclusion line first, links kept apart). */
  addFinding(team, { topic, body, by }) {
    const text = String(body ?? '');
    const conclusion = /^\s*\**conclusi[oó]n:?\**\s*(.+)$/im.exec(text)?.[1];
    const summary = clip((conclusion ? `${conclusion}\n` : '') + headTail(elideCode(text, 4), 700).replace(/\n{2,}/g, '\n'), 800);
    const links = [...new Set(text.match(/https?:\/\/[^\s)>\]"'`]+/g) ?? [])].slice(0, 8);
    team.findings ??= [];
    team.nextFinding = (team.nextFinding ?? 0) + 1;
    const f = { id: team.nextFinding, topic: clip(String(topic ?? '').replace(/\s+/g, ' ').trim() || i18n.tc('finding', 'Research'), 200), summary, links, by, at: Date.now() / 1000 };
    team.findings.push(f);
    if (team.findings.length > FINDINGS_MAX) team.findings.splice(0, team.findings.length - FINDINGS_MAX);
    this._memoryChanged();
    return f;
  }

  /**
   * A member's spend since midnight: what its turns came to, or its model calls added up when they come to more (a
   * turn that was stopped never says its total). With the part read from the prompt cache, where it's known.
   */
  todayOf(member, at = new Date()) {
    const t = this.host.threads.get(member.threadId);
    const turns = t ? this.host._spendToday(t) : undefined;
    const calls = member.daySpend?.day === at.toDateString() ? member.daySpend : null;
    if (!calls || calls.tokens < (turns?.tokens ?? 0)) return turns;
    return clean({ cost: 0, estimated: false, ...turns, tokens: calls.tokens, cached: calls.cached, calls: calls.calls });
  }

  /** Today's spend of the whole team (tokens and cost of every member's turns since midnight). */
  spendToday(team) {
    let tokens = 0, cost = 0;
    for (const m of team.members) {
      const sp = this.todayOf(m);
      tokens += sp?.tokens ?? 0;
      cost += sp?.cost ?? 0;
    }
    return { tokens, cost };
  }

  /** Over its daily budget: the team pauses, or its orchestrator and researcher move to light models. Once a day. */
  _checkBudget(team) {
    if (!team.budget?.usd) return;
    const day = new Date().toDateString();
    if (team.budgetDay === day) return;
    const { cost } = this.spendToday(team);
    if (cost < team.budget.usd) return;
    team.budgetDay = day;
    const h = this.host;
    const lead = this._lead(team);
    const spent = i18n.t('{cost} USD of {budget}', { cost: cost.toFixed(2), budget: team.budget.usd.toFixed(2) });
    if (team.budget.action === 'light') {
      const moved = [];
      for (const m of team.members.filter((x) => x.role !== 'executor')) {
        const t = h.threads.get(m.threadId);
        if (!t) continue;
        const target = h._smartTarget(t, 'light', true);
        if (!target || (target.accountId === t.accountId && target.model === t.model)) continue;
        h.select(t, target.accountId, target.model, false, true);
        const a = h.accountsById.get(target.accountId);
        moved.push(`${m.name} → ${a?.name} · ${h._modelName(a, target.model)}`);
      }
      if (lead) {
        h._append(lead, { id: h._uuid(), kind: 'notice', text: moved.length ? i18n.t("Today's budget exceeded ({spent}): moved to light models: {moved}", { spent, moved: moved.join(', ') }) : i18n.t("Today's budget exceeded ({spent}): they were already on light models", { spent }) });
        this._attention(lead, 'presupuesto', i18n.t("Today's budget exceeded ({spent})", { spent }));
      }
    } else {
      team.status = 'paused';
      team.pausedBy = 'budget';
      if (lead) {
        h._append(lead, { id: h._uuid(), kind: 'notice', text: i18n.t("Team paused: today's budget exceeded ({spent}). Resume it whenever you like.", { spent }) });
        this._attention(lead, 'pausa', i18n.t("Team paused: today's budget exceeded ({spent})", { spent }));
        h._push?.(lead, i18n.t('Team paused'), i18n.t("Today's budget exceeded ({spent}). Resume it whenever you like.", { spent }), 'pausa');
      }
    }
    h._saveState();
    h._broadcastSnapshot();
  }

  /**
   * The day's summary in the orchestrator's thread, without an AI: milestones reached, decisions, research and
   * spend. Once a day, from SUMMARY_HOUR, for teams that worked that day.
   */
  dailySummary(team, at = new Date()) {
    const h = this.host;
    const midnight = new Date(at); midnight.setHours(0, 0, 0, 0);
    const since = midnight.getTime() / 1000;
    const today = (x) => (x ?? 0) >= since;
    const lines = [];
    const ms = team.milestones ?? [];
    const reached = ms.filter((m) => m.done && today(m.doneAt));
    if (ms.length) lines.push([i18n.t('Milestones: {done}/{total}', { done: ms.filter((m) => m.done).length, total: ms.length }), reached.length ? i18n.tc('summary', 'today: {list}', { list: reached.map((m) => `#${m.id} ${m.text}`).join('; ') }) : i18n.tc('summary', 'none new today'), ms.find((m) => !m.done) ? i18n.tc('summary', 'now: {text}', { text: ms.find((m) => !m.done).text }) : null].filter(Boolean).join(' · '));
    const ds = (team.decisions ?? []).filter((d) => today(d.at));
    if (ds.length) lines.push(i18n.t('New decisions: {list}', { list: ds.map((d) => `#${d.id} ${clip(d.text, 120)}`).join('; ') }));
    const fs = (team.findings ?? []).filter((f) => today(f.at));
    if (fs.length) lines.push(i18n.t('Researched: {list}', { list: fs.map((f) => clip(f.topic, 80)).join('; ') }));
    const spend = team.members.map((m) => {
      const sp = this.todayOf(m, at);
      if (!sp?.tokens) return null;
      const bits = [
        sp.cached != null ? i18n.t('{n}k of them from cache', { n: Math.round(sp.cached / 1000) }) : null,
        sp.calls ? i18n.tn(sp.calls, '{n} model call', '{n} model calls') : null,
        sp.cost ? `${sp.estimated ? '≈ ' : ''}${sp.cost.toFixed(2)} USD` : null,
      ].filter(Boolean);
      return `${m.name} ${Math.round(sp.tokens / 1000)}k tokens${bits.length ? ` (${bits.join(', ')})` : ''}`;
    }).filter(Boolean);
    if (spend.length) lines.push(i18n.t('Spend: {list}', { list: spend.join(' · ') }));
    const tasks = team.members.filter((m) => m.role !== 'orchestrator' && m.task?.text).map((m) => `${m.name}: ${clip(m.task.text, 90)} (${stateShown(MEMBER_STATE, 'member', m.task.state)})`);
    if (tasks.length) lines.push(i18n.t('In progress: {list}', { list: tasks.join(' · ') }));
    return lines.length ? `${i18n.t("Today's summary")}\n${lines.map((l) => `- ${l}`).join('\n')}` : '';
  }

  _maybeSummary(now = new Date()) {
    if (now.getHours() < SUMMARY_HOUR) return;
    const day = now.toDateString();
    for (const team of this.list) {
      if (team.summaryDay === day || team.status === 'done') continue;
      if (!this.spendToday(team).tokens) continue;
      team.summaryDay = day;
      const text = this.dailySummary(team, now);
      const lead = this._lead(team);
      if (!text || !lead) continue;
      this.host._append(lead, { id: this.host._uuid(), kind: 'notice', text });
      this._attention(lead, 'resumen', text.split('\n').slice(1, 3).join(' '));
      this.host._saveState();
    }
  }

  _memoryChanged() {
    this.host._saveState?.();
    this.host._broadcastSnapshot?.();
  }

  /**
   * You change the team's memory from the apps: decisions, milestones (add, toggle, remove) and research
   * (remove). The orchestrator hears what matters with its next message.
   */
  editMemory(teamId, { kind, add, remove, toggle, pin, unpin, parent } = {}) {
    const team = this.byId(teamId);
    if (!team) throw new Error(i18n.t('Unknown team'));
    if (kind === 'decision') return this.editDecisions(teamId, { add, remove, pin, unpin });
    const ids = (x) => new Set(String(x ?? '').match(/\d+/g)?.map(Number) ?? []);
    const tell = (n) => { team.notes = [...(team.notes ?? []), n]; };
    if (kind === 'milestone') {
      if (add) {
        const m = this.addMilestone(team, add, parent);
        if (!m) throw new Error(String(add).trim() ? i18n.t('That milestone is already there') : i18n.t('Write the milestone'));
        tell(`El usuario ha añadido el ${m.parent ? `subhito #${m.id} (del #${m.parent})` : `hito #${m.id}`}: ${m.text}`);
      }
      if (toggle) {
        for (const m of (team.milestones ?? []).filter((x) => ids(toggle).has(x.id))) {
          this.setMilestones(team, String(m.id), !m.done);
          tell(`El usuario ha marcado el hito #${m.id} como ${m.done ? 'conseguido' : 'pendiente'}`);
        }
      }
      if (remove) {
        // A milestone goes with its sub-milestones.
        const drop = ids(remove);
        for (let grew = true; grew;) { grew = false; for (const x of team.milestones ?? []) if (x.parent && drop.has(x.parent) && !drop.has(x.id)) { drop.add(x.id); grew = true; } }
        const gone = (team.milestones ?? []).filter((x) => ids(remove).has(x.id));
        team.milestones = (team.milestones ?? []).filter((x) => !drop.has(x.id));
        if (gone.length) { tell(`El usuario ha quitado ${gone.map((m) => `el hito #${m.id}`).join(' y ')}`); this._memoryChanged(); }
      }
      return {};
    }
    if (kind === 'finding') {
      if (remove) { team.findings = (team.findings ?? []).filter((x) => !ids(remove).has(x.id)); this._memoryChanged(); }
      return {};
    }
    throw new Error(i18n.t('Unknown kind'));
  }

  /**
   * An agent whose context is really full starts a fresh session. First it writes its own handoff note (one
   * short turn): what is verified, what it waits for, what it has half done. Then the session is renewed, and
   * the new one reads that note, the decisions, the board and your latest messages. Never while it works,
   * waits for an answer or has something running in the background.
   */
  _maybeRefresh(team, member, t, forTask = false) {
    const h = this.host;
    const r = h._rt(t);
    if (r.isRunning || r.approvals.size || r.backgroundTasks?.length || member.noteRequested) return false;
    const asked = !forTask && !!t.renewWanted; // you asked for it (renewNow): whatever its size
    if (isPaused(member) && !asked) return false; // a handoff note is a turn, and a paused agent spends nothing
    const idle = !forTask && !asked && !!t.renewIdle; // idle with a big context (Host.watchIdleRenew)
    t.renewIdle = false;
    if (!forTask && !asked && !idle && (r.context?.used ?? 0) <= h._renewLimit(r, t)) return false;
    // Its own compaction where it has one (Host._compact): no note turn and nothing handed over. Not for a new task
    // in a fresh session, nor when you asked for a renewal.
    const k = Math.round((r.context?.used ?? 0) / 1000);
    if (!forTask && !asked && h._compact?.(t, idle ? i18n.t('Idle for a few minutes with {k} k tokens of context, while the cache is warm', { k }) : i18n.t('The session is at {k} k tokens of context', { k }))) {
      t.teamPrimed = false; // its next message brings the team's instructions again, which the summary may not keep
      return true;
    }
    t.renewWanted = false;
    member.noteRequested = true;
    member.renewedForTask = !!forTask;
    member.renewedByUser = asked;
    member.renewedIdle = idle;
    h._append(t, { id: h._uuid(), kind: 'notice', text: forTask === 'auto' ? i18n.t('A new task once the last one is done, with {k} k tokens of context: first, the agent writes its handoff note', { k }) : forTask ? i18n.t('The orchestrator gives it a new task in a fresh session: first, the agent writes its handoff note') : asked ? i18n.t('You asked to renew the session: first, the agent writes its handoff note') : idle ? i18n.t('It has been idle for a few minutes with {k} k tokens of context: it is renewed now, while rereading it is still cheap; first, the agent writes its handoff note', { k: Math.round((r.context?.used ?? 0) / 1000) }) : i18n.t('Context almost full: before the session is renewed, the agent writes its handoff note') });
    h._startTurn(t, i18n.t('Relevo is going to renew your session: write your handoff note.'), false, {
      from: { name: 'Relevo', role: 'relevo', label: 'traspaso' },
      prompt: `(Relevo va a renovar tu sesión ${forTask ? 'porque el orquestador te da una tarea nueva que empiezas en limpio' : asked ? 'porque el usuario lo ha pedido' : idle ? 'porque llevas unos minutos sin trabajar y tu contexto es grande: hacerlo ahora cuesta poco y tu próximo turno empezará ligero' : 'porque el contexto está casi lleno'}. Tu siguiente sesión NO recordará esta conversación: recibirá las decisiones y los hitos guardados, el estado del equipo, los últimos mensajes del usuario y ESTA nota.)\nEscribe ahora tu nota de traspaso: solo texto, sin usar herramientas${member.role === 'orchestrator' ? ' ni dar órdenes' : ''}, en menos de 40 líneas:\n1) Qué está ya comprobado y no hay que repetir (con fecha, commit o fichero).\n2) Qué estás esperando y de quién (del usuario, de cada agente).\n3) Qué tienes a medias y cuál es tu siguiente paso.\n4) Avisos: trampas, rutas, comandos o acuerdos con el usuario que no estén en las decisiones.\nNo repitas las decisiones ni los hitos ya guardados.`,
    });
    return true;
  }

  /**
   * Whether a member's last task is done (reported done, closed or dropped; or it has none), so a new one
   * doesn't need what it has in its head. The same task given again isn't a new one.
   */
  _lastTaskDone(team, member, newTaskId) {
    if (member.taskId == null) return true;
    if (member.taskId === newTaskId) return false;
    const last = this.ledger.task(team.id, member.taskId);
    return !last || ['hecha', 'verificada', 'descartada'].includes(last.state);
  }

  /**
   * A new task once the last one is done, in a big session: its agent compacts it first where it can (one call,
   * and a summary of what it did stays), else it writes its handoff note and the task starts a fresh session.
   * Not on an API key: a local model spends no quota, and its compaction is slow and loses more.
   */
  _lighten(team, member, t, used) {
    const h = this.host;
    if (h.accountsById?.get(t.accountId)?.usesAPIKey) return false;
    const k = Math.round(used / 1000);
    if (h._compact?.(t, i18n.t('A new task once the last one is done, with {k} k tokens of context', { k }), { forTask: true })) {
      t.teamPrimed = false; // the summary may keep little of the team's instructions: the task brings them again
      return true;
    }
    return this._maybeRefresh(team, member, t, 'auto');
  }

  /** The note is written (or there is none to wait for): the session starts over. */
  _renew(team, member, t) {
    const h = this.host;
    const r = h._rt(t);
    h.agents.get(t.id)?.close();
    h.agents.delete(t.id);
    t.sessionId = null;
    t.sessions = {}; // older sessions are bigger still: none is resumed after this
    t.handoffPending = true;
    t.freshSession = true;
    t.teamPrimed = false;
    r.sessionTokens = 0;
    r.context = null;
    const forTask = member.renewedForTask;
    const byUser = member.renewedByUser;
    const whileIdle = member.renewedIdle;
    member.renewedIdle = false;
    member.renewedForTask = false;
    member.renewedByUser = false;
    const carries = [i18n.tc('carries', 'its handoff note'), i18n.tc('carries', 'a summary'), member.role === 'orchestrator' ? i18n.tc('carries', "the team's state") : forTask ? i18n.tc('carries', 'its new task') : i18n.tc('carries', 'its task'), team.decisions?.length ? i18n.tn(team.decisions.length, 'the {n} decision', 'the {n} decisions') : null, i18n.tc('carries', 'your latest messages')].filter(Boolean);
    h._append(t, { id: h._uuid(), kind: 'notice', text: i18n.t('Session renewed ({why}): the next message carries {list} and {last}', { why: forTask ? i18n.tc('renewed', 'a new task from a clean start') : byUser ? i18n.tc('renewed', 'at your request') : whileIdle ? i18n.tc('renewed', 'while idle, with the cache still warm') : i18n.tc('renewed', 'context full'), list: carries.slice(0, -1).join(', '), last: carries[carries.length - 1] }) });
    h._changed(t);
    // The orchestrator's fresh session reads all that with its next message. With nothing on its way, that could
    // be half an hour later (the next reminder): it picks up by itself instead.
    if (member.role === 'orchestrator') { const timer = setTimeout(() => { try { this._resumeAfterRenew(team, member, t); } catch (err) { h.log?.(i18n.t('after renewing: {error}', { error: err.message })); } }, RENEW_RESUME_MS); timer.unref?.(); }
  }

  /** The orchestrator's session was just renewed and nothing has reached it since: it goes on with what it had. */
  _resumeAfterRenew(team, member, t) {
    const h = this.host;
    const r = h._rt(t);
    if (team.status !== 'active' || !t.handoffPending || r.isRunning || t.queued?.length || member.noteRequested) return false;
    this._deliver(team, member, 'Sesión renovada. Sigue donde lo dejaste: mira qué agentes están libres, qué informes o preguntas quedaron sin atender y cuál es la siguiente tarea del hito en curso, y repártela. Si todos tienen trabajo y nada espera, dilo en una línea.', { name: 'Relevo', role: 'relevo', label: 'sesión nueva' });
    return true;
  }

  _maybeRefreshMember(team, member, t) { this._maybeRefresh(team, member, t); }

  /** Idle with a big context (Host.watchIdleRenew): renewed like any other, unless the team is stopped or it waits for an answer. */
  renewIdle(t) {
    const team = this.of(t);
    const member = this.memberOf(t);
    if (!team || !member || team.status !== 'active' || member.awaitingAnswer || member.noteRequested) return false;
    return this._maybeRefresh(team, member, t);
  }

  /**
   * Its compaction didn't work (Host._compactDone): renewed with its handoff note now if its context is full, or
   * whatever its size if it was making room for a new task (`forTask`), which then starts in the fresh session
   * instead of going into the big one it was meant to leave.
   */
  renewIfFull(t, { forTask = false } = {}) {
    const team = this.of(t);
    const member = this.memberOf(t);
    if (!team || !member || team.status !== 'active' || member.awaitingAnswer || member.noteRequested) return false;
    return this._maybeRefresh(team, member, t, forTask ? 'auto' : false);
  }

  /** You asked for this agent's session to be renewed now: true if it starts at once (else, when its turn ends). */
  renewNow(t) {
    const team = this.of(t);
    const member = this.memberOf(t);
    return !!team && !!member && this._maybeRefresh(team, member, t);
  }

  /**
   * The safety net, end to end: whatever went wrong on the way, it compares what each agent said with what the
   * orchestrator got from it, and what the orchestrator wrote with what went out. Once a thread is quiet:
   * - the orchestrator's orders that never left (a message with an order not marked as sent) go now;
   * - an agent's last words the orchestrator never received (said after the last thing it got from it) go now.
   * Each at most once.
   */
  sweepUnreported(nowMs = Date.now(), only = null) {
    const h = this.host;
    const nowS = nowMs / 1000;
    for (const team of this.list) {
      if (team.status === 'done') continue;
      const lead = team.members.find((m) => m.role === 'orchestrator');
      for (const member of team.members) {
        const t = h.threads.get(member.threadId);
        if (!t || (only && t !== only)) continue;
        // The first look at a thread: what it said before counts as handled.
        if (t.teamSince === undefined) { t.teamSince = nowS; continue; }
        const r = h._rt(t);
        if (r.isRunning || r.approvals.size || r.sendNow || t.queued.length) continue;
        const last = t.items[t.items.length - 1];
        if (!only && (last?.date ?? 0) > nowS - QUIET) continue;
        if (member.role === 'orchestrator') {
          const pending = t.items.filter((i) => i.kind === 'assistant' && i.text && !i.teamSkip && (i.date ?? 0) > t.teamSince
            && parseOrders(i.text).some((o) => !wentOut(i, o)));
          if (!pending.length) continue;
          h.log?.(i18n.t('team: {name} wrote orders that had not gone out; sent now', { name: member.name }));
          h._append(t, { id: h._uuid(), kind: 'notice', text: i18n.t('Relevo now sends orders the orchestrator wrote that had not gone out') });
          const sent = this._dispatch(team, member, t, [], pending);
          this._receipt(team, t, sent);
          h._changed(t);
          h._saveState?.();
          continue;
        }
        // Waiting on its own job: it reports when that ends.
        if (r.backgroundTasks?.length || !lead) continue;
        const since = Math.max(member.lastToLeadAt ?? 0, t.teamSince);
        const said = t.items.filter((i) => i.kind === 'assistant' && i.text?.trim() && !i.teamSkip && (i.date ?? 0) > since);
        if (!said.length || member.sweptItem === said[said.length - 1].id) continue;
        member.sweptItem = said[said.length - 1].id;
        h.log?.(i18n.t('team: the last thing {name} said had not reached {lead}; sent now', { name: member.name, lead: lead.name }));
        h._append(t, { id: h._uuid(), kind: 'notice', text: i18n.t('Relevo now sends the team the last thing this agent said: it had not arrived') });
        h._changed(t);
        try {
          this.onTurnFinished(t, {
            items: said, text: said.map((i) => i.text).join('\n\n'), messages: said.map((i) => i.text), changes: null,
            errors: t.items.filter((i) => i.kind === 'error' && (i.date ?? 0) > since).map((i) => i.text), background: [],
          });
        } catch (e) { h.log?.(i18n.t('team: what "{title}" said could not be sent: {error}', { title: t.title, error: e?.stack ?? e })); }
      }
    }
  }

  /** Before its agent changes: whatever it said that hasn't reached the team goes now, from the model that said it. */
  flushUnreported(thread) { this.sweepUnreported(Date.now(), thread); }

  /**
   * The watchdog, without an AI: a team where nobody works, waits on a job or has a message on its way gets its
   * orchestrator woken once that lasts IDLE_NUDGE (with what each agent said last). Twice in a row with no order
   * coming out of it, and it's you who gets told instead. Also: a pending order for an agent that's now free
   * goes, and an order that's «en curso» but never reached its agent, or whose agent sits idle after a turn that
   * ended without a report, is pointed out to the orchestrator (once per stretch, after STUCK_AFTER).
   */
  watchIdle(nowS = Date.now() / 1000) {
    const h = this.host;
    const hhmm = (s) => new Date(s * 1000).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
    for (const team of this.list) {
      if (team.status !== 'active') continue;
      const lead = team.members.find((m) => m.role === 'orchestrator');
      const leadThread = lead && h.threads.get(lead.threadId);
      if (!leadThread) continue;
      const busy = (t) => {
        const r = h._rt(t);
        return !!(r.isRunning || r.approvals.size || r.sendNow || t.queued.length || r.backgroundTasks?.length || r.limit || r.resumeAt || r.pendingRelay);
      };
      const members = team.members.map((m) => ({ m, t: h.threads.get(m.threadId) })).filter((x) => x.t);
      // A pending order whose agent is free, with nobody deciding about it now: it goes.
      for (const { m, t } of members) {
        if (m.parked && m.role !== 'orchestrator' && !busy(t) && !busy(leadThread) && nowS - m.parked.at > QUIET * 3) this._deliverParked(team, m);
      }
      // An order on the board that its agent never got (it said nothing and was never asked since), or that it
      // dropped: its last turn ended without a report (stopped from an app, cut by a restart, a reply that got
      // lost) and it has sat idle since, while everyone counts on it.
      for (const { m, t } of members) {
        if (m.role === 'orchestrator' || m.task?.state !== 'en curso' || m.parked || busy(t)) continue;
        if (nowS - m.task.since < STUCK_AFTER) continue;
        const got = t.items.some((i) => (i.kind === 'user' || i.kind === 'assistant') && (i.date ?? 0) >= m.task.since - 5);
        const task = clip(m.task.text ?? '', 140);
        if (!got) {
          if (m.stuckWarned === m.task.since) continue;
          m.stuckWarned = m.task.since;
          h.log?.(i18n.t('team: {name} has had a task in progress since {time} that never reached it', { name: m.name, time: hhmm(m.task.since) }));
          this._deliver(team, lead, `${m.name} figura con la tarea «${task}» en curso desde las ${hhmm(m.task.since)}, pero no le ha llegado ni ha hecho nada desde entonces: está libre. Dásela otra vez si sigue valiendo.`, { name: 'Relevo', role: 'relevo', label: 'vigilante' });
          continue;
        }
        const lastAt = t.items[t.items.length - 1]?.date ?? 0;
        if (nowS - lastAt < STUCK_AFTER || m.stalledWarned === lastAt) continue;
        m.stalledWarned = lastAt;
        const stopped = t.teamSkipped?.why === 'detenido' && t.teamSkipped.at >= lastAt - 5;
        const why = stopped ? 'su último turno se detuvo a medias desde una app' : 'su último turno terminó sin informe (se cortó o se perdió su respuesta)';
        h.log?.(i18n.t('team: {name} has been stopped since {time} with its task in progress', { name: m.name, time: hhmm(lastAt) }));
        this._deliver(team, lead, `${m.name} tiene la tarea «${task}» en curso, pero lleva parado desde las ${hhmm(lastAt)}: ${why} y no te ha llegado nada suyo. Dile que siga donde lo dejó, sin repetir lo hecho; si ya no vale, ciérrala o dásela a otro.`, { name: 'Relevo', role: 'relevo', label: 'vigilante' });
      }
      if (members.some(({ t }) => busy(t)) || this._running(team)) continue;
      const lastActivity = Math.max(...members.map(({ t }) => t.items[t.items.length - 1]?.date ?? 0));
      if (nowS - lastActivity < IDLE_NUDGE || team.nudgedFor === lastActivity) continue;
      // Its last word was a question for you: the team is waiting for you, not stuck.
      const lastLead = [...leadThread.items].reverse().find((i) => i.kind === 'assistant' && i.text);
      const said = withoutOrders(lastLead?.text ?? '').trim();
      if (lastLead && !parseOrders(lastLead.text).some((o) => MESSAGE_ORDERS.includes(o.type)) && /[?¿][^\n]*$/.test(said.split('\n').filter(Boolean).pop() ?? '')) continue;
      // It asked you for something once the work ran out (a <relevo:pedir> still open, made after the members'
      // last work): waiting for you too, and each reminder costs a turn that rereads its whole session. One left
      // open from before doesn't keep a stopped team quiet.
      const workEnded = Math.max(0, ...members.filter(({ m }) => m.role !== 'orchestrator').map(({ t }) => t.items[t.items.length - 1]?.date ?? 0));
      if ((team.asks ?? []).some((a) => a.state === 'abierta' && (a.at ?? 0) >= workEnded - 5)) continue;
      team.nudgedFor = lastActivity;
      if ((team.nudges ?? 0) >= 2) {
        if (team.nudges === 2) {
          team.nudges = 3;
          h._append(leadThread, { id: h._uuid(), kind: 'notice', text: i18n.t('The team is still stopped after two reminders and the orchestrator hands out no work: see whether it needs something from you') });
          this._attention(leadThread, 'parado', i18n.t('The team has stopped: the orchestrator hands out no work'));
          h._push?.(leadThread, i18n.t('Team stopped'), i18n.t('Nobody is working and the orchestrator hands out no work'), `parado${Math.round(lastActivity)}`);
          h._changed(leadThread);
        }
        continue;
      }
      team.nudges = (team.nudges ?? 0) + 1;
      const lines = members.filter(({ m }) => m !== lead).map(({ m, t }) => {
        const lastSaid = [...t.items].reverse().find((i) => i.kind === 'assistant' && i.text && !i.teamSkip);
        if (!lastSaid) return `- ${m.name}: no ha dicho nada aún`;
        const head = withoutOrders(lastSaid.text).split('\n').map((l) => l.trim()).filter(Boolean);
        const state = head.find((l) => /^\**ESTADO/i.test(l)) ?? head[0] ?? '';
        return `- ${m.name}: libre desde las ${hhmm(lastSaid.date ?? lastActivity)} · «${clip(state.replace(/\*/g, ''), 160)}»`;
      });
      const minutes = Math.round((nowS - lastActivity) / 60);
      h.log?.(i18n.t('team: stopped for {minutes} min; {name} is told', { minutes, name: lead.name }));
      this._deliver(team, lead, `El equipo lleva ${minutes} min parado: nadie trabaja ni espera un trabajo en segundo plano, y no hay mensajes en camino.\n${lines.join('\n')}\nSi queda trabajo hacia el objetivo, repártelo ahora. Si de verdad estáis esperando algo del usuario, dilo en una línea y no repartas.`, { name: 'Relevo', role: 'relevo', label: 'vigilante' });
    }
  }

  /**
   * A job left running in the background for a long time may have hung (a stuck emulator, a dead process with
   * its waiter still alive): its agent is asked to look, once per BG_CHECK.
   */
  watchBackground(now = Date.now() / 1000) {
    const h = this.host;
    for (const team of this.list) {
      if (team.status !== 'active') continue;
      for (const member of team.members) {
        const t = h.threads.get(member.threadId);
        if (!t) continue;
        const r = h._rt(t);
        if (r.isRunning || r.approvals.size || !r.backgroundTasks?.length) continue;
        r.bgChecked ??= {};
        const old = r.backgroundTasks.filter((b) => now - (r.bgChecked[b.id] ?? b.startedAt ?? now) >= BG_CHECK);
        if (!old.length) continue;
        for (const b of old) r.bgChecked[b.id] = now;
        const list = old.map((b) => `«${b.description}» (lleva ${Math.round((now - (b.startedAt ?? now)) / 60)} min)`).join(', ');
        this._deliver(team, member, `Tienes en segundo plano ${list}. Comprueba que sigue avanzando (su log, su proceso, si su salida crece). Si está colgado o el proceso ha muerto, páralo y cuéntalo en tu informe; si va bien, di en una línea cómo va y sigue esperando.`, { name: 'Relevo', role: 'relevo', label: 'comprobación' });
      }
    }
  }

  _maybeRefreshLead(team, t) {
    const lead = team.members.find((m) => m.threadId === t.id);
    if (lead) this._maybeRefresh(team, lead, t);
  }

  /** After a restart: whoever was waiting for a background job (which the restart stopped) relaunches it. */
  afterRestart() {
    const h = this.host;
    for (const team of this.list) {
      const lead = team.members.find((m) => m.role === 'orchestrator');
      if (team.cutRuns?.length && lead) {
        const text = team.cutRuns.join('\n');
        team.cutRuns = [];
        this._deliver(team, lead, text, { name: 'Relevo', role: 'relevo', label: 'ejecución' });
      }
      for (const m of team.members) {
        if (!m.waitingFor?.length) continue;
        const t = h.threads.get(m.threadId);
        const jobs = m.waitingFor.join(', ');
        m.waitingFor = null;
        if (!t || this._busy(t)) continue;
        // Paused: no turn to relaunch it; the orchestrator hears what was cut.
        if (isPaused(m)) { team.notes = [...(team.notes ?? []), `Relevo se reinició y paró lo que ${m.name} tenía en segundo plano (${jobs}). Está en pausa, así que no lo relanza: si hace falta, dáselo a otro.`]; continue; }
        this._setTask(m, 'en curso');
        h._startTurn(t, i18n.t('Relevo restarted and stopped what you had running in the background ({jobs}).', { jobs }), false, {
          from: { name: 'Relevo', role: 'relevo', label: 'reinicio' },
          prompt: `(Relevo se ha reiniciado y paró lo que tenías en segundo plano: ${jobs}.) Comprueba si llegó a terminar; si no, vuelve a lanzarlo y sigue con tu tarea.`,
        });
      }
    }
  }

  // MARK: - Delivery

  // MARK: - The board and the log

  /**
   * The effort a task asks for (esfuerzo="alto"), on its agent's thread before the task reaches it; a task
   * without one runs with the agent's own. Returns what the orchestrator should hear (asked for more than
   * allowed, or a level the model doesn't have), or null.
   */
  _taskEffort(team, member, asked, taskId = null) {
    const h = this.host;
    const t = h.threads.get(member.threadId);
    if (!t || member.role === 'orchestrator') return null;
    if (asked === undefined || asked === null || asked === true || !String(asked).trim()) { this._restoreEffort(team, member); return null; }
    const cap = taskEffortCap(team);
    if (cap === 'off') { this._restoreEffort(team, member); return 'El usuario no deja elegir el esfuerzo de las tareas: va con el suyo.'; }
    const want = effortWord(asked);
    if (!want) { this._restoreEffort(team, member); return `No conozco el esfuerzo «${asked}»: usa bajo, medio o alto. Va con el suyo.`; }
    const a = h.accountsById.get(t.accountId);
    const model = a?.models?.find((x) => x.id === (t.model || 'default'));
    const levels = model?.efforts ?? null;
    // A model with its level built in (Antigravity's gemini-4-neon-high): asking its CLI for another is refused
    // and the task never reaches the agent. Its siblings carry the other levels (…-low, …-medium, …-high), so the
    // task runs on the sibling asked for and the agent goes back to its own model when it ends.
    if (!levels?.length && model?.defaultEffort) {
      const split = (id) => /^(.*)-(minimal|low|medium|high|xhigh|max)$/.exec(id ?? '');
      const home = member.taskEffort?.baseModel ?? model.id; // already on a sibling for an earlier task
      const fam = split(home);
      const hidden = new Set(a?.def?.hiddenModels ?? []);
      const siblings = new Map((fam ? a.models : []).map((x) => [split(x.id), x.id]).filter(([m, id]) => m && m[1] === fam[1] && !hidden.has(id)).map(([m, id]) => [m[2], id]));
      const level = siblings.size > 1 && typeof h.select === 'function' ? taskEffortFor(want, cap, [...siblings.keys()]) : null;
      const target = level ? siblings.get(level) : null;
      if (!target) {
        this._restoreEffort(team, member);
        return want === model.defaultEffort ? null
          : `${member.name}: su modelo (${h._modelName(a, t.model)}) lleva el esfuerzo fijo${EFFORT_ES[model.defaultEffort] ? `, ${EFFORT_ES[model.defaultEffort]}` : ''}; la tarea va con ese. Para otro esfuerzo, dásela a otro miembro o pide al usuario que le cambie el modelo.`;
      }
      if (target === home) { this._restoreEffort(team, member); if ((t.model || 'default') !== home) h.select(t, t.accountId, home, false, true); }
      else {
        member.taskEffort = { base: t.effort ?? null, effort: level, taskId, accountId: t.accountId, model: target, baseModel: home };
        if ((t.model || 'default') !== target) h.select(t, t.accountId, target, false, true);
      }
      if (level === want) return null;
      return EFFORT_ORDER.indexOf(want) > EFFORT_ORDER.indexOf(cap) && EFFORT_ORDER.indexOf(level) <= EFFORT_ORDER.indexOf(cap)
        ? `${member.name}: el usuario permite como mucho esfuerzo ${EFFORT_ES[cap]}; la tarea va con ${h._modelName(a, target)}.`
        : `${member.name}: no hay variante de su modelo con esfuerzo ${EFFORT_ES[want]}; la tarea va con ${h._modelName(a, target)}.`;
    }
    const effort = taskEffortFor(want, cap, levels);
    const base = member.taskEffort ? member.taskEffort.base : (t.effort ?? null);
    if (effort === base) delete member.taskEffort;
    else member.taskEffort = { base, effort, taskId, accountId: t.accountId, model: t.model || 'default' };
    this._setEffort(t, effort);
    if (effort === want) return null;
    return EFFORT_ORDER.indexOf(want) > EFFORT_ORDER.indexOf(cap) && EFFORT_ORDER.indexOf(effort) <= EFFORT_ORDER.indexOf(cap)
      ? `${member.name}: el usuario permite como mucho esfuerzo ${EFFORT_ES[cap]}; la tarea va con ${EFFORT_ES[effort] ?? effort}.`
      : `${member.name}: su modelo no tiene esfuerzo ${EFFORT_ES[want]}; la tarea va con ${EFFORT_ES[effort] ?? effort}.`;
  }

  /**
   * Back to its own effort after a task that asked for another (unless you, or a relay, changed it since).
   * With `taskId`, only when the effort was for that task (a report of an earlier one leaves the next alone).
   */
  _restoreEffort(team, member, taskId) {
    const te = member.taskEffort;
    if (!te || (taskId !== undefined && te.taskId !== taskId)) return;
    delete member.taskEffort;
    const t = this.host.threads.get(member.threadId);
    if (!t || t.accountId !== te.accountId || (t.model || 'default') !== te.model) return;
    // The task ran on a sibling of its model (the level is in the model's name): back to its own.
    if (te.baseModel) { this.host.select(t, t.accountId, te.baseModel, false, true); return; }
    if ((t.effort ?? null) !== te.effort) return;
    this._setEffort(t, te.base);
  }

  _setEffort(t, effort) {
    if ((t.effort ?? null) === (effort ?? null)) return;
    t.effort = effort ?? null;
    this.host.agents.get(t.id)?.setEffort(t.effort);
    this.host._changed(t);
  }

  /** A task on the board for an order (its number goes with the message). Pending until it's delivered. */
  _newTask(team, lead, to, o, kind = 'tarea') {
    const ms = this._milestoneFor(team, o.attrs?.hito);
    if (team.milestones?.length && !o.attrs?.hito) {
      team.noMilestone = (team.noMilestone ?? 0) + 1;
      if (team.noMilestone === 3) team.notes = [...(team.notes ?? []), 'Tus últimas tareas no llevaban hito="N": las he apuntado al hito en curso. Pon en cada tarea el hito o subhito al que sirve; si no encaja en ninguno, o falta ese hito o la tarea sobra.'].slice(-6);
    } else team.noMilestone = 0;
    return this.ledger.addTask(team.id, { owner: to.name, milestone: ms?.id ?? null, kind, text: clip(oneLine(o.body), 600), state: 'pendiente', by: lead.name });
  }

  /** The milestone an order names (hito="7"), or the one in progress. */
  _milestoneFor(team, hito) {
    const id = Number(String(hito ?? '').match(/\d+/)?.[0]);
    return (id && (team.milestones ?? []).find((m) => m.id === id)) || currentMilestone(team);
  }

  _taskHead(team, task) {
    const ms = task.milestone && (team.milestones ?? []).find((m) => m.id === task.milestone);
    return `(Tarea T${task.id}${ms ? ` · hito #${ms.id}: ${clip(ms.text, 90)}` : ''}. Al terminar, empieza tu informe con «ESTADO: hecho (T${task.id})».)\n`;
  }

  /** What became of a task's order: going (en curso), waiting to be delivered (pendiente), or never delivered. */
  _taskDelivered(team, member, task, res) {
    if (res === 'sent' || res === 'queued') { member.taskId = task.id; this.ledger.updateTask(team.id, task.id, { state: 'en curso' }); }
    else if (res !== 'parked' && res !== 'held') this.ledger.updateTask(team.id, task.id, { state: 'descartada', result: i18n.t('Not delivered ({why})', { why: delivery(res) }) });
    this._boardChanged(team);
  }

  _dropParkedTask(team, parked, why) {
    const tid = taskIdOf(parked);
    if (tid && this.ledger.task(team.id, tid)?.state === 'pendiente') { this.ledger.updateTask(team.id, tid, { state: 'descartada', result: why }); this._boardChanged(team); }
  }

  /**
   * A member's report on the board: the task it names («ESTADO: hecho (T12)»), else its current one, takes
   * `state` (null: unchanged); the report goes to the log either way. Returns the task's number.
   */
  _taskReport(team, member, body, state, logBody = body) {
    const named = Number(/\bT(\d+)\b/.exec(String(body ?? '').split('\n').slice(0, 2).join(' '))?.[1]) || null;
    let task = named ? this.ledger.task(team.id, named) : null;
    if (task && task.owner !== member.name && !(member.formerNames ?? []).includes(task.owner)) task = null;
    task ??= member.taskId ? this.ledger.task(team.id, member.taskId) : null;
    const text = String(logBody ?? '').trim();
    if (text) { try { this.addLog(team, 'informe', compactReport(text), member.name, task ? `T${task.id}` : null); } catch {} }
    if (!task || !['pendiente', 'en curso', 'bloqueada', 'hecha', 'pausada'].includes(task.state)) return task?.id ?? null;
    if (state && state !== task.state) {
      const result = clip(headTail(elideCode(text, 4), 600).replace(/\s+/g, ' '), 600);
      this.ledger.updateTask(team.id, task.id, { state, result });
      if (['verificada', 'descartada'].includes(state) && member.taskId === task.id) member.taskId = null;
      this._boardChanged(team);
    }
    return task.id;
  }

  /** Closes tasks (verified or dropped): from the orchestrator's order or from the apps. Returns the ones closed. */
  closeTasks(team, ids, state, why, by) {
    const closed = [];
    for (const id of ids) {
      const t = this.ledger.task(team.id, id);
      if (!t || ['verificada', 'descartada'].includes(t.state)) continue;
      closed.push(this.ledger.updateTask(team.id, id, { state, result: why || t.result }));
      for (const m of team.members) { if (m.taskId === id) m.taskId = null; this._restoreEffort(team, m, id); }
    }
    if (closed.length) {
      this.addLog(team, 'tarea', closed.map((t) => `${i18n.t('T{id} {state} by {by}: {text}', { id: t.id, state: stateShown(TASK_STATE, 'task', state), by: shownBy(by), text: clip(t.text, 200) })}${why ? ` — ${why}` : ''}`).join('\n'), by);
      this._boardChanged(team);
      this._gitSoon(team); // its branch and worktree go, if everything in them is integrated
    }
    return closed;
  }

  /**
   * Parks tasks without closing them: its agent hears it should leave it (keeping its work) when it was its
   * current one, and its branch or worktree stays. Returns the ones paused.
   */
  pauseTasks(team, ids, why, by) {
    const done = [];
    for (const id of ids) {
      const t = this.ledger.task(team.id, id);
      if (!t || !['pendiente', 'en curso', 'bloqueada'].includes(t.state)) continue;
      done.push(this.ledger.updateTask(team.id, id, { state: 'pausada', result: why ? i18n.t('Paused: {why}', { why: clip(why.replace(/\s+/g, ' '), 400) }) : t.result }));
      const m = team.members.find((x) => x.taskId === id);
      if (!m) continue;
      m.taskId = null;
      this._restoreEffort(team, m, id);
      if (by !== m.name) this._deliver(team, m, `${by === 'usuario' ? 'El usuario' : by} ha pausado T${id}${why ? `: ${why}` : ''}. Déjala donde esté sin perder nada (commitea o guarda tus cambios en su rama) y no sigas con ella hasta que te la vuelvan a dar.`, { name: 'Relevo', role: 'relevo', label: 'tarea pausada' });
    }
    if (done.length) {
      this.addLog(team, 'tarea', done.map((t) => `${i18n.t('T{id} paused by {by}: {text}', { id: t.id, by: shownBy(by), text: clip(t.text, 200) })}${why ? ` — ${clip(why, 300)}` : ''}`).join('\n'), by);
      this._boardChanged(team);
    }
    return done;
  }

  /** Takes paused tasks up again: back to their agent (with what the orchestrator adds), or pending for it. */
  resumeTasks(team, ids, note, by) {
    const done = [];
    const lead = team.members.find((m) => m.role === 'orchestrator');
    for (const id of ids) {
      const t = this.ledger.task(team.id, id);
      if (!t || t.state !== 'pausada') continue;
      const m = findMember(team, t.owner);
      const head = `Retoma T${id}: ${t.text}`;
      const res = m && lead && by !== 'usuario' ? this._deliver(team, m, note ? `${head}\n\n${note}` : head, { threadId: lead.threadId, name: lead.name, role: 'orchestrator', label: 'tarea', taskId: id, lead: this._taskHead(team, t) }) : null;
      const going = res === 'sent' || res === 'queued';
      done.push(this.ledger.updateTask(team.id, id, { state: going ? 'en curso' : 'pendiente' }));
      if (going) { m.taskId = id; this._setTask(m, 'en curso', clip(t.text.replace(/\s+/g, ' '), 140)); }
    }
    if (done.length) {
      this.addLog(team, 'tarea', done.map((t) => `${i18n.t('T{id} resumed by {by}', { id: t.id, by: shownBy(by) })}${note ? ` — ${clip(note, 300)}` : ''}`).join('\n'), by);
      this._boardChanged(team);
    }
    return done;
  }

  /** From the apps: you close, drop or reopen a task, and the orchestrator hears it. */
  editTask(teamId, { id, state, why } = {}) {
    const team = this.byId(teamId);
    if (!team) throw new Error(i18n.t('Unknown team'));
    const t = this.ledger.task(team.id, id);
    if (!t) throw new Error(i18n.t('That task is not on the board'));
    if (state === 'verificada' || state === 'descartada') this.closeTasks(team, [t.id], state, why ? String(why) : i18n.t('closed by the user'), 'usuario');
    else if (state === 'reabrir' && t.state === 'pausada') this.resumeTasks(team, [t.id], why ? String(why) : '', 'usuario');
    else if (state === 'reabrir') { this.ledger.updateTask(team.id, t.id, { state: 'en curso' }); this._boardChanged(team); }
    else if (state === 'pausada') { if (!this.pauseTasks(team, [t.id], why ? String(why) : '', 'usuario').length) throw new Error(i18n.t('T{id} is {state}: only a pending, in progress or blocked task can be paused', { id: t.id, state: stateShown(TASK_STATE, 'task', t.state) })); }
    else throw new Error(i18n.t('Unknown state'));
    const did = state === 'pausada' ? 'pausado' : state === 'reabrir' ? (t.state === 'pausada' ? 'reanudado (dásela a su agente cuando toque, o reasígnala)' : 'reabierto') : state === 'verificada' ? 'dado por comprobada' : 'descartado';
    team.notes = [...(team.notes ?? []), `El usuario ha ${did} la tarea T${t.id} (${t.owner}: «${clip(t.text, 120)}»)${why ? `: ${why}` : ''}`].slice(-6);
    return {};
  }

  _boardChanged(team) {
    team.boardAt = Date.now() / 1000;
    this._writeBoard(team);
    this._memoryChanged();
  }

  /**
   * The board as a file in the project (.relevo/tablero.md, out of git): who has each task, its milestone, its
   * state and its last delivery, for anyone who reads the project from outside (an outside auditor, you).
   */
  _writeBoard(team) {
    const dir = this._decisionsDir(team);
    if (!dir) return;
    try {
      fs.mkdirSync(dir, { recursive: true });
      this._ignoreInGit(path.dirname(dir));
      const day = (ts) => new Date(ts * 1000).toLocaleString('sv-SE').slice(0, 16); // local time, «2026-11-24 17:42»
      const open = this.ledger.tasks(team.id, { open: true, limit: 100 });
      const closed = this.ledger.tasks(team.id, { open: false, limit: 30 });
      const loose = (this._git?.get(team.id)?.items ?? []).filter((it) => !it.task || !this.ledger.task(team.id, it.task));
      const line = (t) => `- **T${t.id}** · ${t.owner} · ${t.state}${t.milestone ? ` · hito #${t.milestone}` : ''} · ${day(t.updated)}\n  ${t.text.replace(/\s+/g, ' ')}${t.result ? `\n  Última entrega: ${t.result.replace(/\s+/g, ' ')}` : ''}${this._gitItems(team, t.id).map((it) => `\n  Git: ${this._gitLabel(it)}${it.path ? ` (${it.path})` : ''}`).join('')}`;
      const body = `# Tablero del equipo\n\nLo escribe Relevo en cada cambio: no lo edites. Objetivo: ${clip(String(team.goal ?? '').split('\n')[0], 200)}\n${milestonesBlock(team, false, { all: true })}\n## Abiertas (${open.length})\n\n${open.map(line).join('\n') || '- ninguna'}\n\n## Cerradas hace poco\n\n${closed.map(line).join('\n') || '- ninguna'}\n\n${loose.length ? `## Ramas y worktrees sin tarea (${loose.length})\n\n${loose.map((it) => `- ${this._gitLabel(it)}${it.path ? ` (${it.path})` : ''}`).join('\n')}\n\n` : ''}Para escribir al orquestador desde fuera (un auditor externo): deja un fichero .md o .txt en ${path.join(dir, INBOX)}; Relevo se lo entrega y lo archiva.\n`;
      fs.writeFileSync(path.join(dir, 'tablero.md'), body);
    } catch (e) { this.host.log?.(i18n.t('board to disk: {error}', { error: e.message })); }
  }

  /**
   * The outside auditor's channel: each file left in .relevo/al-orquestador reaches the orchestrator as a review
   * (as if you had written it), goes to the log, and moves to entregados/.
   */
  watchInbox(now = Date.now()) {
    for (const team of this.list) {
      if (team.status === 'done') continue;
      const dir = this._decisionsDir(team);
      if (!dir) continue;
      const inbox = path.join(dir, INBOX);
      let files = [];
      try { files = fs.readdirSync(inbox, { withFileTypes: true }).filter((f) => f.isFile() && /\.(md|txt)$/i.test(f.name)).map((f) => f.name).sort(); } catch { continue; }
      const lead = team.members.find((m) => m.role === 'orchestrator');
      if (!lead) continue;
      for (const name of files) {
        const file = path.join(inbox, name);
        try {
          if (now - fs.statSync(file).mtimeMs < 3000) continue; // still being written
          const text = fs.readFileSync(file, 'utf8').trim();
          fs.mkdirSync(path.join(inbox, 'entregados'), { recursive: true });
          const kept = path.join(inbox, 'entregados', `${new Date(now).toISOString().slice(0, 16).replace(/[:T]/g, '')}-${name}`);
          fs.renameSync(file, kept);
          if (!text) continue;
          // An agent of the team that writes here (signing it: «e3-…», «T96 E3: …») is not the user: its message
          // goes to the orchestrator as its own, and it's told to use its report instead.
          const by = this._inboxAuthor(team, name, text);
          if (by) {
            this.addLog(team, 'informe', text, by.name, name);
            this._deliver(team, lead, `${wholeText(text, kept)}\n\n(Lo dejó ${by.name} en el buzón del usuario: es un mensaje suyo, no del usuario ni de su auditor.)`, { threadId: by.threadId, name: by.name, role: by.role, label: 'mensaje' });
            this._deliver(team, by, `No escribas en ${DECISIONS_DIR}/${INBOX}: es el buzón del usuario y de su auditor externo. Tu mensaje (${name}) le ha llegado al orquestador como tuyo. Para hablar con él, termina tu turno con tu informe o con <relevo:pregunta>.`, { name: 'Relevo', role: 'relevo', label: 'aviso' });
            const lt = this._lead(team);
            if (lt) { this.host._append(lt, { id: this.host._uuid(), kind: 'notice', text: i18n.t("{name} wrote in the outside auditor's mailbox ({file}): delivered as a message of its own", { name: by.name, file: name }) }); this.host._changed(lt); }
            continue;
          }
          this.addLog(team, 'auditoria', text, i18n.t('Outside auditor'), kept);
          this._deliver(team, lead, `${wholeText(text, kept)}\n\n(Del auditor externo del usuario. Trátalo como una indicación del usuario: contrástalo con el tablero y los hitos y corrige lo que tenga razón; si discrepas en algo importante, díselo al usuario con <relevo:pedir>.)`, { name: i18n.t('Outside auditor'), role: 'auditor', label: 'auditoría' });
          const lt = this._lead(team);
          if (lt) { this.host._append(lt, { id: this.host._uuid(), kind: 'notice', text: i18n.t("The outside auditor's review has been delivered ({file})", { file: name }) }); this.host._changed(lt); }
        } catch (e) { this.host.log?.(i18n.t("the auditor's mailbox: {error}", { error: e.message })); }
      }
    }
  }

  /**
   * The team member a mailbox file is signed by: its file name («e3-t96-qemu.txt», «ejecutor3-…», «executor3-…») or
   * how the text starts («T96 E3: …», «Ejecutor 3 — …»), with its role word in either language. Naming an agent
   * further on is not signing it.
   */
  _inboxAuthor(team, name, text) {
    const plain = (x) => String(x).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
    const fileTokens = plain(String(name).replace(/\.[^.]+$/, '')).split(/[^a-z0-9]+/).filter(Boolean);
    const start = plain(String(text).trimStart().split('\n')[0]).slice(0, 80);
    for (const m of team.members) {
      const n = norm(m.name);
      const num = /(\d+)$/.exec(n)?.[1];
      const alias = [n, ...(m.role === 'executor' ? (num ? [`e${num}`, ...ROLE_WORDS.executor.map((w) => `${w}${num}`)] : []) : ROLE_WORDS[m.role] ?? [])];
      const spoken = plain(m.name).replace(/[^a-z0-9]+/g, '\\s*');
      const signs = new RegExp(`^(?:t\\d+\\s*[·:,/-]?\\s*)?(?:${[...alias, spoken].join('|')})\\s*(?:\\(t\\d+\\)\\s*)?[:·—–-]`);
      if (fileTokens.slice(0, 2).some((tk) => alias.includes(tk)) || signs.test(start)) return m;
    }
    return null;
  }

  /** The board in one line at the end of a message to the orchestrator: whole when it changed, short if not. */
  _boardLine(team) {
    const open = this.ledger.tasks(team.id, { open: true });
    if (!open.length) { team.boardSig = ''; return '\nTablero: ninguna tarea abierta.'; }
    const sig = open.map((t) => `${t.id}:${t.state}`).join(',');
    if (sig === team.boardSig) return `\nTablero sin cambios: ${open.length} abierta${open.length === 1 ? '' : 's'} (${open.map((t) => `T${t.id}`).join(', ')}).`;
    team.boardSig = sig;
    const rank = { hecha: 0, bloqueada: 1, 'en curso': 2, pendiente: 3, pausada: 4 };
    const list = [...open].sort((a, b) => rank[a.state] - rank[b.state] || a.id - b.id);
    const line = (t) => `T${t.id} ${t.owner} ${t.state === 'hecha' ? 'HECHA, sin cerrar' : t.state === 'pausada' ? 'PAUSADA' : t.state}${t.milestone ? ` #${t.milestone}` : ''} «${clip(t.text, 70)}»`;
    const toClose = list.filter((t) => t.state === 'hecha').length;
    return `\nTablero (${open.length} abiertas${toClose ? `; ${toClose} hecha${toClose === 1 ? '' : 's'}: compruébalas y ciérralas con <relevo:cerrar>` : ''}): ${list.slice(0, BOARD_SHOWN).map(line).join(' | ')}${list.length > BOARD_SHOWN ? ` | … y ${list.length - BOARD_SHOWN} más` : ''}`;
  }

  /** The whole board, for a fresh session or the auditor: open tasks and the latest closed ones. */
  boardText(team, closedN = 8) {
    const open = this.ledger.tasks(team.id, { open: true, limit: 40 });
    const closed = this.ledger.tasks(team.id, { open: false, limit: closedN });
    if (!open.length && !closed.length) return '';
    const line = (t) => `- T${t.id} ${t.owner} · ${t.state}${t.milestone ? ` · hito #${t.milestone}` : ''}: ${clip(t.text, 160)}${t.result ? ` → ${clip(t.result, 160)}` : ''}${this._gitItems(team, t.id).map((it) => ` [${this._gitLabel(it)}]`).join('')}`;
    const loose = (this._git?.get(team.id)?.items ?? []).filter((it) => !it.task || !this.ledger.task(team.id, it.task));
    return `Tablero, tareas abiertas (${open.length}):\n${open.length ? open.map(line).join('\n') : '- ninguna'}\n${closed.length ? `Cerradas hace poco:\n${closed.map(line).join('\n')}\n` : ''}${loose.length ? `Ramas y worktrees que no son de ninguna tarea (${loose.length}): ${loose.slice(0, 12).map((it) => `${this._gitLabel(it)}${it.path ? ` → ${it.path}` : ''}`).join(' · ')}\n` : ''}`;
  }

  /** The latest records (what was checked), for a fresh session. */
  logText(team, n = 8) {
    const list = this.ledger.recent(team.id, { kinds: ['registro'], limit: n });
    if (!list.length) return '';
    const day = (ts) => new Date(ts * 1000).toLocaleString('es-ES', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    return `Registro reciente (lo comprobado; lo anterior, con <relevo:buscar>):\n${list.reverse().map((e) => `- ${day(e.ts)}: ${clip(e.text.replace(/\s+/g, ' '), 220)}`).join('\n')}\n`;
  }

  lastAuditText(team) {
    const a = this.ledger.recent(team.id, { kinds: ['auditoria'], limit: 1 })[0];
    if (!a) return '';
    return `Última auditoría (${new Date(a.ts * 1000).toLocaleString('es-ES', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}${a.ref ? `, entera en ${a.ref}` : ''}):\n${clip(a.text, 1500)}\n`;
  }

  /** Into the ledger; records and audits also into .relevo/registro.md, where any agent can read or grep them. */
  addLog(team, kind, text, by, ref = null) {
    const clean = String(text ?? '').trim();
    if (!clean) return null;
    const e = this.ledger.log(team.id, { kind, by, ref, text: clip(clean, 12_000) });
    if (kind === 'registro' || kind === 'auditoria') {
      const dir = this._decisionsDir(team);
      if (dir) {
        try {
          fs.mkdirSync(dir, { recursive: true });
          this._ignoreInGit(path.dirname(dir));
          const file = path.join(dir, 'registro.md');
          const head = fs.existsSync(file) ? '' : '# Registro del equipo\n\nLo comprobado y lo hecho, en orden (lo escribe Relevo). Búscalo antes de repetir una prueba.\n\n';
          const day = new Date(e.ts * 1000).toLocaleString('sv-SE').slice(0, 16);
          const line = kind === 'auditoria' ? `Auditoría${ref ? ` (${ref})` : ''}: ${clip(clean.split('\n').find((l) => l.trim()) ?? '', 300)}` : clean.replace(/\s+/g, ' ');
          fs.appendFileSync(file, `${head}- ${day} · ${by ?? ''}: ${line}\n`);
        } catch (err) { this.host.log?.(i18n.t('log to disk: {error}', { error: err.message })); }
      }
    }
    if (kind !== 'informe') this._memoryChanged();
    return e;
  }

  /** What «buscar» finds: tasks, records, reports, old decisions and audits. */
  search(teamId, q, limit = 12) {
    const team = this.byId(teamId);
    if (!team) throw new Error(i18n.t('Unknown team'));
    return this.ledger.search(team.id, q, { limit });
  }

  searchText(team, q) {
    const hits = this.ledger.search(team.id, q, { limit: 10 });
    // Milestones too: their numbers are what tasks and sub-milestones need.
    const words = (x) => String(x ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/).filter((w) => w.length > 1 || /\d/.test(w));
    const want = words(q);
    const ms = want.length ? (team.milestones ?? []).filter((m) => { const have = new Set(words(`${m.id} ${m.text}`)); return want.every((w) => have.has(w) || [...have].some((h) => h.startsWith(w) && w.length > 3)); }).slice(0, 8) : [];
    const msLines = ms.map((m) => `- ${m.parent ? `subhito #${m.id} (del #${m.parent})` : `hito #${m.id}`} · ${m.done ? 'conseguido' : 'pendiente'}: ${clip(m.text, 200)}`);
    if (!hits.length && !ms.length) return `Nada en los hitos, el tablero ni el registro para «${clip(q, 80)}».`;
    if (!hits.length) return `Lo que hay sobre «${clip(q, 80)}»:\n${msLines.join('\n')}`;
    const day = (ts) => new Date(ts * 1000).toLocaleString('es-ES', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
    const KIND = { registro: 'registro', informe: 'informe', decision: 'decisión antigua', auditoria: 'auditoría', tarea: 'tablero' };
    const lines = hits.map((x) => (x.task
      ? `- T${x.task.id} (${x.task.owner}, ${x.task.state}, ${day(x.task.updated)}): ${clip(x.task.text, 200)}${x.task.result ? ` → ${clip(x.task.result, 200)}` : ''}`
      : `- ${KIND[x.kind] ?? x.kind}${x.kind === 'decision' ? ` #${x.ref}` : x.ref ? ` ${x.ref}` : ''} · ${x.by ?? ''} · ${day(x.ts)}: ${clip(x.text.replace(/\s+/g, ' '), 400)}`));
    return `Lo que hay sobre «${clip(q, 80)}» (lo más relevante primero):\n${[...msLines, ...lines].join('\n')}\n(Una decisión antigua que siga valiendo se recupera con <relevo:fijar>N</relevo:fijar>.)`;
  }

  /** The board and the log for the apps. */
  boardFor(team) {
    const view = (t) => ({ id: t.id, owner: t.owner, milestone: t.milestone ?? undefined, kind: t.kind, text: t.text, state: t.state, by: t.by ?? undefined, created: t.created, updated: t.updated, result: t.result ?? undefined });
    return {
      open: this.ledger.tasks(team.id, { open: true, limit: 60 }).map(view),
      closed: this.ledger.tasks(team.id, { open: false, limit: 25 }).map(view),
      log: this.ledger.recent(team.id, { kinds: ['registro'], limit: 40 }).map((e) => ({ id: e.id, ts: e.ts, by: e.by ?? undefined, text: e.text })),
      audits: this.ledger.recent(team.id, { kinds: ['auditoria'], limit: 6 }).map((e) => ({ id: e.id, ts: e.ts, file: e.ref ?? undefined, text: clip(e.text, 8000) })),
      git: (this._git?.get(team.id)?.items ?? []).map((it) => clean({ repo: it.repo, base: it.base, branch: it.branch, path: it.path, ahead: it.ahead, own: it.from ? it.own : undefined, from: it.from, fromTask: it.fromTask, missing: it.missing, when: it.when, ready: it.ready, task: it.task && this.ledger.task(team.id, it.task) ? it.task : undefined })),
    };
  }

  // MARK: - Task branches and worktrees

  /**
   * The team's branches and worktrees. Executors may make them, one per task with its number in the name
   * (t12-audio, in .relevo/worktrees/t12-audio), and Relevo keeps them in hand: it ties each to its task, takes
   * them away when the task closes with everything integrated (only what git takes away without losing anything),
   * and tells the orchestrator what's left over: a closed task's unmerged work, two for one task, more than the
   * team needs, or one without a task. The rest of the repository's branches (yours, main) it never touches.
   */
  _gitRepos(team) {
    const project = this.host.projects().find((p) => p.id === team.projectId);
    // The worktrees Relevo made for threads (the team's executors', yours): they have their own way out.
    const own = new Set();
    for (const t of this.host.threads.values()) if (t.worktree) { own.add(t.worktree.branch); own.add(path.resolve(t.worktree.path)); }
    return { roots: [project?.path, ...(team.workDirs ?? [])].filter(Boolean), own };
  }

  /** Reads the team's task branches and worktrees from git (without blocking the host); returns { repos: [{repo, base}], items }. */
  async gitScan(team) {
    const { roots, own } = this._gitRepos(team);
    const repos = [], items = [], seen = new Set();
    for (const root of roots) {
      let r = null;
      // Every other worktree (an agent's, whatever its name), but only the branches named after a task: the
      // rest of the repository's branches are not the team's to tidy.
      // …and never a delivery or a backup (entrega/…, respaldo/…), with or without a worktree: those stay as they are.
      try { r = await gitops.taskRefs(root, (branch, dir) => !own.has(branch) && !keptRef(branch) && (dir ? !own.has(path.resolve(dir)) : !!taskOfRef(branch))); } catch {}
      if (!r || seen.has(r.repo)) continue;
      seen.add(r.repo);
      repos.push({ repo: r.repo, base: r.base });
      for (const it of r.items) {
        const ready = this._gitReady?.get(`${r.repo}|${it.branch ?? it.path}`);
        // Its task, if that task existed when it was made: an older t8-… is not today's T8.
        const n = taskOfRef(it.branch) || taskOfRef(it.path && path.basename(it.path)) || null;
        const task = n ? this.ledger.task(team.id, n) : null;
        const made = it.made ?? it.when ?? null;
        const ok = task && (made == null || made >= task.created - 600);
        items.push({ ...it, repo: r.repo, base: r.base, task: ok ? n : null, ...(ready ? { ready } : {}) });
      }
    }
    // A task's branch cut from another task's branch that isn't integrated carries that one's commits too: told
    // apart here (its own, and the ones it inherits), so that nobody reads «437 commits» where 7 are its work.
    for (const it of items) {
      if (!it.branch || !it.ahead || !it.over || !it.task) continue;
      const others = new Map(items.filter((o) => o.repo === it.repo && o.branch && o.task && o.task !== it.task).map((o) => [o.branch, o]));
      const older = (o) => (o.made ?? o.when) != null && (it.made ?? it.when) != null && (o.made ?? o.when) < (it.made ?? it.when);
      let st = null;
      try { st = await gitops.stackedOn(it.repo, it.over, it.branch, (name, atTip) => others.has(name) && (!atTip || older(others.get(name)))); } catch {}
      if (st && st.own < it.ahead) Object.assign(it, { from: st.from, fromTask: others.get(st.from).task, own: st.own });
    }
    const state = { at: Date.now() / 1000, repos, items };
    (this._git ??= new Map()).set(team.id, state);
    return state;
  }

  _gitItems(team, taskId) {
    return (this._git?.get(team.id)?.items ?? []).filter((it) => it.task === taskId);
  }

  /**
   * The tasks whose branches this one stands on, nearest first (T11 ← T9 ← …), and the first of them that isn't
   * verified yet: its work would come along with this branch without anyone having checked it.
   */
  _gitUnder(team, items, it) {
    const chain = [];
    for (let cur = it, n = 0; cur?.from && n < 200; n++) {
      cur = items.find((o) => o.repo === it.repo && o.branch === cur.from);
      if (!cur || chain.includes(cur)) break;
      chain.push(cur);
    }
    const pending = chain.find((o) => this.ledger.task(team.id, o.task)?.state !== 'verificada');
    return { chain, pending: pending ? pending.task : it.from && !chain.length ? it.fromTask : null };
  }

  /** «2 commits sin integrar», or «7 commits propios sin integrar y 430 heredados de e1/t11-base (T11)». */
  _gitAhead(it) {
    const n = (k, one, many) => `${k} ${k === 1 ? one : many}`;
    if (!it.from) return `${n(it.ahead, 'commit', 'commits')} sin integrar`;
    return `${it.own ? `${n(it.own, 'commit propio', 'commits propios')} sin integrar y ` : 'ningún commit propio y '}${n(it.ahead - it.own, 'heredado', 'heredados')} de ${it.from} (T${it.fromTask})`;
  }

  /** «rama t12-audio, 2 commits sin integrar, en su worktree» for the board. */
  _gitLabel(it) {
    return `${it.branch ? `rama ${it.branch}` : 'worktree'}${it.ahead ? `, ${this._gitAhead(it)}` : it.branch ? `, integrada${it.into ? ` en ${it.into}` : ''}` : ''}${it.path ? `${it.missing ? ', su carpeta ya no existe' : ', con worktree'}` : ''}${it.ready ? `, lista para retirar (quedan ${it.ready} ficheros o carpetas que git ignora)` : ''}`;
  }

  /** Soon after a turn or a task closing: once at a time per team, and not more than every 20 s. */
  /** The shared folder's uncommitted files, looked at in the background (see the report's notice). */
  _dirtySoon(team, dir) {
    (this._dirtyBusy ??= new Set());
    if (this._dirtyBusy.has(team.id)) return;
    this._dirtyBusy.add(team.id);
    gitops.dirtyFilesAsync(dir).then((files) => { team.dirtySeen = files.slice(0, 50); }).catch(() => {}).finally(() => this._dirtyBusy.delete(team.id));
  }

  _gitSoon(team, delay = 2000) {
    (this._gitTimers ??= new Map());
    if (this._gitTimers.has(team.id)) return;
    const t = setTimeout(() => { this._gitTimers.delete(team.id); this.gitTidy(team).catch((e) => this.host.log?.(i18n.t("the team's branches: {error}", { error: e.message }))); }, delay);
    t.unref?.();
    this._gitTimers.set(team.id, t);
  }

  /** Every few minutes, in case something changed outside a turn. */
  watchGit(now = Date.now() / 1000) {
    for (const team of this.list) {
      if (team.status === 'done') continue;
      const at = this._git?.get(team.id)?.at ?? 0;
      if (now - at >= GIT_CHECK) this._gitSoon(team, 0);
    }
  }

  /**
   * Looks at the team's branches and worktrees: takes away the closed tasks' ones that are fully integrated and
   * clean, and tells the orchestrator (once each) what's out of hand.
   */
  async gitTidy(team) {
    if (this._gitBusy?.has(team.id)) return;
    (this._gitBusy ??= new Set()).add(team.id);
    try {
      const { items } = await this.gitScan(team);
      const warned = new Set(team.gitWarned ?? []);
      const warn = [];
      const removed = [];
      // What is still there, said or not: what was said about it is remembered while it lasts, however many.
      const current = new Set();
      const closedLeft = []; // closed tasks whose branch still has work: listed one by one only when few
      const once = (key, text, closed = false) => { current.add(key); if (!warned.has(key)) { warned.add(key); (closed ? closedLeft : warn).push(text); } };
      for (const it of items) {
        const task = it.task ? this.ledger.task(team.id, it.task) : null;
        const key = `${it.repo}|${it.branch ?? it.path}`;
        this._gitReady?.delete(key);
        if (!task) { once(`suelta|${key}`, `${this._gitLabel(it)}${it.path ? ` (${it.path})` : ''} no es de ninguna tarea del tablero`); continue; }
        if (!['verificada', 'descartada'].includes(task.state)) continue;
        const lo = it.path && !it.missing ? await gitops.leftovers(it.path) : { dirty: 0, ignored: [] };
        const dirty = lo.dirty;
        if (it.ahead === 0 && dirty === 0) {
          // Build outputs and the like (what git ignores) would go with the folder without anyone seeing them:
          // that one you take away from the board, seeing what's in it.
          if (lo.ignored.length) {
            (this._gitReady ??= new Map()).set(key, lo.ignored.length);
            current.add(`listo|${key}`);
            if (!warned.has(`listo|${key}`)) {
              warned.add(`listo|${key}`);
              const lt = this._lead(team);
              if (lt) { this.host._append(lt, { id: this.host._uuid(), kind: 'notice', text: i18n.tn(lo.ignored.length, 'T{id}: its worktree {path} is integrated and ready to remove, but it has {n} file or folder that git ignores ({list}): remove it from the board whenever you like', 'T{id}: its worktree {path} is integrated and ready to remove, but it has {n} files or folders that git ignores ({list}): remove it from the board whenever you like', { id: task.id, path: it.path, list: `${lo.ignored.slice(0, 3).join(', ')}${lo.ignored.length > 3 ? '…' : ''}` }) }); this.host._changed(lt); }
            }
            continue;
          }
          const r = await gitops.removeTaskRef(it.repo, { path: it.path, branch: it.branch, into: it.into });
          if (r.ok) { removed.push(`T${task.id}: ${r.done.join(i18n.tc('list', ' and '))}`); continue; }
          once(`cerrada|${key}`, `T${task.id} está cerrada, pero no he podido retirar ${this._gitLabel(it)}: ${clip(r.out.split('\n').filter(Boolean).at(-1) ?? '', 160)}`);
          continue;
        }
        const left = [it.ahead ? this._gitAhead(it) : '', dirty ? `${dirty} cambio${dirty === 1 ? '' : 's'} sin commit en su worktree` : ''].filter(Boolean).join(it.from ? '; además, ' : ' y ');
        // Cut from another task's branch: integrating it brings that one's commits along, so that one goes first.
        const under = this._gitUnder(team, items, it);
        const how = !it.from ? `intégrala con <relevo:integrar tarea="${task.id}"/> si vale`
          : under.pending ? `no se puede integrar sola, porque arrastraría el trabajo de T${under.pending}, que no está verificado. Cierra o integra antes T${under.pending}`
            : `intégrala con <relevo:integrar tarea="${task.id}"/> si vale: entra con lo heredado de ${under.chain.map((o) => `T${o.task}`).join(', ')}, ya verificado`;
        once(`cerrada|${key}|${it.ahead}|${dirty}`, { id: task.id, text: `T${task.id} está ${task.state}, pero su ${it.branch ? `rama ${it.branch}` : `worktree ${it.path}`} tiene ${left || 'trabajo que no sé comprobar'}: ${how}; si sobra, díselo al usuario: él la retira desde el tablero` }, true);
      }
      // Two for one task, or more worktrees than the team has executors.
      const open = items.filter((it) => it.task && OPEN_STATES.includes(this.ledger.task(team.id, it.task)?.state));
      // An open task's branch that doesn't start from the integrated work: said when it's made, while rebuilding
      // it costs nothing, and not a week later when it carries hundreds of commits that aren't its own.
      for (const it of open) {
        if (!it.from) continue;
        once(`apilada|${it.repo}|${it.branch}`, `la rama ${it.branch} de T${it.task} parte de ${it.from} (T${it.fromTask}), que no está integrada, y no de ${it.over}: hereda ${it.ahead - it.own} commit${it.ahead - it.own === 1 ? '' : 's'} que no son suyos y no se podrá integrar por separado. Integra antes T${it.fromTask}, o que ${this.ledger.task(team.id, it.task)?.owner ?? 'su responsable'} la rehaga desde ${it.over}`);
      }
      const byTask = new Map();
      for (const it of open) byTask.set(it.task, [...(byTask.get(it.task) ?? []), it]);
      for (const [tid, list] of byTask) if (list.length > 1) once(`dos|${tid}|${list.length}`, `T${tid} tiene ${list.length} ramas o worktrees (${list.map((x) => x.branch ?? x.path).join(', ')}): una por tarea; que ${this.ledger.task(team.id, tid)?.owner ?? 'su responsable'} se quede con una`);
      const wts = open.filter((it) => it.path && !it.missing).length;
      const limit = Math.max(2, team.members.filter((m) => m.role === 'executor').length);
      if (wts > limit) once(`muchos|${wts}`, `hay ${wts} worktrees de tareas abiertas para ${limit === 2 ? 'un equipo de este tamaño' : `${limit} ejecutores`} (máximo ${limit}): que se integren o cierren antes de abrir otros`);
      // Only what is still there: a cut by count forgot the oldest of 200 old branches and said them again on the
      // next look, every few minutes, in 10 KB messages the orchestrator could do nothing with.
      team.gitWarned = [...warned].filter((k) => current.has(k));
      await this.gitScan(team);
      if (removed.length) {
        this.addLog(team, 'tarea', i18n.t('Removed when the task closed, with everything integrated: {list}', { list: removed.join('; ') }), 'Relevo');
        const lt = this._lead(team);
        if (lt) { this.host._append(lt, { id: this.host._uuid(), kind: 'notice', text: i18n.t('Branches and worktrees removed (closed tasks, everything integrated): {list}', { list: removed.join('; ') }) }); this.host._changed(lt); }
      }
      // Many closed tasks with work left on their branches: one line with their numbers (the board has the detail).
      if (closedLeft.length > CLOSED_LIST_MAX) {
        const ids = closedLeft.map((c) => `T${c.id}`);
        warn.unshift(`${closedLeft.length} tareas cerradas tienen trabajo sin integrar en su rama o worktree (${ids.slice(0, 12).join(', ')}${ids.length > 12 ? '…' : ''}): el detalle está en el tablero. Integra solo las que valgan; las que sobren, díselo al usuario: él las retira desde el tablero. No te lo repito mientras sigan igual`);
      } else warn.unshift(...closedLeft.map((c) => c.text));
      if (warn.length) {
        const loose = warn.filter((w) => w.includes('no es de ninguna tarea'));
        const stacked = warn.filter((w) => w.includes('que no está integrada, y no de'));
        const rest = warn.filter((w) => !loose.includes(w) && !stacked.includes(w));
        const lines = [...rest, ...(stacked.length > 2 ? [`${stacked.length} ramas de tareas abiertas parten de la rama de otra tarea sin integrar (${stacked.slice(0, 3).map((w) => w.split(' parte de ')[0].replace(/^la rama /, '')).join(' · ')}…): heredan commits que no son suyos y no se podrán integrar por separado. Integra las tareas terminadas por orden y que las ramas nuevas salgan de la rama de integración`] : stacked), ...(loose.length > 3 ? [`${loose.length} ramas o worktrees no son de ninguna tarea del tablero (${loose.slice(0, 3).map((w) => w.split(' no es de')[0]).join(' · ')}…): el usuario los ve en el tablero y puede retirarlos; las nuevas, con el número de su tarea (t12-…)`] : loose.map((w) => `${w}: las ramas y worktrees llevan el número de su tarea (t12-…)`))];
        team.notes = [...(team.notes ?? []), `Ramas y worktrees: ${lines.join('. ')}.`].slice(-6);
      }
      this._writeBoard(team);
      this._memoryChanged();
    } finally { this._gitBusy.delete(team.id); }
  }

  /** <relevo:integrar tarea="12"/>: merges T12's branch into the base branch and takes it away. */
  async integrateTask(team, taskId) {
    const task = this.ledger.task(team.id, taskId);
    if (!task) throw new Error(`T${taskId} no está en el tablero`);
    const list = (await this.gitScan(team)).items.filter((it) => it.task === task.id && it.branch);
    if (!list.length) throw new Error(`T${task.id} no tiene ninguna rama (una rama de tarea lleva su número: t${task.id}-…)`);
    if (list.length > 1) throw new Error(`T${task.id} tiene ${list.length} ramas (${list.map((x) => x.branch).join(', ')}): pide a ${task.owner} que se quede con una`);
    const it = list[0];
    const owner = team.members.find((m) => m.name === task.owner);
    const ot = owner && this.host.threads.get(owner.threadId);
    if (ot && this._busy(ot) && owner.taskId === task.id) throw new Error(`${task.owner} sigue trabajando en T${task.id}: integra cuando haya terminado`);
    const dirty = it.path && !it.missing ? await gitops.dirtyCount(it.path) : 0;
    if (dirty) throw new Error(`el worktree de T${task.id} (${it.path}) tiene ${dirty} cambio${dirty === 1 ? '' : 's'} sin commit: pide a ${task.owner} que haga commit o los descarte`);
    if (!it.ahead) {
      const r = await gitops.removeTaskRef(it.repo, { path: it.path, branch: it.branch, into: it.into });
      return `La rama ${it.branch} de T${task.id} no tenía nada sin integrar${r.ok ? `; retirada (${r.done.join(' y ')})` : ''}.`;
    }
    // Cut from another task's branch that isn't integrated: merging this one would bring that one's commits in
    // without anyone having decided on them. That one first.
    const under = it.from ? this._gitUnder(team, this._git.get(team.id).items, it) : null;
    if (under?.pending) throw new Error(`la rama ${it.branch} de T${task.id} parte de ${it.from} (T${it.fromTask}) y lleva ${it.ahead - it.own} commit${it.ahead - it.own === 1 ? '' : 's'} heredados además de ${it.own === 1 ? 'el suyo' : `los ${it.own} suyos`}: integrarla metería el trabajo de T${under.pending}, que no está verificado. Comprueba y cierra antes T${under.pending}; si esa no vale, pide a ${task.owner} que rehaga esta rama desde ${it.over}`);
    const along = under?.chain.length ? `, con lo heredado de ${under.chain.map((o) => `T${o.task}`).join(', ')} (ya verificado)` : '';
    // The same for the log, as you read it there.
    const merged = i18n.tn(it.ahead, 'T{id}: branch {branch} ({n} commit{along}) integrated into {base}', 'T{id}: branch {branch} ({n} commits{along}) integrated into {base}', { id: task.id, branch: it.branch, along: under?.chain.length ? i18n.t(', with what it inherits from {tasks} (already verified)', { tasks: under.chain.map((o) => `T${o.task}`).join(', ') }) : '', base: it.base });
    await gitops.mergeBranch(it.repo, it.base, it.branch, i18n.t('T{id}: {text} (integrated by Relevo)', { id: task.id, text: clip(task.text.replace(/\s+/g, ' '), 60) }));
    const lo = it.path && !it.missing ? await gitops.leftovers(it.path) : { ignored: [] };
    if (lo.ignored.length) {
      (this._gitReady ??= new Map()).set(`${it.repo}|${it.branch}`, lo.ignored.length);
      this.addLog(team, 'registro', merged, 'Relevo', `T${task.id}`);
      await this.gitScan(team);
      this._memoryChanged();
      return `Integrado: la rama ${it.branch} de T${task.id} (${it.ahead} commit${it.ahead === 1 ? '' : 's'}${along}) está fusionada en ${it.base}. Su worktree queda hasta que el usuario lo retire desde el tablero, porque tiene ficheros que git ignora (${lo.ignored.slice(0, 3).join(', ')}${lo.ignored.length > 3 ? '…' : ''}).`;
    }
    const r = await gitops.removeTaskRef(it.repo, { path: it.path, branch: it.branch, into: it.into });
    this.addLog(team, 'registro', `${merged}${r.ok ? i18n.t('; branch and worktree removed') : ''}`, 'Relevo', `T${task.id}`);
    await this.gitScan(team);
    this._memoryChanged();
    return `Integrado: la rama ${it.branch} de T${task.id} (${it.ahead} commit${it.ahead === 1 ? '' : 's'}${along}) está fusionada en ${it.base}${r.ok ? `, y he retirado ${r.done.join(' y ')}` : `; no he podido retirarla: ${clip(r.out, 200)}`}.`;
  }

  /**
   * From the apps: you take away one of the team's branches or worktrees (only one Relevo listed). Without
   * `force`, only a branch that loses nothing; a worktree's folder, or anything not integrated, comes back with
   * what would go (its files, size, first and last ones) for you to confirm.
   */
  async gitRemove(teamId, { repo, branch, path: dir, force = false } = {}) {
    const team = this.byId(teamId);
    if (!team) throw new Error(i18n.t('Unknown team'));
    const it = (await this.gitScan(team)).items.find((x) => x.repo === repo && (x.branch ?? null) === (branch ?? null) && (x.path ?? null) === (dir ?? null));
    if (!it) throw new Error(i18n.t("That branch or worktree is no longer there (or is not the team's)"));
    const lo = it.path && !it.missing ? await gitops.leftovers(it.path) : { dirty: 0, ignored: [] };
    const dirty = lo.dirty;
    const loses = { dirty: dirty ?? null, ahead: it.ahead ?? null, ignored: lo.ignored.slice(0, 8), ignoredN: lo.ignored.length, path: it.path ?? null, branch: it.branch ?? null };
    // Anything besides what's committed and integrated: you see what would go (the folder's files, how big, the
    // first and last ones) and confirm.
    if (!force && (dirty !== 0 || it.ahead !== 0 || lo.ignored.length || (it.path && !it.missing))) return { needsForce: true, ...loses, stats: it.path && !it.missing ? await gitops.folderStats(it.path) : null };
    const r = await gitops.removeTaskRef(it.repo, { path: it.path, branch: it.branch, into: it.into }, { force });
    if (!r.ok) return { needsForce: !force, ...loses, error: clip(r.out, 400) };
    const what = r.done.join(' y ');
    // The same for the log, as you read it there.
    const whatShown = r.done.join(i18n.tc('list', ' and '));
    const lost = [it.ahead ? i18n.tn(it.ahead, '{n} commit not integrated', '{n} commits not integrated') : '', dirty ? i18n.tn(dirty, '{n} uncommitted change', '{n} uncommitted changes') : ''].filter(Boolean).join(i18n.tc('list', ' and '));
    this.addLog(team, 'tarea', force && (dirty || it.ahead) ? i18n.t('The user removed {what} (losing {lost})', { what: whatShown, lost }) : i18n.t('The user removed {what}', { what: whatShown }), 'usuario', it.task ? `T${it.task}` : null);
    team.notes = [...(team.notes ?? []), `El usuario ha retirado ${what}${it.task ? ` (T${it.task})` : ''}.`].slice(-6);
    await this.gitScan(team);
    this._memoryChanged();
    return { removed: r.done };
  }

  // MARK: - The auditor

  /**
   * The auditor: every few hours (or when you ask), a model with fresh eyes and read-only access reviews whether
   * the team is moving towards the goal — the board, the milestones, the decisions, the log, git and the docs —
   * and the orchestrator gets its review. What you've been doing by hand with an outside AI.
   * audit: { accountId, model, effort, every (hours, 0 = only when you ask), onMilestone, orchestratorAsks }
   * It never runs on its own beyond what you chose: on a milestone and the orchestrator's questions are opt-in.
   */
  setAudit(team, audit) {
    if (!audit || !audit.accountId) { if (team.audit) team.audit = { ...team.audit, every: 0, accountId: null }; return 'La auditoría periódica está desactivada'; }
    const a = this.host.accountsById.get(String(audit.accountId).toUpperCase());
    if (!a) throw new Error(i18n.t("The auditor's account does not exist"));
    const every = Math.max(0, Math.min(48, Number(audit.every) || 0));
    const prev = team.audit ?? {};
    const flag = (v, was) => (typeof v === 'boolean' ? v : was === true);
    const onMilestone = flag(audit.onMilestone, prev.onMilestone);
    const orchestratorAsks = flag(audit.orchestratorAsks, prev.orchestratorAsks);
    const askChanged = orchestratorAsks !== (prev.orchestratorAsks === true);
    team.audit = { ...prev, accountId: a.id, model: audit.model || 'default', effort: audit.effort || null, every, onMilestone, orchestratorAsks, lastAt: prev.lastAt ?? Date.now() / 1000, lastTurns: prev.lastTurns ?? team.leadTurns ?? 0 };
    if (!orchestratorAsks) delete team.audit.asks;
    const when = [every ? `cada ${every} h` : null, onMilestone ? 'al conseguirse un hito' : null].filter(Boolean);
    const said = [
      when.length ? `Un auditor (${a.name} · ${this.host._modelName(a, team.audit.model)}) revisará el rumbo del equipo ${when.join(' y ')} y te enviará su revisión` : null,
      askChanged ? (orchestratorAsks ? 'Ya puedes consultar al auditor con <relevo:auditor>la pregunta</relevo:auditor> (solo para decisiones caras o dudas de rumbo)' : 'El usuario ya no deja consultar al auditor: no uses <relevo:auditor>; si necesitas una segunda opinión, pídesela al usuario con <relevo:pedir>') : null,
    ].filter(Boolean);
    return said.length ? said.join('. ') : null;
  }

  /** The auditor's thread (made the first time): read-only, outside the team, a fresh session for every audit. */
  _auditThread(team) {
    const h = this.host;
    const a = team.audit;
    let t = a.threadId && h.threads.get(a.threadId);
    if (!t) {
      t = h.createThread(team.projectId);
      if (!t) return null;
      t.title = `${i18n.t(ROLES.auditor.label)} · ${clip(String(team.goal ?? '').split('\n')[0], 48)}`;
      t.aiTitled = true;
      a.threadId = t.id;
      h._append(t, { id: h._uuid(), kind: 'notice', text: i18n.t("The team auditor's thread: every audit starts with a fresh session and only reads (it changes no files); its review goes to the orchestrator") });
    }
    t.auditFor = team.id;
    h.agents.get(t.id)?.close();
    h.agents.delete(t.id);
    Object.assign(t, { accountId: a.accountId, model: a.model || 'default', effort: a.effort || null, mode: 'plan', sessionId: null, sessions: {}, handoffPending: false });
    return t;
  }

  runAudit(teamId, manual = false) {
    const team = this.byId(teamId);
    if (!team) throw new Error(i18n.t('Unknown team'));
    if (!team.audit?.accountId) throw new Error(i18n.t("Choose the auditor's model first, in Edit team"));
    const old = team.audit.threadId && this.host.threads.get(team.audit.threadId);
    if (old && this._busy(old)) throw new Error(i18n.t('The auditor is already reviewing'));
    const t = this._auditThread(team);
    if (!t) throw new Error(i18n.t("The auditor's thread could not be made"));
    t.auditAsk = null;
    t.auditWait = null;
    team.audit.lastAt = Date.now() / 1000;
    team.audit.lastTurns = team.leadTurns ?? 0;
    this.host._startTurn(t, manual ? i18n.t('Team audit (asked for by the user)') : i18n.t('Periodic team audit'), false, {
      from: { name: 'Relevo', role: 'relevo', label: 'auditoría' },
      prompt: this._auditPrompt(team),
    });
    this.host._saveState();
    this.host._broadcastSnapshot();
    return {};
  }

  /**
   * The orchestrator asks the auditor something (a second opinion before a costly decision): a fresh read-only
   * session with the team's state and the question; its answer comes back to the orchestrator. While it audits or
   * answers, the next question waits its turn. The periodic audits keep their own clock.
   */
  askAuditor(team, question, by) {
    if (!team.audit?.accountId) throw new Error('el equipo no tiene auditor (el usuario lo elige en Editar equipo)');
    if (!team.audit.orchestratorAsks) throw new Error('el usuario no deja consultar al auditor; si necesitas una segunda opinión, pídesela a él con <relevo:pedir>');
    const old = team.audit.threadId && this.host.threads.get(team.audit.threadId);
    if (old && this._busy(old)) {
      team.audit.asks = [...(team.audit.asks ?? []), { text: question, by }].slice(-3);
      return 'queued';
    }
    const t = this._auditThread(team);
    if (!t) throw new Error('no se ha podido crear el hilo del auditor');
    t.auditAsk = { text: question, by };
    t.auditWait = null;
    this.host._startTurn(t, i18n.t('Question from {by} to the auditor', { by }), false, {
      from: { name: by, role: 'orchestrator', label: 'consulta' },
      prompt: this._auditPrompt(team, t.auditAsk),
    });
    this.host._saveState();
    this.host._broadcastSnapshot();
    return 'sent';
  }

  /** Due audits: N hours after the last one ended (or started, if it's still running), and only if the team has done something since. */
  // MARK: - Periodic chores
  //
  // The orchestrator has no clock: it can't «check the disk every 4 hours». A chore is a line Relevo hands it
  // every so often while the team is active; it (or you) sets them, and it decides what to do each time.

  /** Adds a chore (text + period in seconds) or takes one away by number; returns what the orchestrator hears. */
  editChores(teamOrId, { add = null, every = null, remove = null } = {}, by = 'Usuario') {
    const team = typeof teamOrId === 'string' ? this.list.find((x) => x.id === teamOrId) : teamOrId;
    if (!team) throw new Error(i18n.t('Unknown team'));
    team.chores ??= [];
    let said = null;
    if (remove != null && remove !== '') {
      const id = Number(String(remove).replace(/\D/g, ''));
      const i = team.chores.findIndex((c) => c.id === id);
      if (i < 0) throw new Error(i18n.t('There is no periodic task #{id}', { id }));
      const [gone] = team.chores.splice(i, 1);
      said = i18n.t('Periodic task #{id} removed: {text}', { id: gone.id, text: clip(gone.text, 120) });
    }
    const text = String(add ?? '').replace(/\s+/g, ' ').trim();
    if (text) {
      const sec = typeof every === 'number' ? Math.round(Math.max(CHORE_MIN, Math.min(CHORE_MAX, every))) : chorePeriod(every);
      if (!sec) throw new Error(i18n.t('Say how often: cada="4h", cada="30m" or cada="1d"'));
      if (team.chores.length >= CHORES_MAX) throw new Error(i18n.t('There are already {n} periodic tasks: remove one first', { n: CHORES_MAX }));
      team.nextChore = (team.nextChore ?? 0) + 1;
      const chore = { id: team.nextChore, text: clip(text, 600), every: sec, lastAt: Date.now() / 1000, by };
      team.chores.push(chore);
      said = i18n.t('Periodic task #{id} ({every}): {text}', { id: chore.id, every: choreEveryShown(sec), text: clip(chore.text, 160) });
    }
    if (!said) throw new Error(i18n.t('Nothing to add or to remove'));
    this.addLog?.(team, 'tarea', said, by);
    this.host._saveState?.();
    this.host._broadcastSnapshot?.();
    return said;
  }

  /** Hands the orchestrator each chore that is due. Not while the team is paused or done: it comes when it resumes. */
  watchChores(now = Date.now() / 1000) {
    for (const team of this.list) {
      if (team.status !== 'active' || !team.chores?.length) continue;
      const lead = team.members.find((m) => m.role === 'orchestrator');
      if (!lead || !this.host.threads.get(lead.threadId)) continue;
      const due = team.chores.filter((c) => now - (c.lastAt ?? 0) >= c.every);
      if (!due.length) continue;
      for (const c of due) c.lastAt = now;
      const text = `${due.map((c) => `#${c.id} (${choreEvery(c.every)}): ${c.text}`).join('\n')}\n\n(Te lo recuerda Relevo porque toca; tú decides qué hacer y a quién encargarlo. Si ya no hace falta: <relevo:periodica quitar="${due[0].id}"/>.)`;
      try { this._deliver(team, lead, text, { name: 'Relevo', role: 'relevo', label: due.length > 1 ? 'tareas periódicas' : 'tarea periódica' }); } catch (e) { this.host.log?.(i18n.t('periodic tasks: {error}', { error: e.message })); }
      this.host._saveState?.();
    }
  }

  watchAudits(now = Date.now() / 1000) {
    for (const team of this.list) {
      const a = team.audit;
      if (!a?.accountId || !(a.every > 0) || team.status !== 'active') continue;
      if (now - (a.lastAt ?? 0) < a.every * 3600) continue;
      if ((team.leadTurns ?? 0) - (a.lastTurns ?? 0) < 3) continue;
      const t = a.threadId && this.host.threads.get(a.threadId);
      if (t && this._busy(t)) continue;
      try { this.runAudit(team.id); } catch (e) { this.host.log?.(i18n.t('audit: {error}', { error: e.message })); }
    }
  }

  _auditPrompt(team, ask = null) {
    const h = this.host;
    const project = h.projects().find((p) => p.id === team.projectId);
    const lead = team.members.find((m) => m.role === 'orchestrator');
    const reports = team.members.filter((m) => m !== lead && m.lastReport).map((m) => `- ${m.name} (${new Date(m.lastReport.at * 1000).toLocaleString('es-ES', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}): ${m.lastReport.text}`);
    const previous = this.ledger.recent(team.id, { kinds: ['auditoria'], limit: 1 })[0];
    let git = '';
    try { git = project?.path ? gitops.workState(project.path) ?? '' : ''; } catch {}
    this.gitScan(team).catch(() => {}); // the board's branches, for its next look
    try { const wts = project?.path ? gitops.worktrees?.(project.path) : null; if (wts?.length) git += `\n- Worktrees (${wts.length}): ${wts.slice(0, 20).map((w) => `${w.branch ?? '?'} → ${w.path}`).join(' · ')}`; } catch {}
    return `<relevo_auditoria>
Eres el AUDITOR de un equipo de agentes de IA (un orquestador que reparte el trabajo, ejecutores y quizá un investigador) que trabaja en ${project?.path ?? 'el proyecto'}, coordinado desde Relevo. No formas parte del equipo ni das órdenes: revisas con ojos frescos si el trabajo avanza hacia el objetivo y propones cómo reconducirlo. Solo lees: no modifiques ficheros, no hagas commits ni ejecutes nada que cambie el estado.

Equipo:
${team.members.map((m) => rosterLine(h, team, m)).join('\n')}

Objetivo del usuario:
${team.goal}
${milestonesBlock(team, false, { active: this.activeMilestones(team) })}${decisionsBlock(team)}
${this.boardText(team, 15)}${reports.length ? `Último informe de cada agente:\n${reports.join('\n')}\n` : ''}${this.logText(team, 20)}${lead ? userSaidBlock(h, lead) : ''}${previous ? `\nTu auditoría anterior (${new Date(previous.ts * 1000).toLocaleString('es-ES', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}${previous.ref ? `, entera en ${previous.ref}` : ''}): comprueba qué se ha hecho de lo que proponías.\n${clip(previous.text, 3000)}\n` : ''}${git ? `\nGit en la carpeta del proyecto:\n${git}\n` : ''}
Contrasta lo que dicen los informes con el repositorio (git log, docs/, PROGRESS.md, docs/reviews/, ${DECISIONS_DIR}/registro.md): no te fíes solo de lo que te cuentan.

${ask ? `${ask.by} (el orquestador) te consulta:
«${ask.text}»

Responde a eso en un único mensaje (unos 1.000-3.000 caracteres, sin tablas), para el orquestador: primero tu respuesta en una línea («Respuesta: …»), después la evidencia que la apoya (commits, ficheros, registro, resultados) y qué harías. Si ves algo más urgente que lo que pregunta, dilo al final en una línea. No hace falta una auditoría completa.
` : `Tu respuesta es un único mensaje (unos 3.000-5.000 caracteres, sin tablas), para el orquestador. Empieza por la conclusión y da a cada apartado su encabezado («## 1. Avance real», «## 2. Desvíos»…): el orquestador recibe la conclusión y la lista de encabezados, y lee entero en el fichero el apartado que va a tratar.
Conclusión: una línea: ¿el equipo avanza hacia el objetivo? ¿Qué es lo más importante ahora?
1. Avance real desde la auditoría anterior, con evidencia (commits, ficheros, resultados comprobados).
2. Desvíos: tareas o líneas de trabajo que no sirven al hito en curso, repetidas, o abandonadas a medias; tareas del tablero que deberían cerrarse.
3. Riesgos y bloqueos, incluido lo que espera al usuario.
4. Prioridades: de 3 a 5 acciones concretas, en orden, con quién debería hacerlas y cómo se comprueba cada una.
5. Hitos: si conviene dividir, reordenar o cerrar alguno, propónlo.
6. Orden: documentos de estado o seguimiento duplicados o desfasados, worktrees y ramas abandonados o ya integrados: qué se puede consolidar o limpiar (propónlo; no borres nada).
`}</relevo_auditoria>`;
  }

  /**
   * The auditor's permission requests, answered at once: nobody is there to answer them (an audit runs at night
   * as well), and one left waiting loses the audit. Reads go (files, searches, git history, the web); what writes,
   * deletes, builds or starts something, or what the guard would stop, is refused with what to do instead. Its
   * questions are skipped, and a plan it hands in (Claude's plan mode) is its review.
   */
  auditApproval(t, req, held = null) {
    const opt = (allow) => (req.options ?? []).find((o) => o.isAllow === allow && !/always|siempre|session|sesi/i.test(`${o.id} ${o.label}`))?.id ?? (req.options ?? []).find((o) => o.isAllow === allow)?.id ?? (allow ? 'allow' : 'deny');
    const deny = (note) => { req.respond(opt(false), null, note); return 'denied'; };
    if (req.questions?.length) return deny('Eres el auditor y nadie va a responder preguntas ahora: decide con lo que tienes y, si algo queda en duda, dilo en tu auditoría.');
    const tool = String(req.toolName ?? '');
    if (/^ExitPlanMode$/i.test(tool)) {
      const plan = String(req.input?.plan ?? '').trim();
      if (plan) t.auditPlan = plan;
      return deny('Recibido: eso es tu auditoría. No hace falta nada más; termina aquí.');
    }
    // Antigravity (headless) asks afterwards, to run again what it denied: the denied actions are in its text.
    const raw = req.input?.command ?? req.command ?? (/^agy$/i.test(tool) ? req.text : '') ?? '';
    const cmd = raw ? String(shellCommand(raw) ?? raw) : '';
    // ACP agents name a tool by its kind: read, search, fetch and think only read.
    const readTool = /^(Read|Glob|Grep|LS|WebSearch|WebFetch|NotebookRead|TodoWrite|Task|Agent|search|fetch|think)$/i.test(tool);
    const ok = !held && (cmd ? isReadOnlyCommand(cmd) || !writesSomething(cmd) : readTool);
    if (ok) { req.respond(opt(true)); return 'allowed'; }
    return deny(`Eres el auditor y solo lees: ${held ? `Relevo lo detiene (${held.reason})` : cmd ? 'ese comando escribe, compila o arranca algo' : `${tool || 'esa herramienta'} cambia cosas`}. Sigue con lecturas: git log/show/diff, rg, cat, ls, Read.`);
  }

  /** The audit is in: to the ledger, to a file in the project, to the orchestrator, and a notice for you. */
  onAuditFinished(t, { messages = [], errors = [] } = {}, late = false) {
    // A CLI that fails may say the error as its reply too («Claude Code can't use your Claude subscription…»):
    // that is an error, never the review.
    const failed = new Set(errors.map((e) => String(e).trim()).filter(Boolean));
    messages = messages.filter((m) => !failed.has(String(m).trim()));
    const team = this.byId(t.auditFor);
    if (!team) return;
    const h = this.host;
    const ask = t.auditAsk;
    // A turn that ends with nothing to say and no error may carry on by itself (some agents end a turn between
    // two steps, and pick up again): what it still owes is waited for, not given up on, and stays an answer to
    // the orchestrator's question if it was one (not a periodic audit that would reach you).
    const said = withoutOrders(researchReport(messages)).trim() || String(t.auditPlan ?? '').trim();
    if (!said && !errors.length && !late) {
      const wait = t.auditWait = {};
      const timer = setTimeout(() => {
        if (t.auditWait !== wait) return;
        t.auditWait = null;
        if (!h._rt(t)?.isRunning) this.onAuditFinished(t, {}, true);
      }, AUDIT_EMPTY_WAIT * 1000);
      timer.unref?.();
      return;
    }
    t.auditWait = null;
    t.auditAsk = null;
    // The next one counts from now: an audit that ran late doesn't make another one due at once (an answer to
    // the orchestrator's question doesn't move the periodic audits).
    if (team.audit && !ask) { team.audit.lastAt = Date.now() / 1000; team.audit.lastTurns = team.leadTurns ?? 0; }
    // The next question waiting for it, once this one is in.
    const next = () => {
      const q = team.audit?.asks?.shift();
      if (q) setTimeout(() => { try { this.askAuditor(team, q.text, q.by); } catch (e) { h.log?.(i18n.t('question to the auditor: {error}', { error: e.message })); } }, 0);
    };
    const report = said;
    t.auditPlan = null;
    const lead = team.members.find((m) => m.role === 'orchestrator');
    const leadThread = this._lead(team);
    if (!report) {
      if (leadThread) { h._append(leadThread, { id: h._uuid(), kind: 'notice', text: `${ask ? i18n.t('The question to the auditor did not end well') : i18n.t('The audit did not end well')}${errors.length ? `: ${clip(errors.at(-1), 200)}` : ''}` }); h._changed(leadThread); }
      next();
      return;
    }
    // Whole on disk, so the log's copy and a message past LONG_MAX can say where to read it all.
    const kept = this._keepAudit(team, ask ? 'respuesta' : 'auditoria', ask ? `${i18n.t('Question from {by}: "{text}"', { by: ask.by, text: ask.text })}\n\n${report}` : report);
    const where = kept ?? 'el hilo del auditor (pídeselo al usuario)';
    if (ask) {
      this.addLog(team, 'auditoria', `${i18n.t('Question from {by}: "{text}"', { by: ask.by, text: clip(ask.text, 400) })}\n\n${report}`, 'Auditor', kept);
      const text = report.length <= ANSWER_WHOLE_MAX || !kept ? wholeText(report, where) : indexedText('Respuesta del auditor a tu consulta', report, kept);
      if (lead) this._deliver(team, lead, text, { threadId: t.id, name: 'Auditor', role: 'auditor', label: 'respuesta' });
      next();
      h._saveState();
      h._broadcastSnapshot();
      return;
    }
    this.addLog(team, 'auditoria', report, 'Auditor', kept);
    const conclusion = clip((/^\s*[*_#>\- ]*conclusi[oó]n:?\**\s*(.+)$/im.exec(report)?.[1] ?? report.split('\n').find((l) => l.trim()) ?? '').trim(), 240);
    if (lead) {
      this._deliver(team, lead, `${kept ? indexedText('Auditoría nueva', report, kept) : wholeText(report, where)}\n\n(Revisión independiente del rumbo; la tienes también con <relevo:buscar>auditoría</relevo:buscar>. Contrástala con el tablero y los hitos: corrige prioridades, tareas e hitos en lo que tenga razón; si discrepas en algo importante, díselo al usuario con <relevo:pedir>.)`, { threadId: t.id, name: 'Auditor', role: 'auditor', label: 'auditoría' });
    }
    if (leadThread) this._attention(leadThread, 'auditoria', i18n.t('Audit: {conclusion}', { conclusion }));
    next();
    h._saveState();
    h._broadcastSnapshot();
  }

  /**
   * An audit or an answer of the auditor, whole, in the project's ${DECISIONS_DIR}/${AUDITS_DIR} (kept out of git): its
   * path, or null when the team has no project folder or it can't be written.
   */
  _keepAudit(team, kind, text) {
    const dir = this._decisionsDir(team);
    if (!dir) return null;
    try {
      const folder = path.join(dir, AUDITS_DIR);
      fs.mkdirSync(folder, { recursive: true });
      this._ignoreInGit(path.dirname(dir));
      const stamp = new Date().toLocaleString('sv-SE').slice(0, 19).replace(/[-:]/g, '').replace(' ', '-');
      let file = path.join(folder, `${stamp}-${kind}.md`);
      for (let n = 2; fs.existsSync(file); n++) file = path.join(folder, `${stamp}-${kind}-${n}.md`);
      fs.writeFileSync(file, `${String(text ?? '').trim()}\n`);
      return file;
    } catch (e) { this.host.log?.(i18n.t('log to disk: {error}', { error: e.message })); return null; }
  }

  _lead(team) {
    const m = team.members.find((x) => x.role === 'orchestrator');
    return m ? this.host.threads.get(m.threadId) : null;
  }

  _toLead(team, from, kind, text) {
    const lead = team.members.find((m) => m.role === 'orchestrator');
    if (!lead) return null;
    // Its pending order comes back with its report: the orchestrator decides with fresh information.
    if (from.parked && !from.parked.offered) {
      const at = new Date(from.parked.at * 1000).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
      text += `\n\n(Pendiente para ${from.name} desde las ${at}, no se le pudo dar porque estaba trabajando: «${clip(from.parked.text.replace(/\s+/g, ' '), 300)}». Si en esta respuesta no le das otra orden, Relevo se la entrega tal cual al terminar tu turno.)`;
      from.parked.offered = true;
    }
    const res = this._deliver(team, lead, text, { threadId: from.threadId, name: from.name, role: from.role, label: kind });
    if (['sent', 'queued', 'held'].includes(res)) from.lastToLeadAt = Date.now() / 1000;
    this.host.log?.(i18n.t('team: {kind} from {from} → {to}: {result}', { kind, from: from.name, to: lead.name, result: res }));
    return res;
  }

  /**
   * The orchestrator's <relevo:ejecutar>: commands it already wrote in full, run by Relevo with no agent and no
   * model call. Its orders go one after another (two uploads at once would fight over the console), the long ones
   * it marks (pesada="sí": a build, QEMU) in a queue of their own, so an upload never waits behind a build; and what
   * came of each one goes back to it. A line the guard would hold runs nothing: that's an executor's, with its
   * permission. `quiet` (avisa="si falla"): what went well starts no turn, it's kept for the orchestrator's next one
   * (_keepRun); whatever didn't is told at once, as always.
   */
  runOrder(team, lead, lines, { worktree = null, minutes = RUN_MINUTES, want = null, heavy = false, quiet = false } = {}) {
    const h = this.host;
    const leadThread = h.threads.get(lead.threadId);
    const projectPath = leadThread?.projectPath ?? null;
    const cwd = worktree ?? projectPath;
    const tell = (text) => this._deliver(team, lead, text, { name: 'Relevo', role: 'relevo', label: 'ejecución' });
    if (!cwd) { tell('No he ejecutado nada: el equipo no tiene carpeta de proyecto.'); return null; }
    // Read-only («plan») is what you chose for it: no command of its own runs then, through an agent or not.
    if (leadThread?.mode === 'plan') { tell('No he ejecutado nada: tu hilo está en modo solo lectura. Dale los comandos a un ejecutor en una tarea.'); return null; }
    const no = refusal(lines, { roots: guardRoots({ projectPath, worktreePath: worktree }), cwd });
    if (no) {
      tell(`No he ejecutado nada: «${clip(no.line, 300)}» tendría que decidirlo ${no.userOnly ? 'el usuario' : 'alguien'} (${no.reason}). ${no.userOnly ? 'Si de verdad hace falta, pídeselo al usuario con <relevo:pedir>.' : 'Dáselo a un ejecutor en una tarea: su permiso pasará por ti como siempre.'}`);
      return null;
    }
    const job = { id: (team.nextRun = (team.nextRun ?? 0) + 1), lines, cwd, minutes, want, heavy, quiet, at: Date.now() / 1000 };
    // Kept with the team until it ends: a run cut by a restart is told to the orchestrator when Relevo is back.
    team.runsOpen = [...(team.runsOpen ?? []), { id: job.id, what: clip(lines.join(' ; '), 160), at: job.at, started: false, ...(quiet ? { quiet } : {}) }];
    const r = this._runsOf(team);
    const lane = r.lanes[heavy ? 'heavy' : 'light'];
    const ahead = lane.n++;
    r.orders++;
    if (leadThread) {
      const waits = heavy ? i18n.t('Long command run no. {id} waits for the long one before', { id: job.id }) : i18n.t('Command run no. {id} waits for the one before', { id: job.id });
      const task = heavy && !ahead ? this._heavyBusy(team) : null;
      h._append(leadThread, { id: h._uuid(), kind: 'notice', text: ahead ? waits : task ? i18n.t('Long command run no. {id} waits for T{task} of {name} to end', { id: job.id, task: task.task, name: task.owner }) : i18n.tn(lines.length, 'Relevo is running the command of order no. {id}…', 'Relevo is running the {n} commands of order no. {id}…', { id: job.id }) });
      h._changed(leadThread);
    }
    h._saveState?.();
    lane.tail = lane.tail.then(() => this._runJob(team, lead, job)).catch((e) => {
      h.log?.(i18n.t('team: command run no. {id}: {error}', { id: job.id, error: e.message }));
      tell(`La ejecución n.º ${job.id} no ha podido terminar: ${clip(e.message, 400)}.`);
    }).finally(() => {
      lane.n--;
      r.orders--;
      team.runsOpen = (team.runsOpen ?? []).filter((x) => x.id !== job.id);
      h._saveState?.();
    });
    return job.id;
  }

  async _runJob(team, lead, job) {
    const h = this.host;
    // A long order waits for the heavy task going on (its executor building, its check), as long as HEAVY_WAIT_MAX.
    if (job.heavy && this._heavyBusy(team)) {
      const r = this._runsOf(team);
      const ctl = new AbortController();
      r.stop.add(ctl);
      const end = await this._waitHeavy(team, { signal: ctl.signal }).finally(() => r.stop.delete(ctl));
      if (end?.aborted) return;
      if (end?.timeout) {
        this._deliver(team, lead, `Ejecución n.º ${job.id}: no he ejecutado nada. T${end.timeout.task} de ${end.timeout.owner} es pesada y sigue en curso tras ${took(this._heavyWaitMs ?? HEAVY_WAIT_MAX)} de espera, y no junto dos cosas pesadas. Si ya no compila, ciérrala o páusala, y vuelve a pedirla.`, { name: 'Relevo', role: 'relevo', label: 'ejecución' });
        return;
      }
    }
    const open = (team.runsOpen ?? []).find((x) => x.id === job.id);
    if (open) open.started = true;
    // The code the folder has as its turn comes (an order waiting may find it moved), with the commit it asked for.
    const src = await (this._source ?? gitops.sourceAsync)(job.cwd, job.want).catch(() => null);
    const wrong = job.want ? sourceRefusal(job.want, src, job.cwd) : null;
    if (wrong) {
      h.log?.(i18n.t('team: command run no. {id}: {error}', { id: job.id, error: `commit=${job.want}: ${wrong}` }));
      this._deliver(team, lead, `Ejecución n.º ${job.id}: no he ejecutado nada. ${wrong[0].toUpperCase()}${wrong.slice(1)}`, { name: 'Relevo', role: 'relevo', label: 'ejecución' });
      return;
    }
    const dir = this._runDir(h.threads.get(lead.threadId)?.projectPath);
    const logFile = dir ? path.join(dir, `${job.id}.log`) : null;
    const ctl = new AbortController();
    this._runsOf(team).stop.add(ctl);
    try {
      const res = await (this._runner ?? runLines)(job.lines, { cwd: job.cwd, env: this._runEnv(), minutes: job.minutes, logFile, signal: ctl.signal });
      h.log?.(i18n.t('team: command run no. {id}: {ok} of {n} commands, {seconds} s', { id: job.id, ok: res.steps.filter((s) => s.code === 0).length, n: job.lines.length, seconds: Math.round(res.ms / 1000) }));
      const wentWell = res.failed === null && !res.timedOut && !res.aborted && res.steps.length === job.lines.length;
      if (job.quiet && wentWell) this._keepRun(team, lead, job, runText(job, res, logFile, src), logFile);
      else this._deliver(team, lead, runText(job, res, logFile, src), { name: 'Relevo', role: 'relevo', label: 'ejecución' });
    } finally { this._runsOf(team).stop.delete(ctl); }
  }

  /**
   * A run that went well and nobody has to act on (avisa="si falla"): its result stays with the team, through a
   * restart too, until a turn of the orchestrator's brings it (promptPrefix) and the orchestrator answers (runsRead).
   */
  _keepRun(team, lead, job, text, logFile) {
    const h = this.host;
    const short = `Ejecución n.º ${job.id}: bien («${clip(job.lines.join(' ; '), 160)}»).${logFile ? ` Log entero: ${logFile}` : ''}`;
    team.runsKept = [...(team.runsKept ?? []), { id: job.id, text, short, at: Date.now() / 1000 }];
    const t = h.threads.get(lead.threadId);
    if (t) {
      h._append(t, { id: h._uuid(), kind: 'notice', text: i18n.t('Command run no. {id} went well: the orchestrator reads it with its next message', { id: job.id }) });
      h._changed(t);
    }
    h._saveState?.();
  }

  /**
   * The runs kept for the orchestrator, as its next turn brings them: the latest ones whole, the rest (past
   * KEPT_RUNS_CHARS) in a line with their log. They stay kept until it answers. Not in its handoff note's turn.
   */
  _keptRunsText(team, member) {
    const kept = team.runsKept ?? [];
    if (!kept.length || member.role !== 'orchestrator' || member.noteRequested) return '';
    let room = KEPT_RUNS_CHARS;
    const texts = [...kept].reverse().map((k) => { room -= k.text.length; return room >= 0 ? k.text : k.short; }).reverse();
    return `(Relevo: ${kept.length === 1 ? 'esta ejecución que pediste con avisa="si falla" ha ido bien' : `estas ${kept.length} ejecuciones que pediste con avisa="si falla" han ido bien`}; no hace falta que contestes a esto.\n${texts.join('\n')})\n\n`;
  }

  /** The kept runs a turn of this thread is about to bring: their numbers, or null. */
  runsFor(thread) {
    const team = this.of(thread);
    const member = this.memberOf(thread);
    return team && member && this._keptRunsText(team, member) ? team.runsKept.map((k) => k.id) : null;
  }

  /** The orchestrator is answering a turn that brought them: it has them, and they're no longer kept. */
  runsRead(thread, ids) {
    const team = this.of(thread);
    if (!team?.runsKept?.length) return;
    team.runsKept = team.runsKept.filter((k) => !ids.includes(k.id));
    this.host._saveState?.();
  }

  /**
   * Commands Relevo was running when it stopped: the orchestrator reads so with its next message (nothing came back),
   * or at once where it was to hear only of a failure (afterRestart): its silence would read as success.
   */
  _noteCutRuns() {
    for (const team of this.list) {
      const quiet = (team.runsOpen ?? []).filter((x) => x.quiet);
      if (quiet.length) {
        team.cutRuns = [...(team.cutRuns ?? []), ...quiet.map((x) => (x.started === false
          ? `La ejecución n.º ${x.id} («${x.what}») no llegó a empezar: Relevo se reinició mientras esperaba su turno. Vuelve a pedirla si sigue haciendo falta.`
          : `La ejecución n.º ${x.id} («${x.what}») se cortó porque Relevo se reinició mientras corría: no se sabe si acabó. Mira su log en .relevo/ejecuciones antes de repetirla.`))];
        team.runsOpen = team.runsOpen.filter((x) => !x.quiet);
      }
      const all = team.runsOpen ?? [];
      if (!all.length) continue;
      const list = (xs) => xs.map((x) => `n.º ${x.id} («${x.what}»)`).join(', ');
      // An order that ran when Relevo stopped (its log says how far it got), or one still waiting its turn.
      const cut = all.filter((x) => x.started !== false);
      const waiting = all.filter((x) => x.started === false);
      if (cut.length) {
        const one = cut.length === 1;
        team.notes = [...(team.notes ?? []), `${one ? 'La ejecución' : 'Las ejecuciones'} ${list(cut)} ${one ? 'se cortó' : 'se cortaron'} porque Relevo se reinició mientras ${one ? 'corría' : 'corrían'}: no te llegó su resultado. Mira su log en .relevo/ejecuciones antes de ${one ? 'repetirla' : 'repetirlas'}.`].slice(-6);
      }
      if (waiting.length) {
        const one = waiting.length === 1;
        team.notes = [...(team.notes ?? []), `${one ? 'La ejecución' : 'Las ejecuciones'} ${list(waiting)} no ${one ? 'llegó' : 'llegaron'} a empezar: Relevo se reinició mientras ${one ? 'esperaba' : 'esperaban'} su turno. Vuelve a pedir${one ? 'la' : 'las'} si sigue${one ? '' : 'n'} haciendo falta.`].slice(-6);
      }
      team.runsOpen = [];
    }
  }

  /** What a team has running by Relevo's hand (orders and checks): the watchdog doesn't call a team waiting for them stopped. */
  _runsOf(team) {
    const all = (this._runs ??= new Map());
    // Two queues, each one order at a time: the long orders (pesada="sí") and the rest.
    if (!all.has(team.id)) all.set(team.id, { lanes: { light: { tail: Promise.resolve(), n: 0 }, heavy: { tail: Promise.resolve(), n: 0 } }, orders: 0, checks: 0, stop: new Set() });
    return all.get(team.id);
  }
  _running(team) { const r = this._runs?.get(team.id); return !!r && r.orders + r.checks > 0; }

  /**
   * The heavy thing going on in a team, other than `except`'s own work: a task marked pesada="sí" its executor is
   * on (or that waits, parked, to be given to it) or that task's check. A member waiting (esperando) or blocked
   * isn't building. → { task, owner, check } or null.
   */
  _heavyBusy(team, except = null) {
    const r = this._runs?.get(team.id);
    for (const id of team.heavyTasks ?? []) {
      const t = this.ledger.task(team.id, id);
      if (!t || (except && t.owner === except.name)) continue;
      if (r?.heavyChecks?.has(id)) return { task: id, owner: t.owner, check: true };
      const m = findMember(team, t.owner);
      if (!m) continue;
      const working = t.state === 'en curso' && m.taskId === id && !['esperando', 'bloqueado'].includes(m.task?.state);
      const parked = t.state === 'pendiente' && taskIdOf(m.parked) === id;
      if (working || parked) return { task: id, owner: t.owner, check: false };
    }
    return null;
  }

  /** Something heavy going on or waiting its turn, for a heavy task about to go to `to`. */
  _heavyQueueBusy(team, to) {
    return (this._runs?.get(team.id)?.lanes.heavy.n ?? 0) > 0 || !!this._heavyBusy(team, to);
  }

  /** Waits until nothing heavy goes on (but `except`'s own). → null, { aborted }, or { timeout: what went on }. */
  async _waitHeavy(team, { signal = null, except = null } = {}) {
    const until = Date.now() + (this._heavyWaitMs ?? HEAVY_WAIT_MAX);
    for (;;) {
      const busy = this._heavyBusy(team, except);
      if (!busy) return null;
      if (signal?.aborted) return { aborted: true };
      if (Date.now() >= until) return { timeout: busy };
      await this._sleep(this._heavyPollMs ?? 15_000, signal);
    }
  }

  _sleep(ms, signal = null) {
    return new Promise((res) => {
      const t = setTimeout(res, ms);
      t.unref?.();
      signal?.addEventListener('abort', () => { clearTimeout(t); res(); }, { once: true });
    });
  }

  /**
   * A heavy task while something heavy goes on: kept with the team (through a restart too) and given, as the
   * orchestrator wrote it, once that ends. It's told with its next message, without a turn of its own.
   */
  _deferHeavy(team, lead, to, o) {
    const h = this.host;
    const busy = this._heavyBusy(team, to);
    const why = busy ? `T${busy.task} de ${busy.owner}${busy.check ? ' (su comprobación)' : ''}` : 'lo pesado que va antes (una ejecución larga u otra tarea pesada)';
    const entry = { id: h._uuid(), order: { type: o.type, to: to.name, body: o.body, attrs: o.attrs ?? {} }, at: Date.now() / 1000 };
    team.heavyWaiting = [...(team.heavyWaiting ?? []), entry];
    team.notes = [...(team.notes ?? []), `Tu tarea pesada para ${to.name} («${clip(oneLine(o.body), 120)}») espera a que acabe ${why}: dos cosas pesadas no van a la vez. Se la doy en cuanto termine; no la repitas.`].slice(-6);
    const lt = h.threads.get(lead.threadId);
    if (lt) {
      h._append(lt, { id: h._uuid(), kind: 'notice', text: busy ? i18n.t('The heavy task for {name} waits for T{task} of {owner} to end', { name: to.name, task: busy.task, owner: busy.owner }) : i18n.t('The heavy task for {name} waits for the heavy work before it', { name: to.name }) });
      h._changed(lt);
    }
    h._saveState?.();
    this._queueHeavyTask(team, entry);
  }

  /** A kept heavy task, in the long orders' queue: when its turn comes and nothing heavy goes on, it's given. */
  _queueHeavyTask(team, entry, delay = 0) {
    const h = this.host;
    const r = this._runsOf(team);
    const lane = r.lanes.heavy;
    lane.n++;
    r.orders++;
    const ctl = new AbortController();
    r.stop.add(ctl);
    lane.tail = lane.tail.then(async () => {
      if (delay) await this._sleep(delay, ctl.signal);
      const to = findMember(team, entry.order.to);
      const end = ctl.signal.aborted ? { aborted: true } : await this._waitHeavy(team, { signal: ctl.signal, except: to });
      if (end?.aborted) return;
      team.heavyWaiting = (team.heavyWaiting ?? []).filter((x) => x.id !== entry.id);
      const lead = team.members.find((m) => m.role === 'orchestrator');
      if (!lead || !to) return;
      if (end?.timeout) {
        this._deliver(team, lead, `No he dado a ${to.name} tu tarea pesada («${clip(oneLine(entry.order.body), 120)}»): T${end.timeout.task} de ${end.timeout.owner} es pesada y sigue en curso tras ${took(this._heavyWaitMs ?? HEAVY_WAIT_MAX)} de espera. Si ya no compila, ciérrala o páusala, y vuelve a darla.`, { name: 'Relevo', role: 'relevo', label: 'aviso' });
        return;
      }
      this._order(team, lead, { ...entry.order, heavyGo: true });
    }).catch((e) => h.log?.(i18n.t('team: heavy task for {name}: {error}', { name: entry.order.to, error: e.message })))
      .finally(() => { lane.n--; r.orders--; r.stop.delete(ctl); h._saveState?.(); });
  }

  /** Heavy tasks kept when Relevo stopped: back in the queue, a moment after it starts. */
  _resumeHeavyWaiting() {
    for (const team of this.list) for (const entry of team.heavyWaiting ?? []) this._queueHeavyTask(team, entry, this._heavyPollMs ?? 15_000);
  }

  /** Stops what Relevo is running for a team (or for all of them). */
  stopRuns(team = null) {
    for (const [id, r] of this._runs ?? []) if (!team || id === team.id) for (const ctl of r.stop) ctl.abort();
  }

  /** The commands' environment: the agents' own (the host's, with what you set for them), never asking for anything. */
  _runEnv() {
    return { ...(this.host.config?.agentEnv ?? process.env), GIT_TERMINAL_PROMPT: '0', PYTHONIOENCODING: 'utf-8' };
  }

  /** Where the logs of what Relevo runs go: inside the project (.relevo/ejecuciones, kept out of git), or the host's data. */
  _runDir(projectPath) {
    if (projectPath && gitops.exclude(projectPath, '/.relevo/')) return path.join(projectPath, '.relevo', 'ejecuciones');
    return this.host.config?.dataDir ? path.join(this.host.config.dataDir, 'ejecuciones') : null;
  }

  /** The check a member's task runs when it's reported done: its own (comprobar="…" on the task), else the team's. */
  _checkFor(team, member, taskId) {
    if (member.role !== 'executor' || !taskId) return null;
    const lead = team.members.find((m) => m.role === 'orchestrator');
    if (lead && this.host.threads.get(lead.threadId)?.mode === 'plan') return null;
    const own = team.taskChecks?.[taskId];
    if (own != null) return /^(no|ninguna|none|false)$/i.test(String(own).trim()) ? null : { lines: commandLines(own), minutes: team.check?.minutes ?? CHECK_MINUTES };
    if (!team.check?.lines?.length) return null;
    if (team.check.for?.length && !team.check.for.some((n) => findMember(team, n) === member)) return null;
    return { lines: team.check.lines, minutes: team.check.minutes ?? CHECK_MINUTES };
  }

  /** Runs a task's check where its executor worked; → the line its report carries. */
  async _runCheck(team, member, thread, taskId, check) {
    const projectPath = thread.worktree?.repo ?? thread.projectPath;
    const worktree = thread.worktree?.path ?? null;
    const cwd = worktree ?? thread.projectPath;
    const lines = check.lines.map((l) => l.replaceAll('{tarea}', String(taskId)));
    if (!lines.length || !cwd) return `(Relevo no ha podido ejecutar la comprobación de T${taskId}: ${cwd ? 'no tiene ningún comando' : 'no sé en qué carpeta'}.)`;
    const no = refusal(lines, { roots: guardRoots({ projectPath, worktreePath: worktree }), cwd });
    if (no) return `(Relevo no ha ejecutado la comprobación de T${taskId}: «${clip(no.line, 200)}» tendría que decidirlo alguien (${no.reason}).)`;
    const dir = this._runDir(projectPath);
    const logFile = dir ? path.join(dir, `T${taskId}-comprobacion.log`) : null;
    const r = this._runsOf(team);
    const ctl = new AbortController();
    r.checks++;
    r.stop.add(ctl);
    // A heavy task's check (a gate on QEMU) is heavy too: what waits for the task waits for it.
    const heavy = (team.heavyTasks ?? []).includes(taskId);
    if (heavy) (r.heavyChecks ??= new Set()).add(taskId);
    try {
      // What it checks over: the branch and commit its executor left, and whether it committed its work.
      const src = await (this._source ?? gitops.sourceAsync)(cwd).catch(() => null);
      const res = await (this._runner ?? runLines)(lines, { cwd, env: this._runEnv(), minutes: check.minutes, logFile, signal: ctl.signal });
      this.host.log?.(i18n.t('team: check of T{id}: {result}', { id: taskId, result: res.failed === null && !res.timedOut ? 'ok' : 'failed' }));
      return checkText(taskId, res, logFile, worktree ? cwd : null, src);
    } finally { r.checks--; r.stop.delete(ctl); if (heavy) r.heavyChecks.delete(taskId); }
  }

  /**
   * The outbox: each message the orchestrator sent and what became of it. Its next message carries what changed
   * («entregada», «en cola», «pendiente»…), so it never has to guess whether something arrived.
   */
  _sent(team, type, to, body, result) {
    const h = this.host;
    const entry = { id: (team.nextOut = (team.nextOut ?? 0) + 1), type, to: to.name, what: clip(oneLine(body), 90), at: Date.now() / 1000, result };
    // In a queue: which entry, to tell when it's read.
    if (result === 'queued') entry.queueId = h.threads.get(to.threadId)?.queued.find((q) => q.team)?.id ?? null;
    if (result === 'parked' && to.parked) to.parked.outId = entry.id;
    team.outbox = [...(team.outbox ?? []), entry].slice(-30);
    if (['sent', 'queued', 'parked'].includes(result)) team.nudges = 0; // work is moving again
    h.log?.(i18n.t('team: {type} → {to}: {result}', { type, to: to.name, result }));
    return { type, to: to.name, result };
  }

  /** Outbox lines the orchestrator hasn't read yet; a queued one reads «entregada» once its turn takes it. */
  _outboxNews(team) {
    const h = this.host;
    const lines = [];
    for (const e of team.outbox ?? []) {
      if (e.result === 'queued' || e.result === 'parked') {
        const m = findMember(team, e.to);
        const t = m && h.threads.get(m.threadId);
        const stillQueued = e.result === 'queued' && t?.queued.some((q) => q.id === e.queueId);
        const stillParked = e.result === 'parked' && m?.parked?.outId === e.id;
        if (!stillQueued && !stillParked) { e.result = 'sent'; e.shown = false; }
      }
      if (e.shown) continue;
      e.shown = true;
      lines.push(`${new Date(e.at * 1000).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })} ${e.type} → ${e.to} («${e.what}»): ${RESULT[e.result] ?? e.result}`);
    }
    return lines.slice(-8);
  }

  _order(team, lead, o) {
    const h = this.host;
    const leadThread = h.threads.get(lead.threadId);
    const executors = team.members.filter((m) => m.role === 'executor');
    const researcher = team.members.find((m) => m.role === 'researcher');
    const complain = (text) => this._complain(team, lead, text);
    const from = { threadId: lead.threadId, name: lead.name, role: 'orchestrator' };
    // A task or question addressed to the auditor («para="Auditor"») is a question for it.
    if (o.to && norm(o.to).startsWith('auditor') && ['tarea', 'urgente', 'investigar', 'pregunta', 'respuesta'].includes(o.type) && o.body) o = { ...o, type: 'auditor', to: null };
    switch (o.type) {
      case 'tarea':
      case 'urgente': {
        const to = o.to ? findMember(team, o.to) : executors.length === 1 ? executors[0] : null;
        if (!to || to.role === 'orchestrator') { complain(`No sé a quién va la tarea${o.to ? ` «${o.to}»` : ''}: pon para="…". El equipo: ${team.members.map((m) => m.name).join(', ')}.`); return; }
        if (!o.body) return;
        if (isPaused(to)) return this._refusePaused(team, lead, o.type, to, o.body);
        // pesada="sí": it builds, runs QEMU or tests that compile. One heavy thing at a time, so while another goes on
        // (a long order of ejecutar, another member's heavy task or its check) it waits, kept, and goes after.
        const heavy = yes(o.attrs?.pesada ?? o.attrs?.larga);
        if (heavy && !o.heavyGo && o.type !== 'urgente' && this._heavyQueueBusy(team, to)) { this._deferHeavy(team, lead, to, o); return; }
        // Answers saved because it hadn't asked anything go with its next task.
        const notes = to.stash?.length ? `(Notas anteriores del ${lead.name}: ${to.stash.join(' · ')})\n\n` : '';
        const task = this._newTask(team, lead, to, o);
        if (heavy) team.heavyTasks = [...(team.heavyTasks ?? []), task.id].slice(-50);
        // comprobar="…": this task's own check when it's done (comprobar="no": none), instead of the team's.
        const own = o.attrs?.comprobar;
        if (own != null && own !== true) team.taskChecks = Object.fromEntries([...Object.entries(team.taskChecks ?? {}), [task.id, String(own)]].slice(-50));
        // An urgent task steps into what the agent is doing: the same session unless sesion= says otherwise.
        const renew = to.role === 'orchestrator' ? false : sessionRenew(o.attrs, o.type === 'urgente' ? false : 'auto');
        // Its effort goes on before the task does (a task that starts now starts with it).
        const before = to.taskEffort ? { ...to.taskEffort } : null;
        const effortNote = this._taskEffort(team, to, o.attrs?.esfuerzo ?? o.attrs?.effort, task.id);
        const res = this._deliver(team, to, `${notes}${o.body}`, { ...from, label: o.type === 'urgente' ? 'urgente' : 'tarea', taskId: task.id, lead: this._taskHead(team, task), ...(renew ? { renew } : {}) }, false, o.type === 'urgente');
        if (!['sent', 'queued', 'parked'].includes(res)) {
          // It didn't go: the agent keeps the effort it had.
          this._restoreEffort(team, to);
          if (before) { to.taskEffort = before; const tt = h.threads.get(to.threadId); if (tt) { if (before.baseModel) { if ((tt.model || 'default') !== before.model) h.select(tt, tt.accountId, before.model, false, true); } else this._setEffort(tt, before.effort); } }
        } else if (effortNote) complain(effortNote);
        // On the board only what really went out (not what bounced off someone busy or is held in a pause).
        if (res === 'sent' || res === 'queued') { to.stash = []; this._setTask(to, 'en curso', clip(oneLine(o.body), 140)); }
        this._taskDelivered(team, to, task, res);
        return this._sent(team, o.type, to, `T${task.id} ${o.body}`, res);
      }
      case 'investigar': {
        if (!researcher) { complain('Este equipo no tiene investigador: busca tú o pide al usuario que lo añada.'); return; }
        if (isPaused(researcher)) return this._refusePaused(team, lead, o.type, researcher, o.body);
        // para= names who else gets the report: an executor. Naming the researcher itself (or you) adds no one,
        // or its own report would come back to it and cost a turn.
        const forWhom = o.to ? findMember(team, o.to) : null;
        researcher.reportFor = forWhom?.role === 'executor' ? forWhom.name : null;
        researcher.inquiry = clip(oneLine(o.body), 300);
        // The list of what is already researched goes once, with its instructions when a session starts. An
        // order only adds what this agent hasn't been given since (usually nothing: it wrote those reports).
        const rt = h.threads.get(researcher.threadId);
        const unseen = rt?.teamPrimed ? (team.findings ?? []).filter((f) => f.id > (researcher.findingsSeen ?? 0)) : [];
        const extra = unseen.length ? `\n\n(Investigado desde tu última consulta:\n${unseen.map(findingLine).join('\n')})` : '';
        const task = this._newTask(team, lead, researcher, o, 'investigar');
        const res = this._deliver(team, researcher, `${o.body}${extra}`, { ...from, label: researcher.reportFor ? `investigación para ${researcher.reportFor}` : 'investigación', taskId: task.id, lead: this._taskHead(team, task), renew: sessionRenew(o.attrs) });
        if (res === 'sent' || res === 'queued') { researcher.findingsSeen = team.nextFinding ?? 0; this._setTask(researcher, 'en curso', clip(oneLine(o.body), 140)); }
        this._taskDelivered(team, researcher, task, res);
        return this._sent(team, 'investigar', researcher, `T${task.id} ${o.body}`, res);
      }
      case 'aprobar':
      case 'denegar':
      case 'consultar': {
        // Without para=: whoever waits for one, if only one does.
        const waiting = team.members.filter((m) => m.role !== 'orchestrator' && this._permits(m).length);
        const to = o.to ? findMember(team, o.to) : waiting.length === 1 ? waiting[0] : null;
        if (!to || to.role === 'orchestrator') { complain(`No sé de quién es el permiso${o.to ? ` «${o.to}»` : ''}: pon para="…".`); return; }
        const t = h.threads.get(to.threadId);
        const list = this._permits(to);
        if (!t || !list.length) return this._sent(team, o.type, to, o.body || o.type, 'nothing');
        const why = o.body ? clip(oneLine(o.body), 400) : '';
        for (const it of list) {
          const opts = it.options ?? [];
          const pick = o.type === 'aprobar'
            ? opts.find((x) => x.isAllow && !/always|siempre|session|sesi[oó]n/i.test(`${x.id} ${x.label}`)) ?? opts.find((x) => x.isAllow)
            : o.type === 'denegar' ? opts.find((x) => !x.isAllow) : null;
          if (!pick) { this._escalate(team, to, it, o.type === 'consultar' ? `${i18n.t('{name} would rather you decide it', { name: lead.name })}${why ? `: ${why}` : ''}` : i18n.t('{name} could not answer it', { name: lead.name })); continue; }
          // Claude reads why in the denial itself; the others get it as a message when their turn ends.
          const pending = it.critical ? this._pendingDeletesFile(team) : null;
          const note = o.type === 'denegar' ? `${lead.name} (el orquestador) ha denegado esta acción${why ? `: ${why}${pending && !/[.!?…]$/.test(why) ? '.' : ''}` : '.'}${pending ? ` Busca otra forma de hacerlo; si no la hay, anótalo en ${pending} (qué borrarías, la ruta y por qué) para limpiarlo en otro momento, y sigue con tu tarea.` : ''}` : null;
          h._resolve(t, it.id, pick.id, null, note);
          it.resolution = o.type === 'aprobar' ? i18n.t('Allowed by {name}', { name: lead.name }) : i18n.t('Denied by {name}', { name: lead.name });
          h._touch(t, it);
          if (note && h.accountsById.get(t.accountId)?.kind !== 'claude') this._deliver(team, to, note, { ...from, label: 'permiso denegado' });
        }
        h._append(t, { id: h._uuid(), kind: 'notice', text: `${o.type === 'aprobar' ? i18n.t('{name} has allowed it', { name: lead.name }) : o.type === 'denegar' ? i18n.t('{name} has denied it', { name: lead.name }) : i18n.t('{name} passes the decision on to you', { name: lead.name })}${why ? `: ${why}` : ''}` });
        h._changed(t);
        return this._sent(team, o.type, to, o.body || '(sin comentario)', o.type === 'aprobar' ? 'approved' : o.type === 'denegar' ? 'denied' : 'escalated');
      }
      case 'respuesta': {
        // Without para=: whoever is waiting for an answer, if only one is; else the only executor.
        const asking = team.members.filter((m) => m.pendingQuestion && m.role !== 'orchestrator');
        const to = o.to ? findMember(team, o.to) : asking.length === 1 ? asking[0] : executors.length === 1 ? executors[0] : null;
        if (!to || to.role === 'orchestrator') { complain(`No sé a quién va la respuesta${o.to ? ` «${o.to}»` : ''}.`); return; }
        const t = h.threads.get(to.threadId);
        const pending = to.pendingQuestion && h._item(t, to.pendingQuestion);
        to.pendingQuestion = null;
        if (pending && !pending.resolution && h._rt(t).approvals.has(pending.id)) {
          const answers = Object.fromEntries(pending.questions.map((q) => [q.question, o.body]));
          h._resolve(t, pending.id, null, answers);
          h._append(t, { id: h._uuid(), kind: 'notice', text: i18n.t('{name} has answered for you', { name: lead.name }) });
          h._changed(t);
          return this._sent(team, 'respuesta', to, o.body, 'answered');
        }
        // A question, or a blocked or waiting agent: the answer is what it needs to go on, so it goes now.
        if (to.awaitingAnswer || ['bloqueado', 'esperando'].includes(to.task?.state)) {
          const res = this._deliver(team, to, o.body, { ...from, label: 'respuesta' });
          to.awaitingAnswer = false;
          if (res === 'sent' || res === 'queued') {
            // Answered: it goes on with its task, and the apps stop showing it blocked.
            if (['bloqueado', 'esperando'].includes(to.task?.state)) this._setTask(to, 'en curso');
            if (to.taskId && this.ledger.task(team.id, to.taskId)?.state === 'bloqueada') { this.ledger.updateTask(team.id, to.taskId, { state: 'en curso' }); this._boardChanged(team); }
          }
          return this._sent(team, 'respuesta', to, o.body, res);
        }
        // It hadn't asked anything (an acknowledgement, a comment): opening a turn for that costs its whole
        // context. It's kept and goes with its next task.
        to.stash = [...(to.stash ?? []), clip(oneLine(o.body), 300)].slice(-4);
        h._append(leadThread, { id: h._uuid(), kind: 'notice', text: i18n.t('Answer kept for the next task of {name} (it had asked nothing)', { name: to.name }) });
        h._changed(leadThread);
        return this._sent(team, 'respuesta', to, o.body, 'stashed');
      }
      case 'integrar': {
        const tid = Number(String(o.attrs?.tarea ?? (o.to ? '' : o.body) ?? '').match(/\d+/)?.[0]) || null;
        if (tid) {
          h._append(leadThread, { id: h._uuid(), kind: 'notice', text: i18n.t('Integrating the branch of T{id}…', { id: tid }) });
          h._changed(leadThread);
          this.integrateTask(team, tid).then(
            (said) => this._deliver(team, lead, said, { name: 'Relevo', role: 'relevo', label: 'integración' }),
            (e) => this._deliver(team, lead, `No se ha podido integrar T${tid}: ${clip(e.message, 600)}.`, { name: 'Relevo', role: 'relevo', label: 'integración' }),
          );
          return;
        }
        const to = o.to ? findMember(team, o.to) : null;
        const t = to && h.threads.get(to.threadId);
        if (!t?.worktree) { complain(`${to ? `${to.name} no trabaja en un worktree` : 'No sé de quién integrar el trabajo: pon de="…"'}: no hay nada que fusionar.`); return; }
        if (this._busy(t)) { complain(`${to.name} sigue trabajando: integra cuando haya terminado.`); return; }
        h._append(leadThread, { id: h._uuid(), kind: 'notice', text: i18n.t('Integrating the work of {name} (branch {branch})…', { name: to.name, branch: t.worktree.branch }) });
        h._changed(leadThread);
        h.mergeWorktree(t, i18n.t('Relevo: integrate the work of {name}', { name: to.name }), false).then(
          () => this._deliver(team, lead, `Integrado: la rama ${t.worktree?.branch ?? ''} de ${to.name} está fusionada en ${t.worktree?.base ?? 'la rama principal'}.`, { name: 'Relevo', role: 'relevo', label: 'integración' }),
          (e) => this._deliver(team, lead, `No se ha podido integrar el trabajo de ${to.name}: ${clip(e.message, 600)}. Pídele que lo resuelva (rebase o conflictos) y vuelve a intentarlo.`, { name: 'Relevo', role: 'relevo', label: 'integración' }),
        );
        return;
      }
      case 'ejecutar': {
        const lines = commandLines(o.body);
        if (!lines.length) { complain('Pon los comandos dentro, uno por línea: <relevo:ejecutar>python tools/x.py</relevo:ejecutar>.'); return; }
        if (lines.length > RUN_MAX_LINES) { complain(`No he ejecutado nada: son ${lines.length} comandos y caben ${RUN_MAX_LINES} por orden. Pártelos en varias, o junta los pasos en un script del proyecto.`); return; }
        // en="Ejecutor 1": in its worktree; para= naming a member reads the same (para="Relevo" is no one).
        // en=".relevo/worktrees/t12": a folder of the project, such as a worktree no member has as its own.
        const where = o.attrs?.en ?? o.attrs?.carpeta ?? (o.to && findMember(team, o.to) ? o.to : null);
        if (where === true) { complain('No he ejecutado nada: en en="…" va un miembro del equipo o una carpeta del proyecto.'); return; }
        const m = where ? findMember(team, where) : null;
        let worktree = m ? h.threads.get(m.threadId)?.worktree?.path ?? null : null;
        if (m && !worktree) { complain(`No he ejecutado nada: ${m.name} no trabaja en un worktree propio. Sin en="…" se ejecuta en la carpeta del proyecto; con en="carpeta" (dentro del proyecto), en esa.`); return; }
        if (where && !m) {
          const folder = projectFolder(h.threads.get(lead.threadId)?.projectPath, String(where).trim());
          if (folder.error === 'outside') { complain(`No he ejecutado nada: «${where}» está fuera del proyecto (${folder.root}). Solo ejecuto en carpetas del proyecto.`); return; }
          if (folder.error) { complain(`No he ejecutado nada: «${where}» no es nadie del equipo (${team.members.map((x) => x.name).join(', ')}) ni una carpeta que exista en el proyecto. En en="…" va un miembro, para su worktree, o una carpeta del proyecto, como .relevo/worktrees/t12.`); return; }
          worktree = folder.path;
        }
        // commit="8ac35e8c3" (or a branch): only over exactly that code, checked when its turn to run comes.
        const want = o.attrs?.commit ?? o.attrs?.rama ?? null;
        if (want != null && (want === true || !/^[A-Za-z0-9][\w./-]{0,199}$/.test(String(want).trim()))) { complain('No he ejecutado nada: en commit="…" va un commit (8ac35e8c3) o el nombre de una rama, sin espacios.'); return; }
        // pesada="sí" (or larga): a long order, in the queue of its own.
        const heavy = yes(o.attrs?.pesada ?? o.attrs?.larga);
        this.runOrder(team, lead, lines, { worktree, minutes: runMinutes(o.attrs?.tiempo ?? o.attrs?.minutos), want: want == null ? null : String(want).trim(), heavy, quiet: onlyIfFails(o.attrs?.avisa) });
        return;
      }
      case 'comprobar': {
        const lines = commandLines(o.body);
        const off = o.attrs?.quitar != null || o.attrs?.retirar != null || (lines.length === 1 && /^(no|ninguna|quitar)$/i.test(lines[0]));
        if (off) {
          if (!team.check) return;
          team.check = null;
          h._append(leadThread, { id: h._uuid(), kind: 'notice', text: i18n.t('Tasks are no longer checked when they are done') });
          h._changed(leadThread);
          return;
        }
        if (!lines.length) { complain('Pon la comprobación dentro, un comando por línea: <relevo:comprobar>python tools/check.py out/t{tarea}</relevo:comprobar>.'); return; }
        if (leadThread?.mode === 'plan') { complain('No la he guardado: tu hilo está en modo solo lectura, y una comprobación son comandos que se ejecutan solos.'); return; }
        if (lines.length > RUN_MAX_LINES) { complain(`No la he guardado: son ${lines.length} comandos y caben ${RUN_MAX_LINES}. Júntalos en un script del proyecto.`); return; }
        const names = o.to ? o.to.split(/\s*,\s*|\s+y\s+/).map((n) => findMember(team, n)).filter(Boolean) : [];
        if (o.to && !names.length) { complain(`No la he guardado: no sé quién es «${o.to}» en para="…".`); return; }
        // Refused now rather than at every task: the same guard as for ejecutar, on the project's folder.
        const projectPath = leadThread?.projectPath;
        const no = refusal(lines.map((l) => l.replaceAll('{tarea}', '1')), { roots: guardRoots({ projectPath }), cwd: projectPath });
        if (no) { complain(`No la he guardado: «${clip(no.line, 200)}» tendría que decidirlo ${no.userOnly ? 'el usuario' : 'alguien'} (${no.reason}), y una comprobación se ejecuta sola.`); return; }
        team.check = clean({ lines, for: names.length ? names.map((x) => x.name) : null, minutes: runMinutes(o.attrs?.tiempo ?? o.attrs?.minutos, CHECK_MINUTES), by: lead.name, at: Date.now() / 1000 });
        h._append(leadThread, { id: h._uuid(), kind: 'notice', text: i18n.t('Each task is checked when it is done: {command}', { command: clip(lines.join(' ; '), 200) }) });
        h._changed(leadThread);
        return;
      }
      case 'hito': {
        // <relevo:hito tarea="12">7</relevo:hito>: T12 belongs to milestone #7 from now on (given to the wrong one).
        if (o.attrs?.tarea) {
          const task = this.ledger.task(team.id, Number(o.attrs.tarea));
          const to = (team.milestones ?? []).find((x) => x.id === Number(String(o.body ?? '').match(/\d+/)?.[0]));
          if (!task) { complain(`No hay ninguna tarea T${o.attrs.tarea} en el tablero.`); return; }
          if (!to) { complain(`No existe ese hito: pon su número, <relevo:hito tarea="${task.id}">7</relevo:hito>.`); return; }
          if (task.milestone !== to.id) {
            this.ledger.updateTask(team.id, task.id, { milestone: to.id });
            this._boardChanged(team);
            h._append(leadThread, { id: h._uuid(), kind: 'notice', text: to.parent ? i18n.t('T{task} moves to sub-milestone #{id}: {text}', { task: task.id, id: to.id, text: clip(to.text, 120) }) : i18n.t('T{task} moves to milestone #{id}: {text}', { task: task.id, id: to.id, text: clip(to.text, 120) }) });
            h._changed(leadThread);
          }
          return;
        }
        // <relevo:hito quitar="7,8">why</relevo:hito>: milestones that no longer serve, with their sub-milestones.
        if (o.attrs?.quitar != null && o.attrs.quitar !== true) {
          const { gone, blocked, missing } = this.removeMilestones(team, o.attrs.quitar, o.body, lead.name);
          if (gone.length) {
            h._append(leadThread, { id: h._uuid(), kind: 'notice', text: i18n.tn(gone.length, 'Milestone removed: {list}', 'Milestones removed: {list}', { list: clip(gone.map((m) => `#${m.id}`).join(', '), 600) }) });
            h._changed(leadThread);
          }
          const said = [
            ...blocked.map((b) => `No he quitado el #${b.id}: tiene tareas abiertas (${b.tasks.map((x) => `T${x}`).join(', ')}). Ciérralas con <relevo:cerrar tarea="…"> o pásalas a otro hito con <relevo:hito tarea="${b.tasks[0]}">N</relevo:hito>, y vuelve a quitarlo.`),
            ...(missing.length ? [`No hay ningún hito ${missing.map((x) => `#${x}`).join(', ')}.`] : []),
          ];
          if (said.length) complain(said.join('\n'));
          return;
        }
        // <relevo:hito editar="7" padre="2">new text</relevo:hito>: rewritten, or hung from another (padre="0": top level).
        if (o.attrs?.editar != null && o.attrs.editar !== true) {
          const id = Number(String(o.attrs.editar).match(/\d+/)?.[0]);
          const parent = o.attrs.padre === undefined || o.attrs.padre === true ? undefined : Number(String(o.attrs.padre).match(/\d+/)?.[0] ?? 0) || 0;
          const r = this.editMilestone(team, id, { text: o.body, parent });
          if (r.error) { complain(r.error); return; }
          if (!r.same) {
            const m = r.m;
            h._append(leadThread, { id: h._uuid(), kind: 'notice', text: m.parent ? i18n.t('Milestone #{id} changed (under #{parent}): {text}', { id: m.id, parent: m.parent, text: clip(m.text, 200) }) : i18n.t('Milestone #{id} changed: {text}', { id: m.id, text: clip(m.text, 200) }) });
            h._changed(leadThread);
          }
          return;
        }
        const asked = Number(o.attrs?.padre) || null;
        const m = this.addMilestone(team, o.body, asked);
        // Its number goes with the orchestrator's next message: the board's file may not show it yet.
        const note = (text) => { team.notes = [...(team.notes ?? []), text].slice(-20); };
        if (m) {
          h._append(leadThread, { id: h._uuid(), kind: 'notice', text: m.parent ? i18n.t('Sub-milestone #{id} (of #{parent}): {text}', { id: m.id, parent: m.parent, text: clip(m.text, 200) }) : i18n.t('Milestone #{id}: {text}', { id: m.id, text: clip(m.text, 200) }) }); h._changed(leadThread);
          note(`Creado el ${m.parent ? `subhito #${m.id} (del #${m.parent})` : `hito #${m.id}`}: ${clip(m.text, 90)}${asked && m.parent !== asked ? ` (no hay más de ${MILESTONE_DEPTH + 1} niveles: cuelga del #${m.parent ?? '–'} en vez del #${asked})` : ''}`);
        } else {
          const same = (team.milestones ?? []).find((x) => norm(x.text) === norm(clip(String(o.body ?? '').replace(/\s+/g, ' ').trim(), 240)));
          if (same) note(`Ese hito ya existía: #${same.id}${same.parent ? ` (subhito del #${same.parent})` : ''}: ${clip(same.text, 90)}`);
        }
        return;
      }
      case 'hecho': {
        // <relevo:hecho quitar="7"/>: marked by mistake, or its check turned out wrong: pending again.
        if (o.attrs?.quitar) {
          const back = this.setMilestones(team, o.attrs.quitar, false);
          for (const m of back) h._append(leadThread, { id: h._uuid(), kind: 'notice', text: i18n.t('Milestone pending again: #{id} {text}', { id: m.id, text: clip(m.text, 200) }) });
          if (back.length) h._changed(leadThread);
          else complain(`Ningún hito conseguido con ese número (${o.attrs.quitar}): nada que desmarcar.`);
          return;
        }
        const done = this.setMilestones(team, o.body || o.to, true);
        for (const m of done) h._append(leadThread, { id: h._uuid(), kind: 'notice', text: i18n.t('Milestone reached: #{id} {text} ({done}/{total})', { id: m.id, text: clip(m.text, 200), done: team.milestones.filter((x) => x.done).length, total: team.milestones.length }) });
        if (done.length) h._changed(leadThread);
        return;
      }
      case 'decision': {
        if (looksLikeRecord(o.body)) {
          const e = this.addLog(team, 'registro', o.body, lead.name);
          if (e) {
            h._append(leadThread, { id: h._uuid(), kind: 'notice', text: i18n.t('To the log (not to the decisions): {text}', { text: clip(oneLine(o.body), 200) }) });
            h._changed(leadThread);
            if (!team.recordHinted) { team.recordHinted = true; team.notes = [...(team.notes ?? []), 'Lo que diste como decisión con un commit, un SHA, un despliegue o una recuperación lo he guardado en el registro: es un resultado, no un rumbo. Usa <relevo:registro> para eso y deja <relevo:decision> para lo que no debe reabrirse.'].slice(-6); }
          }
          return;
        }
        const d = this.addDecision(team, o.body, lead.name);
        if (d) {
          lead.decisionsSeen = d.id;
          h._append(leadThread, { id: h._uuid(), kind: 'notice', text: i18n.t('Decision #{id} saved: {text}', { id: d.id, text: clip(d.text, 200) }) });
          h._changed(leadThread);
        }
        return;
      }
      case 'objetivo': {
        // <relevo:objetivo>the whole goal, rewritten</relevo:objetivo>: when the user asks for it or approves the text.
        if (!o.body) { complain('Escribe el objetivo entero dentro de la etiqueta: <relevo:objetivo>…</relevo:objetivo>.'); return; }
        if (this.setGoal(team, o.body, lead.name)) {
          h._append(leadThread, { id: h._uuid(), kind: 'notice', text: i18n.t('New team goal: {goal}', { goal: clip(team.goal.replace(/\s+/g, ' '), 300) }) });
          h._changed(leadThread);
        }
        return;
      }
      case 'descartar': {
        const gone = this.dropDecisions(team, o.body || o.to);
        if (gone.length) {
          h._append(leadThread, { id: h._uuid(), kind: 'notice', text: i18n.t('Decision withdrawn: {list}', { list: gone.map((d) => `#${d.id}`).join(', ') }) });
          h._changed(leadThread);
        }
        return;
      }
      case 'pedir': {
        // <relevo:pedir quitar="7"/>: a request of its own that no longer stands (a newer build replaced the test…).
        if (o.attrs?.quitar != null) {
          const ids = [...new Set(String(o.attrs.quitar).match(/\d+/g)?.map(Number) ?? [])];
          const gone = this.withdrawAsks(team, ids);
          if (gone.length) { h._append(leadThread, { id: h._uuid(), kind: 'notice', text: i18n.tn(gone.length, '{list} withdrawn: the user is no longer asked for it', '{list} withdrawn: the user is no longer asked for them', { list: gone.map((a) => `P${a.id}`).join(', ') }) }); h._changed(leadThread); }
          const missing = ids.filter((id) => !gone.some((a) => a.id === id));
          if (missing.length) complain(missing.map((id) => { const a = (team.asks ?? []).find((x) => x.id === id); return !a ? `No hay ninguna petición P${id}.` : `P${id} ya está ${a.state}.`; }).join(' '));
          return;
        }
        if (!o.body) return;
        const ask = this.addAsk(team, o.body, lead.name);
        h._append(leadThread, { id: h._uuid(), kind: 'notice', text: i18n.t('P{id} pinned for the user until they answer it, mark it done or the orchestrator withdraws it', { id: ask.id }) });
        this._attention(leadThread, 'pedir', `P${ask.id} · ${o.body}`);
        return;
      }
      case 'cerrar': {
        const ref = o.attrs?.tarea ?? o.attrs?.id ?? (ONLY_IDS.test(o.body) ? o.body : o.to);
        const ids = [...new Set(String(ref ?? '').match(/\d+/g)?.map(Number) ?? [])];
        if (!ids.length) { complain('Di qué tarea cierras: <relevo:cerrar tarea="12">cómo se ha comprobado</relevo:cerrar>.'); return; }
        const drop = /^descart/i.test(String(o.attrs?.estado ?? '')) || o.attrs?.descartada === true;
        const why = ONLY_IDS.test(o.body) ? '' : clip(oneLine(o.body), 600);
        const closed = this.closeTasks(team, ids, drop ? 'descartada' : 'verificada', why, lead.name);
        if (closed.length) { h._append(leadThread, { id: h._uuid(), kind: 'notice', text: `${drop ? i18n.tn(closed.length, '{list} was discarded', '{list} were discarded', { list: closed.map((t) => `T${t.id}`).join(', ') }) : i18n.tn(closed.length, '{list} was verified', '{list} were verified', { list: closed.map((t) => `T${t.id}`).join(', ') })}${why ? `: ${clip(why, 160)}` : ''}` }); h._changed(leadThread); }
        const missing = ids.filter((id) => !closed.some((t) => t.id === id) && !this.ledger.task(team.id, id));
        if (missing.length) complain(`No hay ninguna tarea ${missing.map((id) => `T${id}`).join(', ')} en el tablero.`);
        return;
      }
      case 'pausar':
      case 'reanudar': {
        const ref = o.attrs?.tarea ?? o.attrs?.id ?? (ONLY_IDS.test(o.body) ? o.body : o.to);
        const ids = [...new Set(String(ref ?? '').match(/\d+/g)?.map(Number) ?? [])];
        if (!ids.length) { complain(`Di qué tarea ${o.type === 'pausar' ? 'pausas' : 'reanudas'}: <relevo:${o.type} tarea="12">${o.type === 'pausar' ? 'por qué' : 'desde dónde sigue'}</relevo:${o.type}>.`); return; }
        const why = ONLY_IDS.test(o.body) ? '' : o.body.trim();
        const done = o.type === 'pausar' ? this.pauseTasks(team, ids, why, lead.name) : this.resumeTasks(team, ids, why, lead.name);
        if (done.length) { h._append(leadThread, { id: h._uuid(), kind: 'notice', text: `${o.type === 'pausar' ? i18n.tn(done.length, '{list} was paused', '{list} were paused', { list: done.map((t) => `T${t.id}`).join(', ') }) : i18n.tn(done.length, '{list} was resumed', '{list} were resumed', { list: done.map((t) => `T${t.id}`).join(', ') })}${why ? `: ${clip(why.replace(/\s+/g, ' '), 160)}` : ''}` }); h._changed(leadThread); }
        const missing = ids.filter((id) => !done.some((t) => t.id === id));
        if (missing.length) complain(missing.map((id) => { const t = this.ledger.task(team.id, id); return !t ? `No hay ninguna tarea T${id} en el tablero.` : `T${id} está ${t.state}: ${o.type === 'pausar' ? 'solo se pausa una tarea pendiente, en curso o bloqueada' : 'solo se reanuda una tarea pausada'}.`; }).join(' '));
        return;
      }
      case 'auditor': {
        if (!o.body) return;
        try {
          this.askAuditor(team, o.body, lead.name);
          h._append(leadThread, { id: h._uuid(), kind: 'notice', text: i18n.t('Question to the auditor: {text}', { text: clip(oneLine(o.body), 160) }) });
          h._changed(leadThread);
        } catch (e) { complain(`No se ha podido consultar al auditor: ${e.message}.`); }
        return;
      }
      case 'registro': {
        const e = this.addLog(team, 'registro', o.body, lead.name);
        if (e) { h._append(leadThread, { id: h._uuid(), kind: 'notice', text: i18n.t('Log: {text}', { text: clip(oneLine(o.body), 200) }) }); h._changed(leadThread); }
        return;
      }
      case 'periodica': {
        try {
          const said = this.editChores(team, { add: o.body, every: o.attrs?.cada ?? o.attrs?.every ?? null, remove: o.attrs?.quitar ?? o.attrs?.retirar ?? null }, lead.name);
          h._append(leadThread, { id: h._uuid(), kind: 'notice', text: said });
          h._changed(leadThread);
        } catch (e) { complain(`${e.message}. Ejemplo: <relevo:periodica cada="4h">qué revisar</relevo:periodica>; para retirarla, <relevo:periodica quitar="1"/>.`); }
        return;
      }
      case 'buscar': {
        const q = o.body || o.to;
        if (!q) return;
        this._deliver(team, lead, this.searchText(team, q), { name: 'Relevo', role: 'relevo', label: 'búsqueda' });
        return;
      }
      case 'fijar':
      case 'soltar': {
        // One already as asked (fixed twice, released when it wasn't) is fine: nothing to say.
        const on = o.type === 'fijar';
        const ids = decisionIds(o.body || o.to);
        const changed = this.pinDecisions(team, ids.join(','), on);
        if (changed.length) { h._append(leadThread, { id: h._uuid(), kind: 'notice', text: on ? i18n.t('Decision pinned: {list}', { list: changed.map((d) => `#${d.id}`).join(', ') }) : i18n.t('Decision unpinned: {list}', { list: changed.map((d) => `#${d.id}`).join(', ') }) }); h._changed(leadThread); }
        if (!on) return;
        const tag = (list) => list.map((id) => `#${id}`).join(', ');
        const missing = ids.filter((id) => !(team.decisions ?? []).some((d) => d.id === id));
        const left = ids.filter((id) => (team.decisions ?? []).some((d) => d.id === id && !d.pinned));
        if (missing.length) complain(`No existe ${missing.length > 1 ? 'ninguna decisión' : 'la decisión'} ${tag(missing)} (ni en las antiguas). Las fijadas siguen como estaban.`);
        if (left.length) complain(`No he fijado ${tag(left)}: ya hay ${PINNED_MAX} fijadas. Suelta alguna primero.`);
        return;
      }
      case 'fin': {
        team.status = 'done';
        this._attention(leadThread, 'fin', o.body || i18n.t("Goal reached"));
        h._append(leadThread, { id: h._uuid(), kind: 'notice', text: `${i18n.t('Team: goal met')}${o.body ? ` · ${clip(oneLine(o.body), 200)}` : ''}` });
        h._changed(leadThread);
        h._broadcastSnapshot();
        return;
      }
      default:
    }
  }

  /** A message to a member: now if it's idle, after its turn otherwise (merged with others waiting for it). */
  _deliver(team, member, text, from, resumed = false, urgent = false) {
    const h = this.host;
    // Paused by you: nothing from the team reaches it, whoever sends it.
    if (isPaused(member)) return 'paused';
    // Someone working only gets urgent orders: anything else would wait until its turn ends, maybe an hour,
    // and be stale by then. The orchestrator gets its report when it finishes and decides with that.
    const target = h.threads.get(member.threadId);
    // Mid-turn, that is. Something left running in the background doesn't count: the agent is idle, waiting
    // for it, and can read a message (and an answer to its own question always goes).
    const midTurn = target && h._rt(target).isRunning;
    // A new task the orchestrator gives in a fresh session (sesion="nueva"): the agent writes its handoff note
    // first, and the task waits for its new session. Not worth it with little context; mid-turn, the task waits
    // as pending and this happens when it's delivered. With its size unknown (no model call yet since Relevo
    // started, or a CLI that doesn't say it) an agent with a session does what the orchestrator asks: ignoring it
    // left Antigravity executors piling task after task into one conversation that every call rereads.
    const used = target ? h._rt(target).context?.used : null;
    const worth = used == null ? !!target?.sessionId : used >= RENEW_FOR_TASK_MIN;
    // sesion="limpia": no note and no summary, just its new session with the team's memory and this task.
    if (from.renew === 'clean' && target && !midTurn && member.role !== 'orchestrator') {
      if (target.sessionId || target.handoffPending || target.catchUpFrom != null) h.cleanStart(target);
    } else if (from.renew === 'auto') {
      // A new task once its last one is done, with a big session: that context would go with every call of the
      // task (an Antigravity executor carried 85 k into a task of 45 calls, 4 of its 6.9 M tokens).
      if (target && !midTurn && member.role !== 'orchestrator' && used >= RENEW_FOR_TASK_MIN && this._lastTaskDone(team, member, from.taskId)) this._lighten(team, member, target, used);
    } else if (from.renew && target && !midTurn && member.role !== 'orchestrator' && worth) {
      this._maybeRefresh(team, member, target, true);
    }
    const answer = from.label === 'respuesta' && member.awaitingAnswer;
    // Writing its handoff note for Relevo isn't work: what arrives meanwhile waits and goes to its new session.
    const handoff = member.noteRequested;
    if (midTurn && !urgent && !answer && !handoff && member.role !== 'orchestrator' && (from.role === 'orchestrator' || from.role === 'researcher')) {
      return this._bounce(team, member, text, from);
    }
    // No pause for «too many messages without you»: a team working through the night is the point. Your brakes
    // are the daily budget and the Pause button.
    if (team.status === 'paused' && !resumed) { this._hold(team, member, text, from); return 'held'; }
    const t = h.threads.get(member.threadId);
    if (!t) return 'gone';
    if (member.role === 'orchestrator' && team.notes?.length) {
      text = `${team.notes.map((n) => `(${n})`).join('\n')}\n\n${text}`;
      team.notes = [];
    }
    const header = `[${from.name}${from.label ? ` · ${from.label}` : ''}${from.taskId ? ` T${from.taskId}` : ''}]`;
    // Decisions taken since this agent last heard them (unless its next message brings the whole preamble).
    let fresh = '';
    const seen = member.decisionsSeen ?? 0;
    const news = (team.decisions ?? []).filter((d) => d.id > seen);
    if (news.length && t.teamPrimed) {
      fresh = `(Decisiones nuevas del equipo: síguelas.\n${news.map((d) => `#${d.id} ${d.text}`).join('\n')})\n\n`;
    }
    // One pinned since: its briefing may have left it out, or it was in no list then. The orchestrator pins them.
    const pins = member.role === 'orchestrator' ? [] : (team.decisions ?? []).filter((d) => d.pinned && d.id <= seen && (d.pin ?? 0) > (member.pinsSeen ?? 0));
    if (pins.length && t.teamPrimed) fresh += `(Decisiones que ahora están fijadas como rumbo del equipo: síguelas.\n${pins.map((d) => `#${d.id} ${d.text}`).join('\n')})\n\n`;
    member.decisionsSeen = team.nextDecision ?? 0;
    member.pinsSeen = team.nextPin ?? 0;
    // Everyone sees where the others stand: the orchestrator so it doesn't pile orders on someone busy, the rest
    // so they don't wait on someone out of quota or ask someone who is stuck.
    const status = `\n\n(${this._status(team, member)})`;
    const prompt = `${fresh}${header}\n${text}${from.lead ? `\n\n${from.lead.trim()}` : ''}${status}`;
    const meta = { from: { threadId: from.threadId ?? null, name: from.name, role: from.role, label: from.taskId && from.label ? `${from.label} T${from.taskId}` : from.label ?? null } };
    const r = h._rt(t);
    if (urgent && r.isRunning && member.role !== 'orchestrator') {
      h.sendNow(t, text, { ...meta, prompt: `${prompt}\n\n(Esto interrumpe lo que estabas haciendo: atiéndelo primero.)` });
      return 'sent';
    }
    // A permission is denied after PERMIT_WAIT: it can't wait for the end of a long turn of the orchestrator. Where
    // its agent takes a message mid-turn (Codex) it reads it at its next step, without losing what it was doing, and
    // its decision goes out as soon as it writes it (onAssistantText). Not into its handoff note: that turn is
    // closed as soon as the note is written (watchStalled), and the permission goes to its new session.
    if (member.role === 'orchestrator' && from.label === 'permiso' && !from.noSteer && r.isRunning && !r.approvals.size && !member.noteRequested
      && h.steer?.(t, text, { ...meta, prompt }, () => this._deliver(team, member, text, { ...from, noSteer: true }, resumed, urgent))) {
      return 'sent';
    }
    // Busy, or seconds away from the model change you asked for: it reads this when it's ready.
    if (r.isRunning || r.approvals.size || h._switchSoon?.(t)) {
      // Whatever arrives for someone busy goes as one message when its turn ends, not one turn per message.
      const waiting = t.queued.find((q) => q.team);
      if (waiting) this._merge(waiting, header, text, prompt, member.role);
      else t.queued.push({ id: h._uuid(), text, prompt, header, from: meta.from, team: true });
      // An orchestrator only waiting on its own timer stops waiting when what it waits for arrives: a message
      // from the agent the timer names (any, if it names none), or anything that can't wait (a question, a
      // blocker, an error, Relevo).
      const pressing = ['pregunta', 'permiso', 'error', 'aviso', 'urgente'].includes(from.label) || from.role === 'relevo' || /^\s*\**ESTADO:?\**\s*bloqueado/im.test(text);
      const awaited = !r.waitingFor?.length || r.waitingFor.includes(from.name);
      if (member.role === 'orchestrator' && r.waitingTimer && !r.approvals.size && (awaited || pressing)) {
        r.waitingTimer = false;
        r.statusLine = i18n.t('A message from {name} arrives: it stops waiting…', { name: from.name });
        h.agents.get(t.id)?.interrupt();
      }
      h._changed(t);
      return 'queued';
    }
    h._startTurn(t, text, false, { ...meta, prompt });
    return 'sent';
  }

  /**
   * While the team is paused a message is kept, not lost: you review each one (send it or drop it), and the
   * orchestrator is told its order is waiting, so it doesn't believe it went out.
   */
  _hold(team, member, text, from) {
    const h = this.host;
    team.held.push({ id: h._uuid(), toThread: member.threadId, text, from, at: Date.now() / 1000 });
    const lead = this._lead(team);
    if (lead && from.role === 'orchestrator') {
      h._append(lead, { id: h._uuid(), kind: 'notice', text: i18n.t("Held (team paused): the orchestrator's message for {name}. The user decides whether it is sent.", { name: member.name }) });
      h._changed(lead);
    }
    h._saveState();
    h._broadcastSnapshot();
  }

  /** The held messages as the apps show them (older entries get an id the first time). */
  heldList(team) {
    const h = this.host;
    return team.held.map((d) => {
      d.id ??= h._uuid();
      const to = team.members.find((m) => m.threadId === (d.toThread ?? d.to?.threadId));
      return { id: d.id, to: to?.name ?? d.to?.name ?? '?', toThread: to?.threadId ?? null, from: d.from?.name ?? '?', label: d.from?.label ?? null, text: clip(String(d.text ?? ''), 1500), at: d.at ?? null };
    });
  }

  /** The guard for every agent of the team (on, off, or null: as in the host's settings). */
  setGuard(teamId, on) {
    const team = this.byId(teamId);
    if (!team) throw new Error(i18n.t('Unknown team'));
    for (const m of team.members) { const t = this.host.threads.get(m.threadId); if (t) this.host.setGuard(t, on); }
    team.guard = on === null || on === undefined ? null : !!on;
    this.host._saveState();
    this.host._broadcastSnapshot();
    return {};
  }

  /** You send or drop one held message (or all of them). The orchestrator hears what was dropped. */
  reviewHeld(teamId, id, action) {
    const h = this.host;
    const team = this.byId(teamId);
    if (!team) throw new Error(i18n.t('Unknown team'));
    const picked = id === '*' ? [...team.held] : team.held.filter((d) => (d.id ?? '') === id);
    if (!picked.length) throw new Error(i18n.t('That message is no longer held'));
    team.held = team.held.filter((d) => !picked.includes(d));
    const dropped = [];
    for (const d of picked) {
      const to = team.members.find((m) => m.threadId === (d.toThread ?? d.to?.threadId));
      if (!to) continue;
      if (action === 'send') {
        const res = this._deliver(team, to, d.text, d.from, true, d.from?.label === 'urgente');
        if (['sent', 'queued'].includes(res) && to.role !== 'orchestrator' && ['tarea', 'urgente'].includes(d.from?.label)) this._setTask(to, 'en curso', clip(String(d.text).replace(/\s+/g, ' '), 140));
      } else if (d.from?.role === 'orchestrator') dropped.push(`para ${to.name}: «${clip(String(d.text).replace(/\s+/g, ' '), 100)}»`);
    }
    if (dropped.length) team.notes = [...(team.notes ?? []), `El usuario ha descartado ${dropped.length === 1 ? 'tu mensaje retenido' : `${dropped.length} mensajes tuyos retenidos`} ${dropped.join('; ')}. No se entregó: vuelve a darlo solo si sigue valiendo.`];
    h._saveState();
    h._broadcastSnapshot();
    return {};
  }

  /**
   * An order for someone busy goes back: a line in the orchestrator's thread now (no extra turn), and a note
   * with its next message, so it gives that member what's next after reading its report.
   */
  _bounce(team, member, text, from) {
    const h = this.host;
    const lead = this._lead(team);
    // An order for someone mid-turn is kept (the latest one): the orchestrator sees it again with that agent's
    // report and either gives another order or lets Relevo deliver this one. It is never just dropped.
    if (from.role === 'orchestrator') {
      const prev = member.parked;
      const old = prev?.outId && team.outbox?.find((x) => x.id === prev.outId);
      if (old) { old.result = 'replaced'; old.shown = false; }
      if (prev) this._dropParkedTask(team, prev, i18n.t('replaced by another order before it was delivered'));
      member.parked = { text, from, label: from.label ?? null, at: Date.now() / 1000, offered: false };
      const mt = h.threads.get(member.threadId);
      if (mt) h._changed(mt); // its chat shows the pending order, to send it now if you want
      if (lead) {
        h._append(lead, { id: h._uuid(), kind: 'notice', text: i18n.t('Pending for {name} (it is in the middle of a turn): it gets it when it finishes, unless the orchestrator gives it another order on reading its report', { name: member.name }) });
        h._changed(lead);
      }
      h._saveState();
      return 'parked';
    }
    const what = clip(text.replace(/\s+/g, ' '), 140);
    team.notes = [...(team.notes ?? []), `No entregado a ${member.name}, que estaba a mitad de un turno: «${what}». No se le entregará solo: cuando llegue su informe, vuelve a dárselo si sigue valiendo (o usa urgente si no podía esperar).`].slice(-6);
    if (lead) {
      h._append(lead, { id: h._uuid(), kind: 'notice', text: from.role === 'researcher'
        ? i18n.t("Not delivered to {name} (it is in the middle of a turn): the researcher's report does not reach it by itself; it has to be given to it again after its report", { name: member.name })
        : i18n.t('Not delivered to {name} (it is in the middle of a turn): the message does not reach it by itself; it has to be given to it again after its report', { name: member.name }) });
      h._changed(lead);
    }
    h._saveState();
    return 'bounced';
  }

  /**
   * After the orchestrator's turn: a pending order it was shown again goes now, unless it gave that agent
   * something else in this turn (then it's dropped: the new order replaces it).
   */
  _offerParked(team, sent) {
    for (const m of team.members) {
      if (!m.parked || m.role === 'orchestrator') continue;
      // Another order that reached it in this turn replaces the pending one (the pending one itself doesn't count).
      if (sent.some((x) => x.to === m.name && x.result !== 'parked' && ['tarea', 'urgente', 'investigar', 'respuesta'].includes(x.type))) {
        const e = team.outbox?.find((x) => x.id === m.parked.outId);
        if (e) { e.result = 'dropped'; e.shown = false; }
        this._dropParkedTask(team, m.parked, i18n.t('replaced by another order before it was delivered'));
        m.parked = null;
        const pt = this.host.threads.get(m.threadId);
        if (pt) this.host._changed(pt);
      } else if (m.parked.offered) this._deliverParked(team, m);
    }
  }

  /**
   * You, from the agent's own chat: its pending order from the orchestrator goes now (interrupting what it's
   * doing), or is dropped. The orchestrator hears which, so it doesn't give it again or wait for it.
   */
  parkedAction(thread, action) {
    const team = this.of(thread);
    const m = this.memberOf(thread);
    const p = m?.parked;
    if (!team || !p) throw new Error(i18n.t('There is no pending order for this agent any more'));
    const h = this.host;
    m.parked = null;
    const e = team.outbox?.find((x) => x.id === p.outId);
    const what = clip(p.text.replace(/\s+/g, ' '), 140);
    if (action === 'send') {
      const res = this._deliver(team, m, p.text, p.from, false, true);
      if (e) { e.result = res; e.shown = false; }
      if ((res === 'sent' || res === 'queued') && ['tarea', 'urgente'].includes(p.label)) this._setTask(m, 'en curso', clip(p.text.replace(/\s+/g, ' '), 140));
      const tid = taskIdOf(p);
      if (tid && (res === 'sent' || res === 'queued')) { m.taskId = tid; this.ledger.updateTask(team.id, tid, { state: 'en curso' }); this._boardChanged(team); }
      team.notes = [...(team.notes ?? []), `El usuario ha entregado ya a ${m.name} tu orden pendiente («${what}»), interrumpiendo lo que hacía: no se la repitas.`].slice(-6);
    } else {
      if (e) { e.result = 'dropped'; e.shown = false; }
      this._dropParkedTask(team, p, i18n.t('discarded by the user before it was delivered'));
      team.notes = [...(team.notes ?? []), `El usuario ha descartado tu orden pendiente para ${m.name} («${what}»): no se le entregará.`].slice(-6);
    }
    const lead = this._lead(team);
    if (lead) { h._append(lead, { id: h._uuid(), kind: 'notice', text: action === 'send' ? i18n.t('You have sent the pending order for {name} now', { name: m.name }) : i18n.t('You have discarded the pending order for {name}', { name: m.name }) }); h._changed(lead); }
    h._changed(thread);
    h._saveState();
    return {};
  }

  _deliverParked(team, m) {
    const p = m.parked;
    if (!p) return;
    m.parked = null;
    const pt = this.host.threads.get(m.threadId);
    if (pt) this.host._changed(pt);
    const res = this._deliver(team, m, p.text, p.from);
    const e = team.outbox?.find((x) => x.id === p.outId);
    if (e && res !== 'parked') { e.result = res; e.shown = false; }
    if ((res === 'sent' || res === 'queued') && ['tarea', 'urgente'].includes(p.label)) this._setTask(m, 'en curso', clip(p.text.replace(/\s+/g, ' '), 140));
    const tid = taskIdOf(p);
    if (tid && (res === 'sent' || res === 'queued')) { m.taskId = tid; this.ledger.updateTask(team.id, tid, { state: 'en curso' }); this._boardChanged(team); }
    this.host.log?.(i18n.t('team: pending order → {to}: {result}', { to: m.name, result: res }));
  }

  /** Adds a message to the one already waiting for a member. */
  _merge(waiting, header, text, prompt, role) {
    if (!waiting.merged) {
      waiting.text = `${waiting.header ?? ''}\n${waiting.text}`.trim();
      if (role !== 'orchestrator') waiting.prompt = `(Varios mensajes que te llegaron mientras trabajabas, en orden; si se contradicen, vale el último.)\n\n${waiting.prompt}`;
    }
    waiting.merged = true;
    waiting.text += `\n\n${header}\n${text}`;
    waiting.prompt += `\n\n${prompt}`;
    waiting.from = { name: i18n.tc('sender', 'Team'), role: 'team', label: 'varios mensajes' };
  }

  /** «Ejecutor 1 trabajando, con 2 mensajes tuyos sin entregar · Ejecutor 2 libre · …» */
  /**
   * Where one member stands, for the others: waiting for the user, out of quota (and until when), renewing its
   * session, working (since when, on what), waiting for a background job, or free (since when).
   */
  _memberState(team, m) {
    const h = this.host;
    const t = h.threads.get(m.threadId);
    if (!t) return null;
    const r = h._rt(t);
    const at = (sec) => new Date(sec * 1000).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
    const nameOf = (id) => h.accountsById.get(id)?.name ?? 'otro modelo';
    let state;
    const asks = r.approvals.size ? [...r.approvals.keys()].map((id) => t.items?.find((i) => i.id === id)) : [];
    if (asks.length && asks.every((i) => i?.reviewBy && !i.escalated && !i.resolution)) state = `BLOQUEADO esperando un permiso del orquestador («${clip(String(asks[0].output || asks[0].title || '').split('\n')[0], 80)}»)`;
    else if (asks.length) {
      // Said in full: an orchestrator that only read «waiting for the user» took it for a question of the member's
      // that hadn't reached it, searched for it and asked the member to send it again.
      const stopped = asks.find((i) => i?.guard);
      state = `BLOQUEADO esperando al usuario: ${stopped ? `Relevo le ha detenido un comando (${clip(stopped.guard, 80)}) que solo él puede permitir` : 'le ha hecho una pregunta o le pide un permiso'}. Ya lo tiene en pantalla; no es para ti ni se ha perdido ningún mensaje suyo`;
    }
    else if (!r.isRunning && r.pendingRelay) state = `SIN CUOTA: pasa a ${nameOf(r.pendingRelay.accountId)} en unos segundos`;
    else if (!r.isRunning && r.resumeAt) state = r.resumeUnknown ? 'SIN CUOTA: retoma solo en cuanto vuelva (se comprueba cada pocos minutos)' : `SIN CUOTA: retoma solo hacia las ${at(r.resumeAt)}`;
    else if (!r.isRunning && r.limit) state = 'SIN CUOTA: parado hasta que el usuario decida';
    else if (m.noteRequested) state = 'renovando su sesión (escribe su nota de traspaso)';
    else if (r.isRunning) {
      const since = r.turnStartedAt ? ` desde las ${at(r.turnStartedAt)}` : '';
      const doing = r.statusLine && !/^Trabajando/.test(r.statusLine) ? `: ${clip(r.statusLine.replace(/\s+/g, ' '), 70)}` : '';
      state = `trabajando${since}${doing}`;
    } else if (r.backgroundTasks?.length) {
      const first = Math.min(...r.backgroundTasks.map((b) => b.startedAt ?? Infinity));
      state = `esperando un trabajo en segundo plano${Number.isFinite(first) ? ` desde las ${at(first)}` : ''} (${r.backgroundTasks.map((b) => clip(b.description ?? '', 50)).slice(0, 2).join(', ')})`;
    } else {
      const last = t.items?.at(-1)?.date;
      state = `libre${last ? ` desde las ${at(last)}` : ''}`;
    }
    const extra = [];
    // How full its session is (each command rereads it all: what a task in a fresh session saves).
    const used = r.context?.used ?? 0;
    if (m.role !== 'orchestrator' && used >= 100_000) extra.push(`sesión con ${Math.round(used / 1000)} k tokens`);
    if (r.pendingSwitch && !r.pendingSwitch.auto) extra.push(`cambiará a ${nameOf(r.pendingSwitch.accountId)} al quedar libre`);
    if (t.home) extra.push(`en un modelo de reserva hasta que vuelva la cuota de ${nameOf(t.home.accountId)}`);
    return { t, r, state: extra.length ? `${state}; ${extra.join('; ')}` : state };
  }

  /**
   * Where the team stands, as one member reads it (everyone but itself). The orchestrator also sees what waits
   * for each one and what became of the orders it sent.
   */
  _status(team, self, { board = true } = {}) {
    const lead = self?.role === 'orchestrator';
    const parts = team.members.filter((m) => m !== self).map((m) => {
      const s = this._memberState(team, m);
      if (!s) return null;
      const label = m.role === 'orchestrator' ? `${m.name} (orquestador)` : m.name;
      if (isPaused(m)) s.state = this.host._rt(s.t).isRunning ? `EN PAUSA al acabar su turno (no le des órdenes); ahora ${s.state}` : 'EN PAUSA: lo ha parado el usuario para ahorrar cuota; no le des órdenes';
      const task = m.task?.text ? ` · tarea «${clip(m.task.text, lead ? 90 : 60)}» (${m.task.state} desde las ${new Date(m.task.since * 1000).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })})` : '';
      if (!lead) return `${label} ${s.state}${task}`;
      const waiting = s.t.queued.filter((q) => q.team).reduce((n, q) => n + (q.merged ? (q.text.match(/^\[/gm) ?? []).length : 1), 0);
      const parked = m.parked ? `, con una orden tuya pendiente de darle al terminar («${clip(m.parked.text.replace(/\s+/g, ' '), 60)}»)` : '';
      return `${label} ${s.state}${waiting ? `, con ${waiting} mensaje${waiting === 1 ? '' : 's'} en cola que leerá al terminar` : ''}${parked}${task}`;
    }).filter(Boolean);
    const paused = team.status === 'paused' ? (lead ? `EQUIPO EN PAUSA: tus órdenes se retienen sin entregar hasta que el usuario las revise (${team.held.length} retenidas). ` : 'EQUIPO EN PAUSA. ') : '';
    const news = lead ? this._outboxNews(team) : [];
    const out = news.length ? `\nQué ha sido de tus mensajes: ${news.join(' | ')}` : '';
    const off = team.members.filter((m) => isPaused(m));
    const crew = team.members.filter((m) => m.role !== 'orchestrator');
    const available = lead && off.length ? `\nDisponibles: ${crew.length - off.length} de ${crew.length}${crew.length > off.length ? ` (${crew.filter((m) => !isPaused(m)).map((m) => m.name).join(', ')})` : ''}; en pausa: ${off.map((m) => m.name).join(', ')}.` : '';
    return `${paused}Estado del equipo: ${parts.join(' | ')}${available}${lead && board ? this._boardLine(team) : ''}${lead ? this._asksLine(team) : ''}${out}`;
  }
}

/** A timer or a plain wait: Antigravity's schedule, sleep / Start-Sleep / timeout. */
export function isWaitTool(name, title, input) {
  const n = String(name ?? '').toLowerCase();
  if (['schedule', 'wait', 'sleep', 'timer', 'set_timer', 'wait_for', 'scheduler'].includes(n)) return true;
  const cmd = String(input?.command ?? title ?? '').trim();
  return /^(sleep|Start-Sleep|timeout(\.exe)?\s+\/t)\b/i.test(cmd);
}

/** Tools the orchestrator and the researcher use without asking: reading and searching, never writing. */
const READ_ONLY = new Set(['Read', 'Glob', 'Grep', 'LS', 'WebSearch', 'WebFetch', 'NotebookRead', 'TodoWrite', 'Task', 'Agent']);

/**
 * The index of a report, from its own headings, never summed up by a model: its conclusion (or «Respuesta: …»
 * line) and one line per section with its number and title, at most `max` characters. Markdown headings first
 * (`## 3. Riesgos`); without two of them, the numbered lines that start a line (`3. Riesgos: …`, up to the first
 * colon or dash); without those either, the start of the report. Headings inside code blocks are not headings.
 */
export function reportIndex(text, max = INDEX_MAX) {
  const s = String(text ?? '').trim();
  let fence = false;
  const lines = s.split('\n').filter((l) => { if (/^\s*(```|~~~)/.test(l)) { fence = !fence; return false; } return !fence; });
  const plain = (l) => l.replace(/^[ \t]*#{1,6}[ \t]+/, '').replace(/\*\*|__/g, '').replace(/^[ \t>*_-]+/, '').replace(/[ \t#]+$/, '').trim();
  const lead = (l) => /^(conclusi[oó]n|respuesta)\b/i.test(plain(l));
  const top = lines.find(lead);
  const conclusion = top ? clip(plain(top), 400) : '';
  let heads = lines.filter((l) => /^#{1,6}[ \t]+\S/.test(l) && !lead(l)).map(plain).filter(Boolean);
  if (heads.length < 2) {
    heads = lines.map((l) => /^(?:\*\*|__)?(\d{1,3})[.)][ \t]+(.+)$/.exec(l)).filter(Boolean)
      .map(([, n, rest]) => `${n}. ${plain(rest).split(/:\s|\.\s|\s[—–-]\s/)[0].replace(/[.:]$/, '')}`);
  }
  if (!heads.length) return clip(s, max);
  const head = `${conclusion ? `${conclusion}\n` : ''}Apartados (${heads.length}):\n`;
  const width = Math.max(40, Math.min(120, Math.floor((max - head.length) / heads.length) - 3));
  const out = [];
  let used = head.length;
  for (const [i, h] of heads.entries()) {
    const line = `- ${clip(h, width)}`;
    const more = `- … y ${heads.length - i} más (en el fichero)`;
    if (used + line.length + 1 + (i < heads.length - 1 ? more.length + 1 : 0) > max) { out.push(more); break; }
    out.push(line);
    used += line.length + 1;
  }
  return `${head}${out.join('\n')}`;
}

/** A review handed on as its index: where it is whole, and to read there what the orchestrator acts on. */
export function indexedText(what, report, file) {
  const n = String(report ?? '').trim().length.toLocaleString('es-ES', { useGrouping: 'always' });
  return `${what}: aquí va solo su índice. Entera (${n} caracteres) en ${file}\n\n${reportIndex(report)}\n\nAntes de opinar, encargar algo o cambiar el plan por uno de sus puntos, lee ese punto entero en el fichero. Para dar una opinión general, léelo entero.`;
}

/**
 * A long text handed on to an agent: whole up to LONG_MAX; past it, its start, a notice that it was cut and
 * where to read it whole (`where`: a path, or a place said in words).
 */
export function wholeText(text, where = null) {
  const s = String(text ?? '').trim();
  if (s.length <= LONG_MAX) return s;
  const n = (x) => x.toLocaleString('es-ES', { useGrouping: 'always' });
  return `${clip(s, LONG_MAX)}\n\n[Recortado por Relevo: tiene ${n(s.length)} caracteres y aquí van los primeros ${n(LONG_MAX)}. ${where ? `Entero en ${where}.` : 'Lo que falta no está guardado aparte.'}]`;
}

/**
 * A report as the orchestrator reads it: markdown made plain (no headings, bold or table borders; a table row
 * becomes «a · b · c»). Nothing is cut: brevity is asked of the agents, never imposed on what they found.
 */
export function compactReport(text) {
  let s = String(text ?? '')
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/^[ \t]*\|?[ \t]*:?-{3,}[-:| \t]*$\n?/gm, '')
    .replace(/^[ \t]*\|(.+)\|[ \t]*$/gm, (m, row) => row.split('|').map((c) => c.trim()).filter(Boolean).join(' · '))
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return s;
}

/**
 * Of what an agent wrote in a turn, its report: the last message that carries a status line, else its last
 * message. What came before is progress («voy a…», «ahora reviso…»), not for the orchestrator.
 */
export function finalMessage(messages) {
  const list = (messages ?? []).map((m) => String(m ?? '')).filter((m) => m.trim());
  if (!list.length) return '';
  for (let i = list.length - 1; i >= 0; i--) if (/^\s*\**ESTADO:?\**\s*(hecho|esperando|bloqueado)/im.test(withoutOrders(list[i]))) return list.slice(i).join('\n\n');
  return list[list.length - 1];
}

function headTail(text, n) {
  const s = String(text ?? '').trim();
  if (s.length <= n) return s;
  const head = Math.floor(n * 0.35);
  return `${clip(s, head)}\n[…]\n${s.slice(-(n - head))}`;
}
