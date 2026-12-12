// A long session is compacted with the agent's own command (Claude Code's /compact, Codex's thread/compact/start,
// agy's /compact) where it has one: no handoff note turn and nothing handed over.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Host, CACHE_TTL, IDLE_RENEW, COMPACT } from '../lib/host.mjs';
import { CodexSession } from '../lib/codex.mjs';
import { ClaudeSession } from '../lib/claude.mjs';

const P = Host.prototype;
const nowS = () => Date.now() / 1000;

/** Host methods on a stand-in, with one thread whose agent can compact (or not). */
function stand({ canCompact = true, team = false } = {}) {
  const notices = [], started = [], nexts = [], compacts = [];
  const session = canCompact ? { compact: () => { compacts.push(1); return true; }, interrupt() {} } : { interrupt() {} };
  const t = { id: 'T', accountId: 'CX', model: 'terra', sessionId: 's1', items: [], queued: [], ...(team ? { team: 'X' } : {}) };
  const r = { isRunning: false, approvals: new Map(), backgroundTasks: [], context: { used: 450_000, window: 1_000_000 } };
  const h = {
    settings: { renewAt: 400_000 }, agents: new Map([['T', session]]), threads: new Map([['T', t]]),
    _rt: () => r, _changed() {}, _saveThread() {}, _checkRestart() {},
    _append: (th, it) => { notices.push(it.text); th.items.push({ ...it, date: nowS() }); },
    _startTurn: (th, text, p, meta) => { started.push(meta?.from?.label ?? text); r.isRunning = true; },
    _next: (th) => nexts.push(th.id),
    teams: { renewIfFull: () => false, memberOf: () => null },
  };
  for (const k of ['_compact', '_compactDone', '_maybeRenewSolo', '_renewLimit', '_renewAt']) h[k] = P[k];
  return { h, t, r, notices, started, nexts, compacts };
}

