// Gemini CLI (`gemini --experimental-acp`) on a Gemini API key from Google AI Studio, paid per use by the Cloud
// billing account of the key's project (and its credits), instead of the Google sign-in in your own ~/.gemini.
// Sessions run through ACPSession (acp.mjs); this file only knows how such an account signs in.
//
// A key account keeps Gemini CLI's settings in a folder of its own (GEMINI_CLI_HOME, its `.gemini` inside).
// Gemini CLI's ACP `authenticate` deletes its cached Google sign-in when the method differs from the one saved
// in its user settings, and then saves the new method there: in your own ~/.gemini that would sign you out of
// Gemini CLI. And with no method saved it refuses to open a session, so the account authenticates with the
// key's method every time its agent starts. The Gemini CLI account without a key keeps your ~/.gemini untouched.

import { t } from './i18n.mjs';

/** The id of Gemini CLI's «Gemini API key» method among those `initialize` offers (its AuthType.USE_GEMINI). */
export const GEMINI_KEY_METHOD = 'gemini-api-key';

/**
 * The environment of a key account: its own GEMINI_CLI_HOME and the key as GEMINI_API_KEY. Never a key or a
 * keychain from the host's environment: GOOGLE_API_KEY (Vertex AI's) is dropped, and so is the switch that keeps
 * Gemini CLI's Google sign-in in the system keychain, which a separate folder doesn't separate.
 */
export function geminiKeyEnv(agentEnv, home, apiKey) {
  const env = { ...agentEnv, GEMINI_CLI_HOME: home };
  for (const k of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_FORCE_ENCRYPTED_FILE_STORAGE']) delete env[k];
  env.GEMINI_API_KEY = apiKey ?? '';
  return env;
}

/** The key's method when `initialize` offers it, else null (a Gemini CLI that can't take a key). */
export function geminiAuthMethod(init) {
  return (init?.authMethods ?? []).some((m) => m?.id === GEMINI_KEY_METHOD) ? GEMINI_KEY_METHOD : null;
}

/**
 * Whether the key works: the Gemini API's list of models answers it (free, it spends nothing). The key goes in
 * a header to Google's official API only. Pay-per-use: the balance and the credits are shown only on Google's
 * own pages.
 */
export async function geminiKeyProbe(apiKey, { fetch: get = fetch, timeout = 15_000 } = {}) {
  if (!apiKey) return { loggedIn: false, windows: [], payPerUse: true, error: t('The API key is missing: Settings › Subscriptions') };
  const status = { loggedIn: true, windows: [], note: t('Pay-per-use'), payPerUse: true, error: null };
  try {
    const r = await get('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', { headers: { 'x-goog-api-key': apiKey }, signal: AbortSignal.timeout(timeout) });
    if ([400, 401, 403].includes(r.status)) {
      const message = (await r.json().catch(() => null))?.error?.message;
      return { loggedIn: false, windows: [], payPerUse: true, error: message ? t("Google didn't accept the API key: {error}", { error: String(message).slice(0, 300) }) : t('The API key is not valid') };
    }
    if (!r.ok) status.error = t("Couldn't check the API key: {error}", { error: `HTTP ${r.status}` });
  } catch (e) {
    status.error = t("Couldn't check the API key: {error}", { error: e.message });
  }
  return status;
}
