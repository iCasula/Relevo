// Text in the reader's language, for the desktop page and for the host (which imports this file too).
//
// The source text is English and is its own key: `t('New thread')`. Other languages are dictionaries keyed by
// the English text (ui/i18n-es.mjs for the page, lib/i18n-es.mjs for what the host writes). A text with no
// entry shows in English. `{name}` placeholders are filled from `vars`:
//
//   t('Signed in to {account}', { account: a.name })
//   tn(n, '{n} thread', '{n} threads')            one or many, by n
//   tc('verb', 'Open')                            the same English with different translations, told apart
//
// Tables of labels built when a module loads hold the English text; translate them where they are shown
// (`t(LABELS[state])`), since the language may be chosen after the module loads.

export const LANGUAGES = { en: 'English', es: 'Español' };

const dictionaries = new Map(Object.keys(LANGUAGES).map((code) => [code, new Map()]));
let current = null;

/** Adds entries to a language's dictionary: { 'English text': 'translation', … }. */
export function addMessages(code, entries) {
  const dict = dictionaries.get(code) ?? dictionaries.set(code, new Map()).get(code);
  for (const [k, v] of Object.entries(entries)) dict.set(k, v);
}

const supported = (code) => {
  const short = String(code ?? '').toLowerCase().slice(0, 2);
  return LANGUAGES[short] ? short : null;
};

/** What was chosen (Settings in the page, RELEVO_LANG for the host), else the system's language, else English. */
function detect() {
  let chosen = null;
  try {
    const stored = globalThis.localStorage?.getItem('language');
    chosen = stored ? JSON.parse(stored) : null;
  } catch {}
  chosen ??= globalThis.process?.env?.RELEVO_LANG ?? null;
  let system = null;
  try { system = globalThis.navigator?.language ?? Intl.DateTimeFormat().resolvedOptions().locale; } catch {}
  return supported(chosen) ?? supported(system) ?? 'en';
}

/** The language in use: 'en' or 'es'. */
export function language() {
  current ??= detect();
  return current;
}

/** Chooses the language ('en', 'es'), or goes back to the system's with null or 'auto'. */
export function setLanguage(code) {
  current = supported(code) ?? null;
  return language();
}

/** The locale for dates and numbers in the language in use. */
export const locale = () => (language() === 'es' ? 'es-ES' : 'en-US');

const fill = (text, vars) => (vars ? text.replace(/\{(\w+)\}/g, (whole, name) => (name in vars ? String(vars[name]) : whole)) : text);

/** `text` in the language in use, with its `{placeholders}` filled from `vars`. */
export function t(text, vars) {
  return fill(dictionaries.get(language())?.get(text) ?? text, vars);
}

/** One or many: `one` when n is 1, else `other`; `{n}` is filled with n. */
export function tn(n, one, other, vars) {
  return t(n === 1 ? one : other, { n, ...vars });
}

/** Like t(), for an English text that needs different translations in different places (dictionary key «context|text»). */
export function tc(context, text, vars) {
  return fill(dictionaries.get(language())?.get(`${context}|${text}`) ?? text, vars);
}
