// What an agent is doing, said in a few words for places with one short line (the iPhone Live Activity):
// a shell command or a script handed to an interpreter becomes «Running run.py», «git push»,
// «Running a Python script», instead of its raw text.

import { t } from './i18n.mjs';

const INTERPRETERS = { python: 'Python', python3: 'Python', py: 'Python', node: 'Node', pwsh: 'PowerShell', powershell: 'PowerShell', bash: 'Bash', sh: 'shell', zsh: 'shell', cmd: 'cmd' };
const COMMANDS = /^(?:&\s*)?["']?(?:[\w.:\\/~-]*[\\/])?(?:python3?|py|node|npm|npx|git|gh|wsl|bash|sh|zsh|pwsh|powershell|cmd|cargo|make|cmake|ninja|curl|rg|grep|ls|dir|cat|type|cd|cp|mv|copy|robocopy|tar|unzip|7z|docker|ssh|scp|[\w-]+\.(?:exe|ps1|py|sh|bat|cmd)|(?:Get|Set|Select|New|Remove|Copy|Move|Test|Invoke|Start|Stop|Write|Out|Import|Export|Measure|Compare|Where|ForEach)-\w+)(?=["'\s]|$)/i;

/** Whether a status line is a command rather than something said in words. */
export function looksLikeCommand(text) {
  const s = String(text ?? '').trim();
  return /\n/.test(s) || /^@["']/.test(s) || /^\$\s/.test(s) || COMMANDS.test(s);
}

const base = (word) => String(word).replace(/^["']|["']$/g, '').split(/[\\/]/).pop();
const words = (line) => (line.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, ''));

/** A command in a few words: the program and what it runs. */
export function commandSummary(command) {
  let s = String(command ?? '').trim().replace(/^\$\s+/, '');
  // Code handed to an interpreter: a here-string piped to it, or -c / - with the code inline.
  const piped = s.match(/\|\s*&?\s*["']?(?:[\w.:\\/~-]*[\\/])?(python3?|py|node|pwsh|powershell|bash|sh)(?:\.exe)?["']?\s*(?:-\s*)?$/im);
  if (/^@["']/.test(s) || piped) return t('Running a {language} script', { language: INTERPRETERS[(piped?.[1] ?? 'python').toLowerCase()] ?? 'Python' });
  // wsl -d Ubuntu -- bash -lc '…' (or wsl -- cmd): what runs inside.
  const wsl = s.match(/^(?:&\s*)?wsl(?:\.exe)?\b.*?\s--\s+(.*)$/is);
  if (wsl) return t('{command} (in WSL)', { command: commandSummary(wsl[1].replace(/^(?:bash|sh)\s+-l?c\s+/, '').replace(/^["']|["']$/g, '')) });
  const line = s.split('\n')[0].replace(/^&\s*/, '');
  const w = words(line);
  if (!w.length) return t('Running a command');
  const prog = base(w[0]).replace(/\.exe$/i, '');
  const args = w.slice(1).filter((x) => !x.startsWith('-'));
  const lower = prog.toLowerCase();
  if (INTERPRETERS[lower] && lower !== 'cmd') {
    if (w.slice(1).some((x) => x === '-c' || x === '-Command' || x === '-e')) return t('Running a {language} script', { language: INTERPRETERS[lower] });
    if (w[1] === '-m' && w[2]) return t('Running {what}', { what: `${w[2]} (${INTERPRETERS[lower]})` });
    return t('Running {what}', { what: args[0] ? base(args[0]) : INTERPRETERS[lower] });
  }
  if (lower === 'git' || lower === 'gh' || lower === 'npm' || lower === 'cargo' || lower === 'docker') return [prog, ...args.slice(0, 2).map(base)].join(' ').slice(0, 60);
  return t('Running {what}', { what: [prog, ...args.slice(0, 1).map(base)].join(' ') }).slice(0, 70);
}

/** The status line ready for one short line: commands summarised, the rest as it is (in one line). */
export function readableStatus(text, isCommand = false) {
  if (text == null) return null;
  const s = String(text);
  return (isCommand || looksLikeCommand(s) ? commandSummary(s) : s).replace(/\s+/g, ' ').trim();
}
