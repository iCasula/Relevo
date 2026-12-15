// Accounts this host can run: one subscription per provider (Claude, Codex, Antigravity, Grok Build and OpenCode
// with their CLI logins, each in its own sign-in folder); pay-per-use APIs compatible with Anthropic driven through
// Claude Code (DeepSeek, Anthropic, or any other); and ACP agents (Gemini CLI, or any other).

import path from 'node:path';
import { ClaudeSession, probe as claudeProbe } from './claude.mjs';
import { CodexSession, codexProbe } from './codex.mjs';
import { ACPSession, acpProbe } from './acp.mjs';
import { AntigravitySession, antigravityProbe, antigravityEnv, tokenFile, ensureLeanAgent, ensureFullAccessSettings } from './antigravity.mjs';
import { GROK_ARGS, GROK_LOGIN, authFile as grokAuthFile, grokAuthMethod, grokProbe } from './grok.mjs';
import { OPENCODE_ARGS, OPENCODE_LOGIN, opencodeEnv, opencodeProbe, usePrivateServer } from './opencode.mjs';
import { geminiAuthMethod, geminiKeyEnv, geminiKeyProbe } from './gemini.mjs';
import fs from 'node:fs';
import os from 'node:os';
import { findCLI } from './platform.mjs';
import { t } from './i18n.mjs';

/** ACP agents' programs by name, looked up once (on Windows a bare name doesn't run without its extension). */
const found = new Map();
function acpBin(name) {
  if (!name) return null;
  if (!found.get(name)) found.set(name, findCLI(name) ?? null);
  return found.get(name) ?? name;
}

// The names here and in the presets are English: they are translated where an account is built or shown.
const CLAUDE_MODELS = [{ id: 'default', name: 'Default' }, { id: 'opus', name: 'Opus' }, { id: 'sonnet', name: 'Sonnet' }, { id: 'haiku', name: 'Haiku' }];

