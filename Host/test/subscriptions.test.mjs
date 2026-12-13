// One subscription per provider, and sign-ins that never pass through Relevo.
//
// A plan's limits are meant for one person's ordinary use, so the host refuses a second subscription of the
// same provider, never moves work to one that exists from before the rule, and leaves signing in to a Claude
// account to Claude Code's own flow in a terminal. Pay-per-use API keys are a different thing and can be added.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Host } from '../lib/host.mjs';
import { LoginSession } from '../lib/login.mjs';
import { buildAccount, isSubscription, SUBSCRIPTION_TYPES } from '../lib/accounts.mjs';

const P = Host.prototype;
/** A runtime account as the host keeps it. */
const account = (id, type, extra = {}) => ({ id, provider: type, name: extra.name ?? id, def: { id, type, ...extra.def }, status: extra.status ?? { loggedIn: true }, models: [{ id: 'default' }], defaultModel: 'default' });
/** A host with only what the account rules read. */
const hostWith = (accounts) => {
  const h = {
    accounts, accountsById: new Map(accounts.map((a) => [a.id, a])), state: { accountList: accounts.map((a) => a.def) },
    _exhausted: () => false, _limitedUntil: () => null, _used: () => 0, _accountsChanged() {}, _refreshAccount() {},
  };
  for (const k of ['_subscriptionOf', '_secondSubscription', '_extraSubscription', '_usableTarget', '_offers', '_defFrom', 'addAccount']) h[k] = P[k];
  return h;
};

test('a subscription is a sign-in with a provider plan; an API key or an ACP agent is not', () => {
  assert.deepEqual([...SUBSCRIPTION_TYPES], ['claude', 'codex', 'antigravity', 'grok', 'opencode']);
  assert.equal(isSubscription({ type: 'claude' }), true);
  assert.equal(isSubscription({ type: 'codex' }), true);
  assert.equal(isSubscription({ type: 'antigravity' }), true);
  assert.equal(isSubscription({ type: 'codex', keyLogin: true }), false, 'Codex with an OpenAI API key pays per use');
  assert.equal(isSubscription({ type: 'grok' }), true);
  assert.equal(isSubscription({ type: 'grok', keyLogin: true }), false, 'Grok Build with an API key pays per use');
  assert.equal(isSubscription({ type: 'api', preset: 'deepseek' }), false);
  assert.equal(isSubscription({ type: 'acp', preset: 'gemini' }), false);
  // A Codex account whose check says it is signed in with an API key, even without the stored mark.
  assert.equal(isSubscription(account('CX', 'codex', { status: { loggedIn: true, payPerUse: true } })), false);
  assert.equal(isSubscription(null), false);
});

test('a second subscription of a provider is refused; API keys and other providers are not', () => {
  const h = hostWith([account('C1', 'claude', { name: 'Claude' }), account('X1', 'codex', { name: 'Codex' })]);
  assert.throws(() => h.addAccount({ type: 'claude' }), /una sola suscripción por proveedor, y ya tienes «Claude»/);
  assert.throws(() => h.addAccount({ type: 'codex' }), /ya tienes «Codex»/);
  assert.equal(h.state.accountList.length, 2, 'nothing was added');
  // Codex with an OpenAI API key, a pay-per-use API and another provider's subscription are fine.
  h.accounts = [...h.accounts]; // addAccount reads the runtime list for the rule and writes the stored one
  assert.ok(h.addAccount({ type: 'codex', keyLogin: true, name: 'Codex API' }).accountId);
  assert.equal(h.state.accountList.at(-1).keyLogin, true);
  assert.ok(h.addAccount({ type: 'api', preset: 'deepseek', apiKey: 'k' }).accountId);
  assert.ok(h.addAccount({ type: 'antigravity' }).accountId);
  assert.equal(h.state.accountList.at(-1).isolated, undefined, 'the only Google sign-in uses your own agy login');
  // The mark is for Codex only: it doesn't let a second Claude subscription in.
  assert.throws(() => h.addAccount({ type: 'claude', keyLogin: true }), /una sola suscripción/);
});

test('signing in with a plan on an account next to the provider\'s subscription is refused', () => {
  const sub = account('X1', 'codex', { name: 'Codex' });
  const keyed = account('X2', 'codex', { name: 'Codex API', def: { keyLogin: true } });
  const h = hostWith([sub, keyed, account('C1', 'claude')]);
  assert.equal(h._secondSubscription(sub), null, 'the subscription itself signs in again freely');
  assert.equal(h._secondSubscription(keyed), sub, 'a ChatGPT sign-in there would make a second Codex subscription');
  assert.equal(h._secondSubscription(account('D', 'api')), null);
  // With no subscription of that provider yet, the account may sign in with one.
  assert.equal(hostWith([keyed])._secondSubscription(keyed), null);
});

test('a second subscription from before the rule is never used, and no work moves to it', () => {
  const first = account('C1', 'claude', { name: 'Claude' });
  const second = account('C2', 'claude', { name: 'Claude 2' });
  const codex = account('X1', 'codex');
  const key = account('X2', 'codex', { def: { keyLogin: true } });
  const h = hostWith([first, second, codex, key]);
  assert.equal(h._extraSubscription(first), null);
  assert.equal(h._extraSubscription(second), first);
  assert.equal(h._extraSubscription(codex), null);
  assert.equal(h._extraSubscription(key), null, 'an API key next to a subscription is fine');
  assert.equal(h._usableTarget('C1', 'default'), true);
  assert.equal(h._usableTarget('C2', 'default'), false, 'a relay, a suggestion or a fallback never picks it');
  assert.equal(h._usableTarget('X2', 'default'), true, 'moving from a subscription to an API key is allowed');
  // One that isn't signed in isn't a second subscription yet.
  second.status = { loggedIn: false };
  assert.equal(h._extraSubscription(second), null);
});

test('a Claude account signs in only in Claude Code\'s own flow, in a terminal on the host', () => {
  const claude = buildAccount({ id: 'C', type: 'claude', name: 'Claude' }, { bins: { claude: '/bin/claude' }, agentEnv: {}, dataDir: '/tmp/x' });
  assert.equal(claude.loginInTerminal, true);
  assert.deepEqual(claude.loginArgs, ['auth', 'login']);
  // The apps get the command to run on the host, not a place to paste a code.
  const sent = [];
  const peer = { send: (m) => sent.push(m), once() {} };
  const h = { config: {}, accounts: [claude], accountsById: new Map([['C', claude]]), logins: new Map(), _refreshAccount() {}, _terminalLogin: P._terminalLogin, _startLogin: P._startLogin };
  h._startLogin(peer, 'R1', claude);
  assert.equal(sent[0].loginOutput.terminal, 'relevo-host login claude');
  assert.equal(typeof h.logins.get('R1').input, 'undefined', 'nothing typed in a client reaches the CLI');
  h.logins.get('R1').cancel();
  assert.equal(sent.at(-1).loginOutput.done, true);
  // The sign-in that runs on the host for device-code CLIs takes no input either.
  assert.equal(typeof LoginSession.prototype.input, 'undefined');
});
