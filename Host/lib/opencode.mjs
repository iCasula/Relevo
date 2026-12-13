// OpenCode (`opencode`), the open-source coding agent CLI, driven only over the Agent Client Protocol it serves with
// `opencode acp`: the sessions (through ACPSession, acp.mjs), the check of the account and its sign-in all go through
// it. No other OpenCode command, and no other provider's CLI, is ever run for an OpenCode account.
//
// Each subscription has its own data and state folders: OpenCode keeps its sign-in and sessions under the XDG data
// root and its locks under the state root, also on Windows, so each account's live under its own folder, like
// Claude's CLAUDE_CONFIG_DIR. Its configuration (OPENCODE_CONFIG_DIR) is in that folder too; XDG_CONFIG_HOME stays
// the user's, so the commands the agent runs (gh, git) keep finding their own settings.
//
// Relevo never sees the sign-in: `opencode acp --login`, as OpenCode's ACP documentation tells clients to do, runs
// OpenCode's own `auth login` in a terminal on the host, where you pick the plan (OpenCode Go, say) and sign in on
// its page.

import fs from 'node:fs';
import path from 'node:path';
import { RPC, choices } from './acp.mjs';
import { t } from './i18n.mjs';

export const OPENCODE_ARGS = ['acp'];
export const OPENCODE_LOGIN = ['acp', '--login'];

/** Effort levels Relevo knows, low to high: an OpenCode variant with one of these names is that effort. */
const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
/** OpenCode Zen's provider: signed out, OpenCode offers only its free models, all of them from it. */
const FREE_PROVIDER = 'opencode';
/** How long the efforts read for a list of models stay good before the check reads them again. */
const EFFORTS_FRESH_MS = 12 * 3600_000;
const CHECK_TIMEOUT_MS = 90_000;

/**
 * The account's environment: its own data, state and config folders, and no OpenCode API key or database from
 * the host's environment (a key would bill the account's use per token instead of its plan).
 */
export function opencodeEnv(agentEnv, home) {
  const env = { ...agentEnv, XDG_DATA_HOME: path.join(home, 'data'), XDG_STATE_HOME: path.join(home, 'state'), OPENCODE_CONFIG_DIR: path.join(home, 'config') };
  delete env.OPENCODE_API_KEY;
  delete env.OPENCODE_DB;
  return env;
}

/**
 * The sign-in runs on a private server, like `opencode acp` itself, not on OpenCode's shared background service,
 * which would stay running for the account after it: the account's service setting says so (what `opencode service
 * set disabled true` writes), unless it already says something.
 */
export function usePrivateServer(home) {
  const file = path.join(home, 'config', 'service.json');
  if (fs.existsSync(file)) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ disabled: true }, null, 2)}\n`);
}

/** The efforts Relevo knows among a session's effort option (`thought_level`): its model's variants. */
export function effortsOf(configOptions) {
  const values = new Set(choices((configOptions ?? []).find((o) => o?.category === 'thought_level')).map((c) => c.id));
  return EFFORTS.filter((e) => values.has(e));
}

/**
 * What a session's model option says of the account: its models (`provider/model`, named as OpenCode names them,
 * «OpenCode Go / GPT-6 Luna») and the plans it is signed in to. Signed out, OpenCode offers only its free models,
 * all from OpenCode Zen; a model from another provider means a sign-in. A plan's name is its provider's, before
 * « / » in its models' names.
 */
export function readCatalog(configOptions) {
  const option = (configOptions ?? []).find((o) => o?.category === 'model') ?? (configOptions ?? []).find((o) => /model/i.test(o?.id ?? ''));
  const models = choices(option).filter((m) => String(m.id).includes('/'));
  const plans = [];
  for (const m of models) {
    if (m.id.slice(0, m.id.indexOf('/')) === FREE_PROVIDER) continue;
    const plan = String(m.name).includes(' / ') ? String(m.name).split(' / ')[0] : m.id.slice(0, m.id.indexOf('/'));
    if (!plans.includes(plan)) plans.push(plan);
  }
  return { models: models.map((m) => ({ id: m.id, name: m.name })), current: option?.currentValue ?? null, plans };
}

const known = new Map(); // home → { ids, efforts, at }: the efforts last read for a list of models

/**
 * Asks `opencode acp` itself: a session with no prompt (no model call, nothing spent), its model list, and each
 * model's efforts, read by choosing it in that session (only when the list changed or a while has passed); then the
 * session is deleted. null if OpenCode doesn't answer.
 */
export async function acpCatalog(bin, env, dir, { timeout = CHECK_TIMEOUT_MS } = {}) {
  let rpc;
  try { rpc = new RPC(bin, OPENCODE_ARGS, { cwd: dir, env }); } catch { return null; }
  let stop;
  const stopped = new Promise((resolve) => { stop = resolve; });
  rpc.proc.on('error', () => stop(null));
  const timer = setTimeout(() => stop(null), timeout);
  const work = (async () => {
    const init = await rpc.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'relevo', title: 'Relevo', version: '1.0' },
    });
    if (init.error) return null;
    const opened = await rpc.request('session/new', { cwd: dir, mcpServers: [] });
    const sessionId = opened.result?.sessionId;
    if (!sessionId) return null;
    const catalog = readCatalog(opened.result.configOptions);
    const ids = catalog.models.map((m) => m.id).join('\n');
    const before = known.get(dir);
    let efforts = before && before.ids === ids && Date.now() - before.at < EFFORTS_FRESH_MS ? before.efforts : null;
    if (!efforts) {
      efforts = {};
      if (catalog.current) efforts[catalog.current] = effortsOf(opened.result.configOptions);
      for (const m of catalog.models) {
        if (m.id === catalog.current) continue;
        const r = await rpc.request('session/set_config_option', { sessionId, configId: 'model', value: m.id });
        if (r.result?.configOptions) efforts[m.id] = effortsOf(r.result.configOptions);
      }
      // The session goes back to the model it opened with before it is deleted.
      if (catalog.current) await rpc.request('session/set_config_option', { sessionId, configId: 'model', value: catalog.current });
      known.set(dir, { ids, efforts, at: Date.now() });
    }
    await rpc.request('session/delete', { sessionId });
    return {
      plans: catalog.plans,
      models: catalog.models.map((m) => (efforts[m.id]?.length ? { ...m, efforts: efforts[m.id] } : m)),
    };
  })();
  const out = await Promise.race([work, stopped]);
  clearTimeout(timer);
  rpc.kill();
  return out ?? null;
}

/**
 * Signed in or not, and the models OpenCode offers this account, all from `opencode acp`. OpenCode doesn't report
 * its quota to other programs (OpenCode Go has a usage endpoint, but it takes the account's API key, which Relevo
 * never has).
 */
export async function opencodeProbe({ bin, env, home, timeout }) {
  const note = t("OpenCode doesn't report its quota to other programs");
  try { fs.mkdirSync(home, { recursive: true }); usePrivateServer(home); } catch {}
  const catalog = await acpCatalog(bin, env, home, { timeout });
  if (!catalog) return { loggedIn: null, windows: [], note, error: t("Couldn't ask OpenCode whether it is signed in") };
  const models = catalog.models.length ? { models: [{ id: 'default', name: t('Default') }, ...catalog.models] } : {};
  if (!catalog.plans.length) {
    return { loggedIn: false, windows: [], ...models, error: t('OpenCode offers only its free models: to use your plan, run {command} in a terminal on the host.', { command: 'relevo-host login opencode' }) };
  }
  return { loggedIn: true, windows: [], plan: catalog.plans.join(', '), note, error: null, ...models };
}
