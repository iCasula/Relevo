// Grok Build, the coding agent CLI from SpaceXSI (`grok`), driven over the Agent Client Protocol it documents
// for tools that own the conversation: `grok agent stdio`. Sessions run through ACPSession (acp.mjs); this file
// only knows how Grok Build signs in.
//
// Each subscription has its own GROK_HOME (config, sessions and the `auth.json` that `grok login` writes), like
// Claude's CLAUDE_CONFIG_DIR. Relevo never sees the sign-in: `grok login --device-auth` runs in a terminal on the
// host. An account added with an API key instead passes it to Grok as XAI_API_KEY and pays per use.

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { spawnCLI, killTree } from './platform.mjs';
import { t } from './i18n.mjs';

/** `--no-auto-update`: the docs ask scripts and ACP clients to skip Grok's background update checks. */
export const GROK_ARGS = ['--no-auto-update', 'agent', 'stdio'];
export const GROK_LOGIN = ['login', '--device-auth'];

export const authFile = (home) => path.join(home, 'auth.json');

/**
 * Which of the methods Grok offers in `initialize` to authenticate with: the API key for an account added with
 * one, else the sign-in cached by `grok login`. null when the one it needs isn't offered (not signed in).
 */
export function grokAuthMethod(init, { apiKey = false } = {}) {
  const offered = new Set((init?.authMethods ?? []).map((m) => m?.id).filter(Boolean));
  const want = apiKey ? 'xai.api_key' : 'cached_token';
  return offered.has(want) ? want : null;
}

/**
 * Signed in or not. Grok Build reports no quota to other programs (`/usage` is only inside its own terminal UI),
 * so that's all a check can tell. The sign-in file answers at once; without it, Grok itself is asked (the
 * `initialize` handshake lists the cached sign-in when there is one).
 */
export async function grokProbe({ bin, env, cwd, home, keyLogin = false, apiKey = null }) {
  if (keyLogin) {
    return apiKey
      ? { loggedIn: true, windows: [], note: t('Pay-per-use'), payPerUse: true, error: null }
      : { loggedIn: false, windows: [], payPerUse: true, error: t('The API key is missing: Settings › Subscriptions') };
  }
  const note = t("Grok Build doesn't report its quota to other programs");
  try { if (fs.statSync(authFile(home)).size > 0) return { loggedIn: true, windows: [], note, error: null }; } catch {}
  const signedIn = await handshake(bin, env, cwd ?? home);
  if (signedIn === null) return { loggedIn: null, windows: [], note, error: t("Couldn't ask Grok Build whether it is signed in") };
  return signedIn
    ? { loggedIn: true, windows: [], note, error: null }
    : { loggedIn: false, windows: [], error: t('Grok Build needs to sign in: run {command} in a terminal on the host.', { command: 'relevo-host login grok' }) };
}

/** true / false from Grok's own `initialize` answer, null if it didn't give one in time. */
function handshake(bin, env, cwd) {
  return new Promise((resolve) => {
    let proc;
    try { proc = spawnCLI(bin, GROK_ARGS, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] }); } catch { resolve(null); return; }
    let settled = false;
    const done = (v) => { if (settled) return; settled = true; clearTimeout(timer); try { proc.stdin.end(); } catch {} killTree(proc); resolve(v); };
    const timer = setTimeout(() => done(null), 20_000);
    proc.on('error', () => done(null));
    proc.on('exit', () => done(null));
    proc.stdin.on('error', () => {});
    readline.createInterface({ input: proc.stdout }).on('line', (line) => {
      let o; try { o = JSON.parse(line); } catch { return; }
      if (o.id === 1) done(o.result ? !!grokAuthMethod(o.result) : null);
    });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'relevo', title: 'Relevo', version: '1.0' } } })}\n`);
  });
}
