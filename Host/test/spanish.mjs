// The tests assert the text people read, in Spanish: this pins the language before the host's modules load.
// Import it first in every test file. A host started by a test inherits it through the environment.

process.env.RELEVO_LANG = 'es';
