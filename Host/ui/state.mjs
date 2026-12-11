// Shared by the desktop page (browser) and its gateway in the host (Node): pairing links, protocol messages
// and how a host's state follows them. No Node or DOM APIs here.
//
// Messages follow Swift's synthesized Codable (RelevoProtocol): `{ "case": { "label": value } }`, unlabeled
// values under `_0`, cases without values as `{}`, dates in Unix seconds, UUIDs as uppercase strings.

export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 47820;

/** `relevocompanion://pair?v=1&id=…&name=…&key=…&port=…&addrs=…` → pairing info, or null. */
export function parsePairingLink(link) {
  let url;
  try { url = new URL(String(link).trim()); } catch { return null; }
  if (url.protocol !== 'relevocompanion:') return null;
  // `relevocompanion://pair?…`: browsers put "pair" in host or at the start of the path.
  if (url.host !== 'pair' && !/^\/*pair$/.test(url.pathname)) return null;
  const q = url.searchParams;
  const id = q.get('id'), key = q.get('key');
  if (!id || !key || base64urlLength(key) < 16) return null;
  const port = Number(q.get('port'));
  return {
    serverId: id,
    name: q.get('name') || 'Host',
    key,
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : null,
    host: q.get('host') || null,
    addresses: (q.get('addrs') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  };
}

function base64urlLength(s) {
  const clean = s.replace(/=+$/, '');
  return /^[A-Za-z0-9_-]+$/.test(clean) ? Math.floor((clean.length * 3) / 4) : 0;
}

/** A fresh state for one host: what the host shares (snapshot), the transcripts seen and the live activity. */
export function emptyHostData() {
  return { snapshot: null, threads: new Map(), activity: null };
}

/** Applies a server message to a host's state; returns the message's case name. */
export function applyServerMessage(data, msg) {
  const [name] = Object.keys(msg ?? {});
  const a = msg?.[name] ?? {};
  switch (name) {
    case 'snapshot': data.snapshot = a._0; break;
    case 'snapshotPatch': if (data.snapshot) data.snapshot = applySnapshotPatch(data.snapshot, a._0); break;
    case 'thread': data.threads.set(a._0.id, a._0); break;
    case 'threadPatch': {
      const t = data.threads.get(a._0.id);
      if (t) data.threads.set(t.id, applyPatch(t, a._0)); // the full transcript always arrives first
      break;
    }
    case 'activity': data.activity = a._0; break;
    default: break;
  }
  return name;
}

/** Snapshot lists whose entries go by id: only the entries (and the fields of them) that changed travel. */
const SNAPSHOT_LISTS = ['threads', 'accounts', 'projects', 'hostTeams'];

/**
 * What changed from one snapshot to the next, or null if nothing did. Top-level values go whole (`set`);
 * the lists go as their ids in order plus, per changed entry, only its changed fields (`$unset` names the
 * fields it no longer has). A team's findings and decisions, most of the snapshot, then travel only when
 * they change, not every few seconds with each preview or quota update.
 */
export function diffSnapshot(prev, next) {
  const same = (x, y) => x === y || JSON.stringify(x) === JSON.stringify(y);
  const set = {}, lists = {}, unset = [];
  let changed = false;
  for (const key of Object.keys(prev)) if (!(key in next)) { unset.push(key); changed = true; }
  for (const [key, value] of Object.entries(next)) {
    const old = prev[key];
    if (SNAPSHOT_LISTS.includes(key) && Array.isArray(value) && Array.isArray(old) && value.every((x) => x?.id != null)) {
      const before = new Map(old.map((x) => [x.id, x]));
      const upsert = [];
      for (const item of value) {
        const was = before.get(item.id);
        if (!was) { upsert.push(item); continue; }
        const fields = {};
        for (const [f, v] of Object.entries(item)) if (!same(v, was[f])) fields[f] = v;
        const gone = Object.keys(was).filter((f) => !(f in item));
        if (Object.keys(fields).length || gone.length) upsert.push({ ...fields, id: item.id, ...(gone.length ? { $unset: gone } : {}) });
      }
      const ids = value.map((x) => x.id);
      if (upsert.length || !same(ids, old.map((x) => x.id))) { lists[key] = { ids, upsert }; changed = true; }
    } else if (!same(value, old)) { set[key] = value; changed = true; }
  }
  if (!changed) return null;
  return { ...(Object.keys(set).length ? { set } : {}), ...(Object.keys(lists).length ? { lists } : {}), ...(unset.length ? { unset } : {}) };
}

/** The snapshot a `snapshotPatch` describes, from the one before it. */
export function applySnapshotPatch(prev, patch) {
  const next = { ...prev, ...(patch.set ?? {}) };
  for (const key of patch.unset ?? []) delete next[key];
  for (const [key, { ids, upsert }] of Object.entries(patch.lists ?? {})) {
    const before = new Map((prev[key] ?? []).map((x) => [x.id, x]));
    for (const change of upsert) {
      const { $unset, ...fields } = change;
      const item = { ...(before.get(change.id) ?? {}), ...fields };
      for (const f of $unset ?? []) delete item[f];
      before.set(change.id, item);
    }
    next[key] = ids.map((id) => before.get(id)).filter(Boolean);
  }
  return next;
}

/** New or changed items replace theirs by id, in transcript order; title, count and live state follow. */
export function applyPatch(thread, patch) {
  const items = thread.items.slice();
  const index = new Map(items.map((item, i) => [item.id, i]));
  for (const item of patch.upserts) {
    const i = index.get(item.id);
    if (i === undefined) { index.set(item.id, items.length); items.push(item); } else items[i] = item;
  }
  const next = { ...thread, items, title: patch.title, totalItems: patch.totalItems, runtime: patch.runtime };
  if ('worktree' in patch) next.worktree = patch.worktree ?? undefined; // the Node host's worktree (or its removal)
  return next;
}

/**
 * A project's threads as the lists show them: those you never placed by dragging (new ones) first, newest first,
 * then the ones you placed, in your order (hosts with «threadOrder»; others send no order: newest first).
 */
export function sortThreads(threads) {
  const fresh = threads.filter((t) => t.order == null).sort((a, b) => b.updatedAt - a.updatedAt);
  const placed = threads.filter((t) => t.order != null).sort((a, b) => a.order - b.order || b.updatedAt - a.updatedAt);
  return [...fresh, ...placed];
}

/** Client messages (desktop → host), shaped as the host decodes them. */
export const Client = {
  // `snapshotPatch`: after the first snapshot the host may send only what changed (see diffSnapshot).
  hello: (device) => ({ hello: { device, version: PROTOCOL_VERSION, features: ['snapshotPatch'] } }),
  subscribe: (threadId) => ({ subscribe: threadId ? { threadId } : {} }),
  // `ask`: the orchestrator's request (P7) this message answers (hosts with «teamAsks»).
  send: (threadId, text, ask = null) => ({ send: { threadId, text, ...(ask ? { ask } : {}) } }),
  sendNow: (threadId, text, ask = null) => ({ sendNow: { threadId, text, ...(ask ? { ask } : {}) } }),
  dequeue: (threadId, messageId) => ({ dequeue: { threadId, messageId } }),
  sendQueuedNow: (threadId, messageId) => ({ sendQueuedNow: { threadId, messageId } }),
  resumeQueue: (threadId) => ({ resumeQueue: { threadId } }),
  stop: (threadId) => ({ stop: { threadId } }),
  approve: (threadId, itemId, optionId) => ({ approve: { threadId, itemId, optionId } }),
  answer: (threadId, itemId, answers) => ({ answer: { threadId, itemId, answers } }),
  select: (threadId, accountId, model, clean = false) => ({ select: { threadId, accountId, model, ...(clean ? { clean: true } : {}) } }),
  relay: (threadId, accountId, model) => ({ relay: { threadId, accountId, model } }),
  setEffort: (threadId, effort) => ({ setEffort: effort ? { threadId, effort } : { threadId } }),
  setMode: (threadId, mode) => ({ setMode: { threadId, mode } }),
  setDraft: (threadId, text) => ({ setDraft: { threadId, text } }),
  suggestion: (threadId, action) => ({ suggestion: { threadId, action } }),
  setLimitPlan: (threadId, plan) => ({ setLimitPlan: plan ? { threadId, plan } : { threadId } }),
  limitAction: (threadId, action) => ({ limitAction: { threadId, action } }),
  newThread: (projectId, requestId) => ({ newThread: { projectId, requestId } }),
  refreshUsage: () => ({ refreshUsage: {} }),
};

export const uuid = () => (globalThis.crypto?.randomUUID?.() ?? fallbackUUID()).toUpperCase();
function fallbackUUID() {
  const h = [...Array(32)].map(() => Math.floor(Math.random() * 16).toString(16)).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20)}`;
}

/**
 * What an order's numbers stand for, as lines to show under it: «#795 · the decision's text», «T12 · Ejecutor 2:
 * …». From what the host noted on the message (refs: also a decision that's gone since), else from the team as
 * it is now. `x`: an order as the window parses it ({ type, body, tarea, quitar }).
 */
export function orderRefLines(x, refs, team) {
  const nums = (v) => [...new Set(String(v ?? '').match(/\d+/g)?.map(Number) ?? [])];
  const dec = (id) => refs?.d?.[id] ?? team?.decisions?.find((d) => d.id === id)?.text;
  const mil = (id) => refs?.m?.[id] ?? team?.milestones?.find((m) => m.id === id)?.text;
  const task = (id) => { if (refs?.t?.[id]) return refs.t[id]; const t = [...(team?.board?.open ?? []), ...(team?.board?.closed ?? [])].find((y) => y.id === id); return t ? `${t.owner}: ${String(t.text).replace(/\s+/g, ' ')}` : undefined; };
  const line = (tag, text) => (text ? [{ tag, text }] : []);
  if (x.type === 'fijar' || x.type === 'soltar' || x.type === 'descartar') return nums(x.body || x.to).flatMap((id) => line(`#${id}`, dec(id)));
  if (x.type === 'hecho') return nums(x.quitar ?? (x.body || x.to)).flatMap((id) => line(`#${id}`, mil(id)));
  if (x.type === 'hito' && x.tarea) return [...nums(x.tarea).flatMap((id) => line(`T${id}`, task(id))), ...nums(x.body).slice(0, 1).flatMap((id) => line(`→ #${id}`, mil(id)))];
  if (['cerrar', 'pausar', 'reanudar', 'integrar'].includes(x.type) && x.tarea) return nums(x.tarea).flatMap((id) => line(`T${id}`, task(id)));
  if (x.type === 'pedir' && x.quitar) return nums(x.quitar).flatMap((id) => line(`P${id}`, refs?.p?.[id] ?? team?.asks?.find((a) => a.id === id)?.text));
  return [];
}

