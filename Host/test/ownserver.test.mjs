// Claude Code on a server that isn't Anthropic's (a local llama.cpp, DeepSeek): nothing it can't take, and a session
// that got something it can't take starts over instead of failing every request after it.

import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { buildAccount } from '../lib/accounts.mjs';
import { ClaudeSession, classify } from '../lib/claude.mjs';
import { Host } from '../lib/host.mjs';

const ctx = { bins: { claude: '/bin/claude' }, agentEnv: { PATH: '/bin' }, dataDir: '/tmp/relevo-ownserver' };

test('no tool search on another provider\'s server, and no pre-release fields on a server of your own', () => {
  const own = buildAccount({ id: 'L', type: 'api', preset: 'custom', name: 'Local', baseURL: 'http://127.0.0.1:8080', apiKey: 'x', models: [{ id: 'qwen4-local', name: 'qwen4-local' }] }, ctx);
  assert.equal(own.env.ENABLE_TOOL_SEARCH, 'false', 'its tool_reference blocks fail a llama.cpp server with a 500');
  assert.equal(own.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS, '1');
  const ds = buildAccount({ id: 'D', type: 'api', preset: 'deepseek', name: 'DeepSeek', apiKey: 'sk-x' }, ctx);
  assert.equal(ds.env.ENABLE_TOOL_SEARCH, 'false');
  assert.equal(ds.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS, undefined);
  const anthropic = buildAccount({ id: 'A', type: 'api', preset: 'anthropic', name: 'Anthropic API', apiKey: 'sk-ant-x' }, ctx);
  assert.equal(anthropic.env.ENABLE_TOOL_SEARCH, undefined, "Anthropic's own API keeps it");
  assert.equal(anthropic.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS, undefined);
  // What the host's environment sets still wins.
  const chosen = buildAccount({ id: 'L2', type: 'api', preset: 'custom', name: 'Local', baseURL: 'http://127.0.0.1:8080' }, { ...ctx, agentEnv: { PATH: '/bin', ENABLE_TOOL_SEARCH: 'true' } });
  assert.equal(chosen.env.ENABLE_TOOL_SEARCH, 'true');
});

const LLAMA_500 = "API Error: 500 ------------ While executing CallExpression at line 31, column 36 in source: ... {{- raise_exception('Unexpected content part type ' ~ item.... ^ Error: Jinja Exception: Unexpected content part type tool_reference. Supported types are text, image, image_url, video, video_url, audio and audio_url. This is a server-side issue, usually temporary — try again in a moment. If it persists, check your inference gateway (127.0.0.1:8080).";

test('a server that refuses something already in the session: a new session with the thread\'s context, not the same error again', async () => {
  assert.equal(classify(LLAMA_500), 'badHistory');
  assert.equal(classify('API Error: 500 Internal Server Error'), 'other', 'a plain server error is not one');

  class Agent extends EventEmitter { get alive() { return true; } send() {} interrupt() {} close() { this.closed = true; } }
  const account = { id: 'L', name: 'Local', agentName: 'Claude Code', Session: Agent, models: [] };
  const h = Object.create(Host.prototype);
  const notices = [];
  Object.assign(h, {
    config: {}, state: { settings: {} }, agents: new Map(), runtime: new Map(), threads: new Map(),
    accounts: [account], accountsById: new Map([['L', account]]), log() {},
    _changed() {}, _saveThread() {}, _guarded: () => false, _cyber: () => false,
  });
  const t = { id: 'E', title: 'Ejecutor 4', projectPath: '/tmp/p', accountId: 'L', model: 'default', sessionId: 's-old', queued: [],
    items: [{ id: 'U', kind: 'user', text: 'Mide el disco' }] };
  const append = h._append.bind(h);
  h._append = (th, it) => { if (it.kind === 'notice') notices.push(it.text); return append(th, it); };
  const s = h._agent(t);
  s.emit('failure', { kind: classify(LLAMA_500), message: LLAMA_500 });
  assert.equal(t.sessionId, null, 'the session that carries it is left');
  assert.equal(t.handoffPending, true, 'the next message brings the thread\'s context');
  assert.equal(h.agents.has('E'), false);
  assert.match(notices.at(-1), /El servidor no acepta algo que ya está en esta sesión: el siguiente mensaje empieza una nueva/);
  assert.equal(s.closed, undefined, 'its process goes once the turn has ended');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s.closed, true);
});

test('a turn Relevo cut is not an error: Claude Code ends it as one during execution', () => {
  const s = new ClaudeSession({ bin: 'claude', cwd: '/', env: {}, model: '', mode: 'full' });
  s._control = () => {};
  Object.defineProperty(s, 'alive', { get: () => true });
  const failures = [], finished = [];
  s.on('failure', (f) => failures.push(f));
  s.on('turnFinished', () => finished.push(1));
  s.refreshUsage = () => {};
  // As Claude Code 2.1.319 prints it after an interrupt in the middle of a command.
  const cut = JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use'] });
  s.turnActive = true;
  s.interrupt();
  s._line(cut);
  assert.deepEqual(failures, [], 'what was asked, not a failure');
  assert.equal(finished.length, 1);
  // The same ending without an interrupt is still an error.
  s.turnActive = true;
  s._line(cut);
  assert.equal(failures.length, 1);
  assert.match(failures[0].message, /ede_diagnostic/);
});