test('a long session compacts with the agent\'s own command instead of a handoff note, and what waits goes after it', async () => {
  const { h, t, r, notices, started, nexts, compacts } = stand();
  assert.equal(h._maybeRenewSolo(t), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(compacts, [1], 'the agent compacts');
  assert.deepEqual(started, [], 'no note turn');
  assert.equal(r.isRunning, true, 'nothing else starts meanwhile');
  assert.match(notices.at(-1), /La sesión va por 450 k tokens de contexto: el agente compacta su contexto con su propio comando/);
  h._compactDone(t, true);
  assert.equal(r.isRunning, false);
  assert.equal(r.context, null, 'the size it had is gone');
  assert.match(notices.at(-1), /Contexto compactado \(iba por 450 k tokens\)/);
  assert.deepEqual(nexts, ['T'], 'what waits goes now');
  clearTimeout(r.compactTimer);

  // Still too big a moment later: a handoff note and a fresh session, not another compaction.
  r.context = { used: 420_000, window: 1_000_000 };
  assert.equal(h._maybeRenewSolo(t), true);
  assert.deepEqual(compacts, [1]);
  assert.deepEqual(started, ['traspaso']);

  // You asked for a renewal: that, with its note, not a compaction.
  const s2 = stand();
  s2.t.renewWanted = true;
  s2.r.context = { used: 30_000, window: 1_000_000 };
  assert.equal(s2.h._maybeRenewSolo(s2.t), true);
  assert.deepEqual(s2.compacts, []);
  assert.deepEqual(s2.started, ['traspaso']);
});

test('an agent that can\'t compact is renewed with its handoff note, and one whose compaction failed doesn\'t try again in that session', async () => {
  const none = stand({ canCompact: false });
  assert.equal(none.h._maybeRenewSolo(none.t), true);
  assert.deepEqual(none.started, ['traspaso']);

  const { h, t, r, notices, started, compacts } = stand();
  assert.equal(h._maybeRenewSolo(t), true);
  await new Promise((resolve) => setImmediate(resolve));
  // It ended without compacting: with its context still full, the note turn starts right away.
  h._compactDone(t, false);
  assert.match(notices.find((n) => /no ha podido compactar/.test(n)) ?? '', /no ha podido compactar su contexto/);
  assert.equal(t.noCompact, 's1');
  assert.deepEqual(started, ['traspaso']);
  assert.deepEqual(compacts, [1]);
  clearTimeout(r.compactTimer);

  // A CLI that refuses the request (compact() gives false): given up at once, no hanging turn.
  const refused = stand();
  refused.h.agents.set('T', { compact: async () => false, interrupt() {} });
  refused.r.context = { used: 100_000, window: 1_000_000 };
  refused.t.renewIdle = true;
  assert.equal(refused.h._maybeRenewSolo(refused.t), true);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(refused.r.compacting, null);
  assert.equal(refused.r.isRunning, false, 'no turn left hanging');
  assert.deepEqual(refused.started, [], 'idle and not full: nothing else for now');
  refused.r.context = { used: 450_000, window: 1_000_000 };
  assert.equal(refused.h._maybeRenewSolo(refused.t), true);
  assert.deepEqual(refused.started, ['traspaso'], 'full: its note turn, without trying to compact again');
  assert.ok(COMPACT.timeout > 0);
});

test('the idle window follows how long the provider keeps the prompt in its cache: an hour for Claude with a subscription', () => {
  const at = 1_800_000_000;
  const claudePlan = { id: 'CL', kind: 'claude', def: { type: 'claude' }, status: { loggedIn: true } };
  const claudeKey = { id: 'CK', kind: 'claude', usesAPIKey: true, def: { type: 'api' } };
  const codex = { id: 'CX', kind: 'codex', def: { type: 'codex' } };
  const ttl = (a) => P._cacheTtl.call({ _account: () => a }, { id: 'T' });
  assert.equal(ttl(claudePlan), CACHE_TTL.claudePlan);
  assert.equal(ttl(claudeKey), CACHE_TTL.other);
  assert.equal(ttl(codex), CACHE_TTL.other);

  const due = (account, idle) => {
    const t = { id: 'T', sessionId: 's1', queued: [], items: [{ kind: 'assistant', date: at - idle }] };
    const r = { isRunning: false, approvals: new Map(), backgroundTasks: [], context: { used: 250_000, window: 1_000_000 } };
    const h = { settings: { renewIdle: true, renewAt: 400_000 }, _rt: () => r, _account: () => account };
    for (const k of ['_idleRenewDue', '_renewLimit', '_renewAt', '_cacheTtl']) h[k] = P[k];
    return h._idleRenewDue(t, at);
  };
  assert.equal(due(codex, IDLE_RENEW.after), true);
  assert.equal(due(claudePlan, IDLE_RENEW.after), false, 'with an hour of cache, four minutes is too soon');
  assert.equal(due(claudePlan, 3600 - 60), true);
  assert.equal(due(claudePlan, 3600), false);
});

test('Codex compacts with thread/compact/start and says so once, as its turn ends', async () => {
  const s = new CodexSession({ bin: 'codex', cwd: '/', env: {}, model: '', mode: 'full' });
  const asked = [];
  s.rpc = { request: async (method, params) => { asked.push([method, params]); return { result: {} }; }, kill() {} };
  s.ready = true;
  s.threadId = 'th-1';
  const events = [];
  for (const e of ['compacted', 'notice', 'turnFinished']) s.on(e, (x) => events.push([e, x]));
  assert.equal(await s.compact(), true);
  assert.deepEqual(asked[0], ['thread/compact/start', { threadId: 'th-1' }]);
  s._notification('turn/started', { turn: { id: 'turn-c' } });
  s._notification('item/completed', { item: { type: 'contextCompaction', id: 'i1' } });
  s._notification('thread/compacted', { threadId: 'th-1' });
  s._notification('turn/completed', { turn: { id: 'turn-c', status: 'completed' } });
  assert.deepEqual(events.filter(([e]) => e !== 'turnFinished'), [['compacted', { ok: true }]], 'once, and no notice');
  assert.equal(events.at(-1)[0], 'turnFinished');

  // By itself, in a turn of work: a notice, once.
  events.length = 0;
  s.turnId = 'turn-w';
  s._notification('item/completed', { item: { type: 'contextCompaction', id: 'i2' } });
  s._notification('thread/compacted', { threadId: 'th-1' });
  assert.deepEqual(events, [['notice', 'Codex ha compactado el contexto']]);

  // A Codex that refuses the request.
  const old = new CodexSession({ bin: 'codex', cwd: '/', env: {}, model: '', mode: 'full' });
  old.rpc = { request: async () => ({ error: { message: 'unknown method' } }), kill() {} };
  old.ready = true; old.threadId = 'th-2';
  assert.equal(await old.compact(), false);
  assert.equal(old.turnActive, false);
});

test('Claude Code compacts with /compact; a compaction that didn\'t happen says so', () => {
  const s = new ClaudeSession({ bin: 'claude', cwd: '/', env: {}, model: 'default', mode: 'full', resumeId: 'sess-1' });
  const sent = [];
  s.send = (text) => { sent.push(text); s.turnActive = true; };
  const events = [];
  for (const e of ['compacted', 'notice', 'selfCompacted']) s.on(e, (x) => events.push([e, x]));
  assert.equal(s.compact(), true);
  assert.deepEqual(sent, ['/compact']);
  s._line(JSON.stringify({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 420000 } }));
  s._line(JSON.stringify({ type: 'result', subtype: 'success', result: '', usage: {} }));
  assert.deepEqual(events, [['compacted', { ok: true }]]);

  events.length = 0;
  s.compact();
  s._line(JSON.stringify({ type: 'result', subtype: 'success', result: 'Not enough messages to compact.', usage: {} }));
  assert.deepEqual(events, [['compacted', { ok: false }]]);

  // By itself: the notice as before, and a team's task counts it.
  events.length = 0;
  s._line(JSON.stringify({ type: 'system', subtype: 'compact_boundary' }));
  assert.deepEqual(events, [['notice', 'Claude ha compactado el contexto'], ['selfCompacted', undefined]]);
  assert.equal(new ClaudeSession({ bin: 'claude', cwd: '/', env: {}, model: 'default', mode: 'full' }).compact(), false, 'no session yet');
});

