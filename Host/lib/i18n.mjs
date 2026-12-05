// Text the host writes for people, in the host's language: the functions of ui/i18n.mjs (shared with the
// desktop page) with the host's own dictionaries loaded. The language is RELEVO_LANG (from the environment
// or host.env), else the system's.

import './i18n-es.mjs';

export { t, tn, tc, language, setLanguage, locale, LANGUAGES } from '../ui/i18n.mjs';