/** Anthropic-compatible APIs (Claude Code with ANTHROPIC_BASE_URL and a key), like AnthropicAPIProvider.swift. */
export const API_PRESETS = {
  deepseek: {
    name: 'DeepSeek', symbol: 'fish', tint: '#4D6BFE', baseURL: 'https://api.deepseek.com/anthropic', apiRoot: 'https://api.deepseek.com',
    keyURL: 'https://platform.deepseek.com/api_keys', balance: 'deepseek',
    models: [{ id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro' }, { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }], main: 'deepseek-v4-pro', fast: 'deepseek-v4-flash',
  },
  anthropic: {
    name: 'Anthropic API', symbol: 'key', tint: '#C96442', baseURL: null, keyURL: 'https://console.anthropic.com/settings/keys',
    models: [{ id: 'opus', name: 'Opus' }, { id: 'sonnet', name: 'Sonnet' }, { id: 'haiku', name: 'Haiku' }], main: 'sonnet', fast: 'haiku',
  },
  custom: { name: 'Anthropic-compatible API', symbol: 'cpu', tint: '#5B6CFF', models: [], main: null, fast: null },
};

/**
 * ACP agents (ACPAgent.swift on the Mac). `key`: the agent can also run on an API key, paid per use, instead of
 * the sign-in it keeps (an account added with `keyLogin`): its name, where to create one, what one looks like, and
 * how the account runs and is checked with it.
 */
export const ACP_PRESETS = {
  // Your own Google sign-in in ~/.gemini, or a Gemini API key from Google AI Studio in a folder of its own (gemini.mjs).
  gemini: { name: 'Gemini CLI', symbol: 'sparkles', tint: '#4285F4', bin: 'gemini', args: ['--experimental-acp'], homeVar: null, login: null,
    key: { name: 'Gemini API', keyURL: 'https://aistudio.google.com/apikey', placeholder: 'AQ.… / AIza…', env: geminiKeyEnv, authenticate: geminiAuthMethod, probe: geminiKeyProbe } },
  // DeepSeek Harness speaks ACP with `--profile acp` and keeps whatever sign-in it was set up with (an API key,
  // or OAuth through OpenRouter/ZenMux plugins): Relevo just drives it.
  dsh: { name: 'DeepSeek Harness', symbol: 'water.waves', tint: '#4D6BFE', bin: 'dsh', args: ['--profile', 'acp'], homeVar: null, login: null },
  custom: { name: 'ACP agent', symbol: 'cpu', tint: '#6B7280', bin: null, args: [], homeVar: null, login: null },
};

export const TYPES = ['claude', 'codex', 'antigravity', 'grok', 'opencode', 'api', 'acp'];

/** Providers whose accounts sign in with a subscription plan. The rest pay per use or keep their own login. */
export const SUBSCRIPTION_TYPES = new Set(['claude', 'codex', 'antigravity', 'grok', 'opencode']);

/**
 * Whether an account signs in with a provider's subscription plan. A Codex account signed in with an OpenAI API
 * key, or a Grok Build account added with an API key, pays per use, so it isn't one. Takes a stored definition or a runtime account.
 *
 * Relevo runs one subscription per provider: a plan's limits are meant for one person's ordinary use, and work
 * is never spread over two subscriptions of the same provider to add them up.
 */
export function isSubscription(account) {
  const def = account?.def ?? account;
  if (!def || !SUBSCRIPTION_TYPES.has(def.type)) return false;
  return !(def.keyLogin || account?.status?.payPerUse);
}
const GEMINI_MODELS = ['high', 'medium', 'low'].map((e) => ({ id: `gemini-3.8-flash-${e}`, name: `Gemini 3.8 Flash (${e[0].toUpperCase()}${e.slice(1)})`, efforts: ['low', 'medium', 'high'] }));

/**
 * A runtime account from its stored definition: identity, how to launch it (binary, arguments,
 * environment with its own sign-in folder) and how to probe it.
 * def: { id, type, name, preset?, home?, apiKey?, baseURL?, models?, main?, fast?, command?, args? }
 */
export function buildAccount(def, { bins, agentEnv, dataDir }) {
  const home = def.home ?? path.join(dataDir, 'accounts', def.id);
  const base = { id: def.id, def, name: def.name, provider: def.type, status: null, refreshing: false, defaultModel: 'default', loginArgs: null };
  switch (def.type) {
    case 'claude':
      return { ...base, kind: 'claude', agentName: 'Claude Code', symbol: 'asterisk', tint: '#D97857', Session: ClaudeSession, probe: claudeProbe,
        bin: bins.claude, env: { ...agentEnv, CLAUDE_CONFIG_DIR: home }, home, models: CLAUDE_MODELS.map((m) => ({ ...m, name: t(m.name) })), loginArgs: ['auth', 'login'],
        // Signing in to a Claude account happens only in Claude Code's own flow, in a terminal on the host: Relevo
        // never sees, relays or stores the sign-in code or the credentials.
        loginInTerminal: true };
    case 'codex':
      return { ...base, kind: 'codex', agentName: 'Codex', symbol: 'hexagon', tint: '#12A380', Session: CodexSession, probe: codexProbe,
        bin: bins.codex, env: { ...agentEnv, CODEX_HOME: home }, home, models: [{ id: 'default', name: t('Default') }], loginArgs: ['login', '--device-auth'] };
    case 'antigravity': {
      // The Gemini account uses your own agy login. (`isolated`: a second Google login from before Relevo allowed
      // one subscription per provider; it keeps its own HOME.)
      const agyHome = def.isolated ? home : os.homedir();
      const started = () => { try { return fs.statSync(tokenFile(agyHome)).mtimeMs; } catch { return 0; } };
      return { ...base, kind: 'gemini', agentName: 'Antigravity', symbol: 'sparkle', tint: '#4585F5', Session: AntigravitySession,
        probe: (o) => antigravityProbe({ ...o, home: agyHome }), bin: bins.antigravity, env: antigravityEnv(agentEnv, home, !!def.isolated), home: agyHome,
        // agy runs as Relevo's agent, with fewer tools in every model call: written when a session starts (ensureLeanAgent).
        leanAgent: () => ensureLeanAgent(agyHome, agentEnv),
        // In full access its commands run outside agy's own terminal sandbox (FULL_ACCESS_SETTINGS).
        fullAccessSettings: () => ensureFullAccessSettings(agyHome),
        models: [{ id: 'default', name: t('Default') }, ...GEMINI_MODELS], loginArgs: [],
        // agy's sign-in is interactive and never exits on its own: it's done when the login file is written.
        // It needs a real terminal (with pipes it prints nothing), so the apps show the command to run in one.
        loginDone: (since) => started() > since, loginInTerminal: true };
    }
    case 'grok': {
      // Its own GROK_HOME, so its sign-in and sessions are Relevo's alone. With an API key (`keyLogin`) Grok gets
      // it as XAI_API_KEY; a subscription never inherits one from the host's environment, which would otherwise be
      // billed in its place.
      const env = { ...agentEnv, GROK_HOME: home };
      delete env.XAI_API_KEY;
      if (def.keyLogin) env.XAI_API_KEY = def.apiKey ?? '';
      const since = () => { try { return fs.statSync(grokAuthFile(home)).mtimeMs; } catch { return 0; } };
      return { ...base, kind: 'grok', agentName: 'Grok Build', symbol: 'slash.circle', tint: '#1F1F1F', Session: ACPSession,
        probe: (o) => grokProbe({ ...o, home, keyLogin: !!def.keyLogin, apiKey: def.apiKey }), bin: bins.grok, args: GROK_ARGS, env, home,
        models: [{ id: 'default', name: t('Default') }],
        authenticate: (init) => grokAuthMethod(init, { apiKey: !!def.keyLogin }),
        ...(def.keyLogin
          ? { usesAPIKey: true, loginHint: t('The API key is missing or not valid: Settings › Subscriptions') }
          // Signing in happens only in Grok Build's own flow, in a terminal on the host: done when it writes its
          // sign-in file.
          : { loginArgs: GROK_LOGIN, loginInTerminal: true, loginDone: (start) => since() > start,
            loginHint: t('{name} needs to sign in: run {command} in a terminal on the host.', { name: def.name, command: 'relevo-host login grok' }) }) };
    }
    case 'opencode':
      // Only `opencode acp`, for its sessions, its check and its sign-in. Its own data, state and config folders
      // (opencodeEnv), so its sign-in and sessions are Relevo's alone. Its models, with the efforts each one has,
      // come from the check (`listsModels`): a session's list knows the efforts of its current model only.
      return { ...base, kind: 'opencode', agentName: 'OpenCode', symbol: 'chevron.left.forwardslash.chevron.right', tint: '#3A3634', Session: ACPSession,
        probe: (o) => opencodeProbe({ ...o, home }), bin: bins.opencode, args: OPENCODE_ARGS, env: opencodeEnv(agentEnv, home), home,
        models: [{ id: 'default', name: t('Default') }], listsModels: true,
        // Signing in happens only in OpenCode's own flow, in a terminal on the host (you choose the plan there):
        // done when `opencode acp --login` ends and the next check finds the plan's models. `prepare`: before it,
        // the account's setting that keeps the sign-in on a private server.
        loginArgs: OPENCODE_LOGIN, loginInTerminal: true, prepare: () => usePrivateServer(home),
        loginHint: t('{name} needs to sign in: run {command} in a terminal on the host.', { name: def.name, command: 'relevo-host login opencode' }) };
    case 'api': {
      if (def.preset && !API_PRESETS[def.preset]) return null; // a provider Relevo no longer offers
      const p = API_PRESETS[def.preset] ?? API_PRESETS.custom;
      const models = def.models?.length ? def.models : p.models;
      const main = def.main ?? p.main ?? models[0]?.id;
      const fast = def.fast ?? p.fast ?? main;
      const env = { ...agentEnv, CLAUDE_CONFIG_DIR: home };
      delete env.ANTHROPIC_API_KEY;
      delete env.ANTHROPIC_AUTH_TOKEN;
      const baseURL = def.baseURL ?? p.baseURL;
      if (baseURL) {
        Object.assign(env, { ANTHROPIC_BASE_URL: baseURL, ANTHROPIC_AUTH_TOKEN: def.apiKey ?? '' });
        if (main) Object.assign(env, { ANTHROPIC_MODEL: main, ANTHROPIC_DEFAULT_OPUS_MODEL: main, ANTHROPIC_DEFAULT_SONNET_MODEL: main });
        if (fast) Object.assign(env, { ANTHROPIC_DEFAULT_HAIKU_MODEL: fast, ANTHROPIC_SMALL_FAST_MODEL: fast });
        // No tool search on another provider's server: its tool_reference blocks are Anthropic's own, and Claude Code
        // drops them only after a 400 or 422, while a llama.cpp server answers 500 and fails every later request of
        // the session. A server of your own gets no pre-release fields either (they also keep tool search off). The
        // host's environment can still set both.
        env.ENABLE_TOOL_SEARCH ??= 'false';
        if (p === API_PRESETS.custom) env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS ??= '1';
      } else env.ANTHROPIC_API_KEY = def.apiKey ?? '';
      return { ...base, kind: `api:${def.preset ?? 'custom'}`, agentName: `Claude Code + ${def.name}`, symbol: p.symbol, tint: p.tint, Session: ClaudeSession,
        probe: () => apiProbe(def, p), bin: bins.claude, env, home, usesAPIKey: true, models: [{ id: 'default', name: t('Default ({model})', { model: models.find((m) => m.id === main)?.name ?? main }) }, ...models],
        // A server of your own (llama.cpp, vLLM) tells how much context it gives a request: the probe reads it.
        readsServerWindow: p === API_PRESETS.custom && !!baseURL };
    }
    case 'acp': {
      if (def.preset && !ACP_PRESETS[def.preset]) return null;
      const p = ACP_PRESETS[def.preset] ?? ACP_PRESETS.custom;
      // With an API key (`keyLogin`, for an agent that takes one): pay per use, in the account's own folder.
      const key = def.keyLogin ? p.key : null;
      const env = key ? key.env(agentEnv, home, def.apiKey) : { ...agentEnv };
      if (p.homeVar) env[p.homeVar] = home;
      const acp = { ...base, kind: `acp:${def.preset ?? 'custom'}`, agentName: def.name, symbol: p.symbol, tint: p.tint, Session: ACPSession, probe: acpProbe,
        bin: def.command || bins[p.bin] || acpBin(p.bin), args: def.args?.length ? def.args : p.args, env, home,
        models: [{ id: 'default', name: t('Default') }], loginArgs: p.login,
        loginHint: p.login ? t('{name} needs to sign in: Settings › Subscriptions › Sign in.', { name: def.name }) : t('{name} needs to sign in: open it once in a terminal on the host.', { name: def.name }) };
      return key
        ? { ...acp, probe: (o) => key.probe({ ...o, args: acp.args, home, apiKey: def.apiKey }), authenticate: key.authenticate, usesAPIKey: true, loginArgs: null,
          loginHint: t('The API key is missing or not valid: Settings › Subscriptions') }
        : acp;
    }
    default: return null;
  }
}

/**
 * The context a server of your own gives each request, for an Anthropic-compatible API such as a local llama.cpp
 * server: llama.cpp tells it in /props (the size of a slot, from -c and -np), vLLM in /v1/models (max_model_len).
 * Claude Code doesn't know it for a model it doesn't know and reports a 1M window, so a session would only be
 * renewed past what the server takes, and from then on every request fails.
 * The tokens; null when the server answered without telling; undefined when it couldn't be reached.
 */
export async function serverContextWindow(baseURL, apiKey, model, timeout = 5_000) {
  const headers = apiKey ? { Authorization: `Bearer ${apiKey}`, 'x-api-key': apiKey } : {};
  const get = async (route) => {
    const r = await fetch(new URL(route, baseURL), { headers, signal: AbortSignal.timeout(timeout) });
    return r.ok ? r.json().catch(() => null) : null;
  };
  let reached = false;
  try {
    const props = await get('/props');
    reached = true;
    const n = Number(props?.default_generation_settings?.n_ctx);
    if (n > 0) return n;
  } catch {}
  try {
    const list = await get('/v1/models');
    reached = true;
    const data = Array.isArray(list?.data) ? list.data : [];
    const n = Number((data.find((m) => m?.id === model) ?? data[0])?.max_model_len);
    if (n > 0) return n;
  } catch {}
  return reached ? null : undefined;
}

/** A pay-per-use API: signed in when it has a key; its balance when the provider tells (DeepSeek). */
async function apiProbe(def, preset) {
  if (!def.apiKey) return { loggedIn: false, windows: [], error: t('The API key is missing: Settings › Subscriptions') };
  const status = { loggedIn: true, windows: [], note: t('Pay-per-use'), error: null };
  if (preset === API_PRESETS.custom && def.baseURL) status.contextWindow = await serverContextWindow(def.baseURL, def.apiKey, def.main);
  try {
    if (preset.balance === 'deepseek') {
      const r = await fetch(`${preset.apiRoot}/user/balance`, { headers: { Authorization: `Bearer ${def.apiKey}` }, signal: AbortSignal.timeout(15_000) });
      if (r.status === 401) return { loggedIn: false, windows: [], error: t('The API key is not valid') };
      const b = (await r.json()).balance_infos?.[0];
      if (b) { status.note = t('Balance: {amount} {currency}', { amount: Number(b.total_balance).toFixed(2), currency: b.currency }); status.balance = Number(b.total_balance); }
    }
  } catch (e) {
    status.error = t("Couldn't check the balance: {error}", { error: e.message });
  }
  return status;
}