test('a CLI that takes its compaction command as a message compacted nothing: no session on that subscription tries again, and a task it made room for starts after a handoff note', async () => {
  const { h, t, r, notices, nexts, compacts } = stand({ team: true });
  const renewals = [];
  h.teams.renewIfFull = (th, o) => { renewals.push(o); return true; };
  t.accountId = 'AGY';
  r.context = { used: 126_000, window: 1_000_000 };
  assert.equal(h._compact(t, 'Tarea nueva', { forTask: true }), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(compacts, [1]);
  // What the session says as its turn ends (Host wires it to r.compacting), then the turn ending.
  r.compacting.ok = false;
  r.compacting.asText = true;
  h._compactDone(t, false);
  clearTimeout(r.compactTimer);
  assert.match(notices.at(-1), /recibió su comando de compactar como un mensaje y no ha compactado nada/);
  assert.ok(!notices.some((n) => /Contexto compactado/.test(n)), 'never "compacted" when it wasn\'t');
  assert.deepEqual(renewals, [{ forTask: true }], 'the task it made room for waits for a fresh session, whatever the size');
  assert.deepEqual(nexts, [], 'the task doesn\'t go into the big session');

  // Another session on that subscription (a new one, or another member) doesn't try: its note instead.
  t.sessionId = 's2';
  r.isRunning = false;
  t.compactedAt = 0;
  assert.equal(h._compact(t, 'La sesión va por 450 k'), false);
  const other = stand();
  other.t.accountId = 'CX';
  other.h.compactAsText = h.compactAsText;
  assert.equal(other.h._compact(other.t, 'otra suscripción'), true, 'another subscription still compacts');
  clearTimeout(other.r.compactTimer);

  // A plain failure (a timeout, an error) is not that: other sessions may still try.
  const plain = stand({ team: true });
  plain.t.accountId = 'AGY2';
  plain.h.teams.renewIfFull = () => false;
  assert.equal(plain.h._compact(plain.t, 'x'), true);
  plain.h._compactDone(plain.t, false);
  clearTimeout(plain.r.compactTimer);
  assert.equal(plain.h.compactAsText?.has('AGY2') ?? false, false);
  assert.match(plain.notices.at(-1), /no ha podido compactar su contexto/);
});
