// The context a server of your own gives a request.
//
// Claude Code reports a 1M window for a model it doesn't know, such as one served by a local llama.cpp started
// with -c 131072. The host asks the server (llama.cpp's /props, vLLM's /v1/models) and never counts a session's
// window past what it says, so the session is renewed at 75 % of it instead of failing once it's past the end.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Host } from '../lib/host.mjs';
import { buildAccount, serverContextWindow } from '../lib/accounts.mjs';

const P = Host.prototype;

/** A server on a free port answering GET routes with JSON (or 404), and the requests it got. */
async function serve(routes) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization });
    const body = routes[req.url];
    if (body === undefined) { res.writeHead(404).end('not found'); return; }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((resolve) => server.close(resolve)) };
}

test('a llama.cpp server tells the context of a slot in /props, asked with the account key', async () => {
  const s = await serve({ '/props': { default_generation_settings: { id: 0, n_ctx: 131072 }, total_slots: 1 } });
  try {
    assert.equal(await serverContextWindow(s.url, 'local-key', 'local-model'), 131072);
    assert.deepEqual(s.seen, [{ url: '/props', auth: 'Bearer local-key' }], 'one request, with the key the server asks for');
  } finally { await s.close(); }
});

test('a vLLM server tells it in /v1/models: the model the account uses, else the first one', async () => {
  const s = await serve({ '/v1/models': { data: [{ id: 'other-model', max_model_len: 8192 }, { id: 'local-model', max_model_len: 32768 }] } });
  try {
    assert.equal(await serverContextWindow(s.url, 'k', 'local-model'), 32768);
    assert.equal(await serverContextWindow(s.url, 'k', 'unknown-model'), 8192);
  } finally { await s.close(); }
});

test('a server that answers without telling is null; one that is not there is undefined', async () => {
  const s = await serve({ '/v1/models': { data: [{ id: 'local-model' }] } });
  const url = s.url;
  try {
    assert.equal(await serverContextWindow(url, 'k', 'local-model'), null);
  } finally { await s.close(); }
  assert.equal(await serverContextWindow(url, 'k', 'local-model', 1_000), undefined, 'nothing listens there any more');
});

test('only an Anthropic-compatible API with an address of your own reads it, and its probe says it', async () => {
  const s = await serve({ '/props': { default_generation_settings: { n_ctx: 65536 } } });
  const ctx = { bins: { claude: 'claude' }, agentEnv: {}, dataDir: '/tmp/relevo-test' };
  try {
    const local = buildAccount({ id: 'L', type: 'api', name: 'Local', preset: 'custom', baseURL: s.url, apiKey: 'k', models: [{ id: 'local-model', name: 'local-model' }] }, ctx);
    assert.equal(local.readsServerWindow, true);
    const status = await local.probe();
    assert.equal(status.loggedIn, true);
    assert.equal(status.contextWindow, 65536);
    assert.equal(buildAccount({ id: 'D', type: 'api', name: 'DeepSeek', preset: 'deepseek', apiKey: 'k' }, ctx).readsServerWindow, false, 'a provider of its own is not asked');
    assert.equal(buildAccount({ id: 'N', type: 'api', name: 'No address', apiKey: 'k' }, ctx).readsServerWindow, false, 'no address: nothing to ask');
  } finally { await s.close(); }
});

/** A host with only what the window and the renewal read. */
const hostWith = (accounts, settings = {}) => {
  const h = { accountsById: new Map(accounts.map((a) => [a.id, a])), settings, refreshed: [], _refreshAccount(a) { this.refreshed.push(a.id); } };
  for (const k of ['_contextWindow', '_renewAt', '_renewLimit']) h[k] = P[k];
  return h;
};
const nowSec = () => Date.now() / 1000;

test('a session never counts more window than its server gives, and is renewed at 75 % of it', () => {
  const local = { id: 'L', readsServerWindow: true, status: { loggedIn: true, contextWindow: 131072, updatedAt: nowSec() } };
  const h = hostWith([local], { renewAt: 400_000 });
  assert.equal(h._contextWindow(local, 1_000_000), 131072, 'Claude Code says 1M; the server takes 131 k');
  assert.equal(h._contextWindow(local, 32768), 32768, 'a smaller window reported is kept');
  assert.equal(h._contextWindow(local, null), 131072);
  const r = { context: { used: 90_000, window: h._contextWindow(local, 1_000_000) } };
  assert.equal(h._renewLimit(r, {}), 131072 * 0.75, 'the host renews at 400 k, past the end of this server');
  assert.equal(h._renewLimit(r, { renewAt: 100_000 }), 131072 * 0.75, 'and so does a thread set to 100 k');
  assert.equal(h._renewLimit(r, { renewAt: 0 }), 131072 * 0.75, '«only when nearly full» is 75 % of it too');
  assert.deepEqual(h.refreshed, [], 'its window is known: nothing to ask');
});

test('a server not reached is asked again, at most once a minute; other accounts never are', () => {
  const missing = { id: 'L', readsServerWindow: true, status: { loggedIn: true, updatedAt: nowSec() - 120 } };
  const silent = { id: 'S', readsServerWindow: true, status: { loggedIn: true, contextWindow: null, updatedAt: nowSec() - 120 } };
  const claude = { id: 'C', status: { loggedIn: true, updatedAt: nowSec() - 120 } };
  const h = hostWith([missing, silent, claude]);
  assert.equal(h._contextWindow(missing, 1_000_000), 1_000_000, 'until it answers, the window reported counts');
  assert.deepEqual(h.refreshed, ['L']);
  missing.status.updatedAt = nowSec();
  h._contextWindow(missing, 1_000_000);
  missing.refreshing = true; missing.status.updatedAt = nowSec() - 120;
  h._contextWindow(missing, 1_000_000);
  assert.deepEqual(h.refreshed, ['L'], 'asked a moment ago, or being asked now');
  assert.equal(h._contextWindow(silent, 200_000), 200_000, 'a server that answered without telling is not asked again');
  assert.equal(h._contextWindow(claude, 200_000), 200_000);
  assert.deepEqual(h.refreshed, ['L']);
});
