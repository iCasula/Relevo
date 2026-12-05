// The guard: what an agent may do on its own and what waits for you, whatever its permission mode.
//
// With «Full access» the agents never ask. The guard keeps that speed for ordinary work (building, editing
// and running things inside the project) and stops what can't be undone:
// - recursive or mass deletions (rm -r, find -delete, del /s, Remove-Item -Recurse, rmdir /s, rimraf…), except
//   inside a temp folder (/tmp, this machine's own), named in full;
// - git commands that throw work away (clean -f, reset --hard, checkout/restore of everything, push --force…);
// - formatting disks;
// - deleting, moving or writing outside the project folder (its worktrees and the temp folder are fine);
// - deleting through a path held in a variable, which can't be checked before it expands.
// Those come to you as a permission request, with the reason. In a team the orchestrator decides first, deletions
// included: it allows what's clearly disposable, and otherwise tells the agent to find another way or to note it
// for a later clean-up (see Teams.onApproval). Only disks (formatting, a drive's root) and a forced push always
// wait for you (`userOnly`).

import os from 'node:os';
import path from 'node:path';
import { t } from './i18n.mjs';

// Commands are split on these so each part is judged alone ("cd x && rm -rf y").
const SPLIT = /\s*(?:&&|\|\||;|\||\r?\n)\s*/;

/** The command's parts, split on && || ; | and new lines outside quotes (a quoted «bash -c '…'» stays whole). */
function splitCommand(cmd) {
  const out = [];
  let cur = '', quote = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) { if (c === quote) quote = null; cur += c; continue; }
    if (c === '"' || c === "'") { quote = c; cur += c; continue; }
    const two = cmd.slice(i, i + 2);
    if (two === '&&' || two === '||') { out.push(cur); cur = ''; i++; continue; }
    if (c === ';' || c === '|' || c === '\n') { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  out.push(cur);
  // An unclosed quote: split it all the old way, so nothing hides behind it.
  return (quote ? cmd.split(SPLIT) : out).map((p) => p.trim()).filter(Boolean);
}

/** The arguments of each «git push» in a part: what follows it up to the first separator outside quotes. */
function pushes(part) {
  const out = [];
  for (const m of part.matchAll(/(?:^|[\s(])git\s+push\b/g)) {
    let tail = '', quote = null;
    for (const c of part.slice(m.index + m[0].length)) {
      if (quote) { if (c === quote) quote = null; }
      else if (c === '"' || c === "'") quote = c;
      else if (c === ';' || c === '|' || c === '&' || c === '\n' || c === ')') break;
      tail += c;
    }
    out.push(words(tail));
  }
  return out;
}

/** A push that rewrites the remote: --force (and --force-with-lease, --force-if-includes), -f, or a «+ref». */
const forced = (args) => args.some((a) => a.startsWith('--force') || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a) || /^\+\S/.test(a));

// The reasons are English here: translated where a command is held (the language may be chosen after this module loads).
const DESTRUCTIVE = [
  [/(?:^|[\s(])(?:sudo\s+)?rm\s+(?:[^\s]*\s+)*?(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\b/, 'recursive deletion (rm -r)'],
  [/(?:^|[\s(])find\b.*\s-delete\b/, 'deletion with find -delete'],
  [/(?:^|[\s(])find\b.*-exec\s+rm\b/, 'deletion with find -exec rm'],
  [/(?:^|[\s(])xargs\s+(?:-\S+\s+)*rm\b/, 'mass deletion with xargs rm'],
  [/(?:^|[\s(])(?:Remove-Item|ri|rm|rmdir|del|erase|rd)\b[^\n]*\s-(?:Recurse|r)\b/i, 'recursive deletion (Remove-Item -Recurse)'],
  [/(?:^|[\s(&])(?:del|erase)\b[^\n]*\s\/[sS]\b/, 'mass deletion (del /s)'],
  [/(?:^|[\s(&])(?:rd|rmdir)\b[^\n]*\s\/[sS]\b/, 'folder deletion (rmdir /s)'],
  [/(?:^|[\s(])git\s+clean\b[^\n]*\s-[a-zA-Z]*f/, 'git clean -f (deletes untracked files)'],
  [/(?:^|[\s(])git\s+reset\b[^\n]*--hard\b/, 'git reset --hard (discards changes)'],
  [/(?:^|[\s(])git\s+(?:checkout|restore)\b(?:\s+--?\S+)*\s+(?:--\s+)?\.(?:\s|$)/, 'git checkout/restore . (discards changes)'],
  [/(?:^|[\s(])git\s+stash\s+(?:drop|clear)\b/, 'git stash drop/clear'],
  [/(?:^|[\s(])git\s+branch\s+(?:-\S+\s+)*-D\b/, 'git branch -D'],
  // A push is judged by its own arguments, up to where the command ends: the «-f» of a later statement on the
  // same line (PowerShell's format operator: «git push origin x; … '{0}' -f $y») isn't the push's.
  [{ test: (part) => pushes(part).some(forced) }, 'git push --force'],
  [/(?:^|[\s(])(?:format(?:\.com)?\s+[a-zA-Z]:|(?:mkfs\S*|diskpart|Format-Volume|Clear-Disk|Initialize-Disk)\b)/i, 'disk formatting'],
  [/(?:^|[\s(])robocopy\b[^\n]*\s\/(?:MIR|PURGE)\b/i, 'robocopy /MIR or /PURGE (deletes at the destination)'],
  [/shutil\.rmtree|\brimraf\b|fs\.rm(?:Sync)?\([^)]*recursive|Directory\.Delete\([^)]*true/, 'recursive deletion from code'],
];

// A PowerShell literal here-string («@'…'@») handed to Python on stdin, or written to a file that isn't a script,
// is text: a report that quotes «mkfs.ext4» or proposes a «diskpart» script formats nothing by being written.
// What starts a process from Python makes it more than text, and so does any other place the here-string goes
// (a shell, iex, diskpart itself, a variable, another pipe after Python): those are judged word by word, as before.
const HERE_STRING = /@'[ \t]*\r?\n([\s\S]*?)\r?\n'@([^\n]*)/g;
const TEXT_SINK = /^[ \t]*\|[ \t]*(?:(?:wsl(?:\.exe)?[ \t]+(?:(?:-d|--distribution|-u|--user|--cd)[ \t]+\S+[ \t]+)*(?:--|-e|--exec)[ \t]+)?(?:python[\d.]*|py)(?:\.exe)?(?:[ \t]+-[\w.]*)*|(?:Set-Content|Out-File|Add-Content)\b(?![^|;&\n]*\.(?:ps1|psm1|bat|cmd|sh|bash|py)\b)[^|;&\n]*)[ \t]*$/i;
const STARTS_PROCESS = /\b(?:subprocess|Popen|pexpect|pty|ctypes|runpy|importlib|multiprocessing|__import__|win32\w*|wmi)\b|\bos\s*\.\s*(?:system|popen|exec\w*|spawn\w*|posix_spawn\w*|startfile)\b|\bfrom\s+os\s+import\b|\b(?:exec|eval|compile|getattr)\s*\(|create_subprocess/;
const DISK_WORD = /\b(?=format(?:\.com)?\s+[a-zA-Z]:|mkfs|diskpart\b|Format-Volume\b|Clear-Disk\b|Initialize-Disk\b)/gi;
// The same for a forced push: a report that quotes «git push --force» pushes nothing.
const PUSH_WORD = /\b(?=git\s+push\b)/gi;
// Code run by an interpreter (a heredoc or a here-string fed to it, or «python -c …») is judged as code: it names
// its tools inside quotes and lists (subprocess.run(['mkfs.ext4', dev])), where the word-by-word rules don't look.
// A disk tool named in code that can start a process waits for you; code that can't start one only mentions it.
const DISK_ANY = /(?:^|[^\w-])(?:mkfs[\w.]*|diskpart(?:\.exe)?|Format-Volume|Clear-Disk|Initialize-Disk)(?![\w-])|(?:^|[^\w-])format(?:\.com)?\s+[a-zA-Z]:/i;
const CODE_LAUNCH = new RegExp(`${STARTS_PROCESS.source}|child_process|\\bspawn(?:Sync)?\\s*\\(|\\bexecSync\\b|\\bsystem\\s*\\(|\\bpopen\\b|shell_exec|proc_open|passthru|Process\\.Start|Start-Process|%x[\\[({]|\\bDeno\\.(?:run|Command)|\\bBun\\.spawn`, 'i');
const CODE_DELETE = /shutil\.rmtree|\brimraf\b|fs\.rm(?:Sync)?\([^)]*recursive|Directory\.Delete\([^)]*true/;
// Code that deletes a disk's root by name («shutil.rmtree('/')», «rmSync('C:\\', …)»): that one is still only yours.
const CODE_ROOT_DELETE = /(?:rmtree|rimraf|rmSync|rm|Directory\.Delete|remove_tree)\s*\(\s*(?:(?:pathlib\.)?Path\(\s*)?[rRbBuU]?(["'`])(\/+|\/mnt(?:\/[a-zA-Z])?\/?|[A-Za-z]:(?:\\{1,2}|\/)?)\1/;
const INTERPRETER = String.raw`(?:python[\d.]*|py|node|deno|bun|perl|ruby|php)(?:\.exe)?`;
// A PowerShell here-string piped straight to an interpreter that reads its program from there («@'…'@ | python -»,
// also through «wsl … --»), with nothing after it but the next command: not a script file of its own, nor its
// output piped on (to Invoke-Expression, say).
const PIPED_TO_CODE = new RegExp(String.raw`^[ \t]*\|[ \t]*(?:wsl(?:\.exe)?[ \t]+(?:(?:-d|--distribution|-u|--user|--cd)[ \t]+\S+[ \t]+)*(?:--|-e|--exec)[ \t]+)?${INTERPRETER}(?:[ \t]+-[\w.]*)*[ \t]*(?:$|;|&&|\|\|)`, 'i');
const FEEDS_CODE = new RegExp(String.raw`(?:^|[\s;&|(])${INTERPRETER}(?:[ \t]+-[\w.-]*)*[ \t]*$`, 'i');
const FEEDS_SHELL = /(?:^|[\s;&|(])(?:bash|sh|zsh|dash|ksh)(?:[ \t]+-[\w-]+)*[ \t]*$/;
const ONE_LINER = new RegExp(String.raw`(?:^|[\s;&|(])${INTERPRETER}\b[^\n]*?[ \t]-(?:c|e|r)[ \t]+([^\n]+)`, 'gi');
// «python -c "…"» (also through «wsl … --»): the program in the quotes, up to where the command ends.
const INLINE_CODE = new RegExp(String.raw`(?:^|[\s;&|(])${INTERPRETER}(?:[ \t]+-[\w.]*)*?[ \t]+-c[ \t]+(["'])([\s\S]*?)\1(?=[ \t]*(?:$|[;&|)\r\n]))`, 'gi');
const HEREDOC = /<<-?[ \t]*(["']?)([A-Za-z_]\w*)\1([^\n]*)\n([\s\S]*?)\n[ \t]*\2[ \t]*(?=\n|$)/g;
const codeFormats = (code) => CODE_LAUNCH.test(code) && DISK_ANY.test(code);

/**
 * The command with the disk tools and the pushes named in such a text marked as mentions («_mkfs», «_git push»),
 * so the disk and forced-push rules read past them.
 */
function quietMentions(cmd) {
  return cmd.replace(HERE_STRING, (all, body, tail) => (TEXT_SINK.test(tail) && !STARTS_PROCESS.test(body) ? all.replace(body, () => body.replace(DISK_WORD, '_').replace(PUSH_WORD, '_')) : all));
}

/** What only you decide, even in a team: it reaches beyond the project (a whole disk, a shared remote). */
const USER_ONLY = new Set(['disk formatting', 'git push --force']);

// Verbs that delete, move or write files: their path arguments must stay inside the allowed folders.
const DELETE_VERB = /^(?:sudo\s+)?(?:rm|rmdir|del|erase|rd|Remove-Item|ri|unlink|shred|truncate)\b/i;
const WRITE_VERB = /^(?:sudo\s+)?(?:mv|move|Move-Item|mi|cp|copy|Copy-Item|cpi|xcopy|robocopy|New-Item|ni|Set-Content|sc|Add-Content|ac|Out-File|tee|mkdir|md|touch|install|ln|rsync|dd|Expand-Archive|tar|unzip|7z|git\s+clone)\b/i;

/** A push with --force-with-lease (and no plain force) of named branches, none of them main or the integration one. */
function leasePush(part) {
  const all = pushes(part);
  if (all.length !== 1) return false; // two pushes in one part: each is judged by the forced-push rule
  const args = all[0];
  if (!args.some((a) => a === '--force-with-lease' || a.startsWith('--force-with-lease='))) return false;
  if (args.some((a) => a === '--force' || a === '--mirror' || a === '--all' || a === '--delete' || a.startsWith('+') || /^-[a-zA-Z]*[fd]/.test(a))) return false;
  const refs = args.filter((a) => !a.startsWith('-'));
  if (refs.length < 2) return false; // which branch it would rewrite isn't in the command
  return !refs.slice(1).some((r) => /^(?:main|master|integration(?:\/.*)?|HEAD)$/i.test(r.replace(/^.*:/, '').replace(/^refs\/heads\//, '')));
}

/**
 * A folder you allow a team to work in besides the project (e.g. its copies in WSL): absolute, and never a disk's
 * root, /, /mnt, /home or a single top folder. Null if it doesn't qualify.
 */
export function workDir(p) {
  const s = String(p ?? '').trim().replace(/^["']|["']$/g, '').replace(/[\\/]+$/, '');
  if (!s || /[\0\n*?]/.test(s) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(s)) return null;
  if (/^[A-Za-z]:[\\/]/.test(s)) return s.split(/[\\/]/).filter(Boolean).length >= 2 ? s : null;
  if (s.startsWith('/')) {
    const seg = s.split('/').filter(Boolean);
    if (seg[0] === 'mnt' && /^[a-z]$/i.test(seg[1] ?? '')) return seg.length >= 3 ? s : null;
    return seg.length >= 2 && !['mnt', 'proc', 'sys', 'dev'].includes(seg[0]) ? s : null;
  }
  return null;
}

/** Paths that look absolute in a command: C:\…, C:/…, /mnt/c/…, /…, ~/… (quotes stripped). */
function absolutePaths(text) {
  const out = [];
  const re = /(?:^|[\s"'=(,])((?:[A-Za-z]:[\\/]|\\\\[^\s"']+|~[\\/]|\/)[^\s"'|;&<>,)]*)/g;
  for (const m of text.matchAll(re)) {
    const p = m[1];
    if (/^\/(?:dev\/null|dev\/std|proc\/|tmp\b)/.test(p) || p === '/') { if (p === '/') out.push(p); continue; }
    out.push(p);
  }
  return out;
}

/** One form for comparing: Windows-style, lower case on Windows; /mnt/v/x → V:\x. */
export function normalize(p, platform = process.platform) {
  let s = String(p ?? '').trim().replace(/^["']|["']$/g, '');
  if (!s) return '';
  if (s.startsWith('~')) s = path.join(os.homedir(), s.slice(1));
  // A WSL distro's files seen from Windows (\\wsl.localhost\Ubuntu\home\x, \\wsl$\Ubuntu\home\x) are its /home/x.
  const unc = /^[\\/]{2}wsl(?:\.localhost|\$)[\\/]+[^\\/]+(?:[\\/](.*))?$/i.exec(s);
  if (unc) s = `/${(unc[1] ?? '').replace(/\\/g, '/')}`;
  // WSL's /mnt/v/x, and on Windows Git Bash's /v/x: both are V:\x.
  const wsl = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(s) ?? (platform === 'win32' ? /^\/([a-zA-Z])(?:\/(.*))?$/.exec(s) : null);
  if (wsl) s = `${wsl[1].toUpperCase()}:\\${(wsl[2] ?? '').replace(/\//g, '\\')}`;
  const windows = platform === 'win32' || /^[A-Za-z]:[\\/]/.test(s);
  if (windows) {
    s = s.replace(/\//g, '\\').replace(/\\+$/, '');
    if (/^[A-Za-z]:$/.test(s)) s += '\\';
    if (!s) s = '\\'; // «/» (a distro's root) stays a root, never «nothing»
    return s.toLowerCase();
  }
  return path.posix.normalize(s).replace(/\/+$/, '') || '/';
}

function inside(p, roots, platform) {
  const n = normalize(p, platform);
  if (!n) return true;
  const sep = n.includes('\\') ? '\\' : '/';
  return roots.some((r) => { const root = normalize(r, platform); return root && (n === root || n.startsWith(root.endsWith(sep) ? root : root + sep)); });
}

/** A path from where the agent runs, resolved the way its own system would. */
function resolveFrom(cwd, p) {
  const win = /^[A-Za-z]:[\\/]/.test(cwd ?? '');
  return win ? path.win32.resolve(cwd, p) : path.posix.resolve(cwd ?? '/', p);
}

/**
 * Where a «cd» (pushd, Set-Location) takes the command, or undefined if the part isn't one. A folder that can't be
 * known before it runs (a variable, «cd -») keeps the one before: relative paths are judged from there, as before.
 */
function changeDir(part, from, platform) {
  const m = /^(?:cd|chdir|pushd|Set-Location|sl)(?:\s+\/d)?(?:\s+-(?:LiteralPath|Path))?\s+("[^"]+"|'[^']+'|[^\s;&|<>]+)\s*$/i.exec(part);
  if (!m) return /^(?:cd|chdir|pushd|Set-Location|sl)\s*$/i.test(part) ? from : undefined;
  const dir = m[1].replace(/^["']|["']$/g, '');
  if (/\$|%\w+%|^-$|^~/.test(dir)) return from;
  if (/^(?:[A-Za-z]:[\\/]|\/)/.test(dir)) {
    const n = normalize(dir, platform);
    return /^[a-z]:\\/i.test(n) ? n : dir;   // /v/x on Windows and /mnt/v/x are V:\x
  }
  return from ? resolveFrom(from, dir) : from;
}

/** The arguments of a command, quotes respected. */
function words(text) {
  return [...String(text).matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
}

/**
 * The temp folders, where deleting is allowed by itself: WSL's and Linux's /tmp and this machine's own. What
 * other programs keep there is theirs, so the folder itself, a wildcard right under it or «..» never count.
 */
const tempRoots = () => [...new Set(['/tmp', os.tmpdir(), process.env.TEMP, process.env.TMP].filter(Boolean))];
function inTemp(p, platform) {
  if (!/^(?:\/|[A-Za-z]:[\\/])/.test(p)) return false;
  const n = normalize(p, platform);
  return tempRoots().some((r) => {
    const root = normalize(r, platform);
    const sep = root.includes('\\') ? '\\' : '/';
    if (!root || n === root || !n.startsWith(root.endsWith(sep) ? root : root + sep)) return false;
    const rest = n.slice(root.length).split(/[\\/]/).filter(Boolean);
    return rest.length > 0 && !/[*?[\]]/.test(rest[0]) && !rest.includes('..');
  });
}
const TEMP_DELETE = /^(?:sudo\s+)?(?:rm|rmdir|rd|del|erase|Remove-Item|ri)\b/i;
/** A plain deletion (rm, Remove-Item, rd…) whose every target is spelled out and inside a temp folder. */
function deletesOnlyTemp(part, platform) {
  if (!TEMP_DELETE.test(part) || /[$`]|%\w+%/.test(part)) return false;
  const targets = words(part).slice(1).filter((w) => !w.startsWith('-') && !/^\/[A-Za-z]$/.test(w));
  return targets.length > 0 && targets.every((p) => inTemp(p, platform));
}
const CODE_DELETE_CALL = /(?:shutil\.rmtree|\brimraf|fs\.rm(?:Sync)?|Directory\.Delete)\s*\(/g;
const PATH_LITERAL = /(?:(?:pathlib\.)?Path\(\s*)?[rRbBuU]?(["'`])([^"'`\n]+)\1\s*\)?(?:\.resolve\(\s*\))?/g;
/** The paths of a list (or one value) made only of spelled-out paths: «[Path('/tmp/a').resolve(), '/tmp/b']»; or null. */
function literalPaths(text) {
  const paths = [...text.matchAll(PATH_LITERAL)].map((m) => m[2]);
  const rest = text.replace(PATH_LITERAL, '').replace(/[\s,]/g, '');
  return paths.length > 0 && rest === '' ? paths : null;
}
const esc = (n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Given a value other than by a loop: «p = …», «p += …», «a, p = …», «with … as p», «p := …», or by a function's
// own scope rules.
const ASSIGN = (n) => new RegExp(`(?<![\\w.])${esc(n)}\\s*(?:\\*\\*|//|>>|<<|[-+*/%|&^@:])?=(?!=)|(?:^|[;\\n])[ \\t]*(?:[\\w.]+[ \\t]*,[ \\t]*)+${esc(n)}\\b[^\\n=]*=(?!=)|(?:^|[;\\n])[ \\t]*${esc(n)}[ \\t]*,[^\\n=]*=(?!=)|\\bas\\s+${esc(n)}\\b|\\bglobal\\b|\\bnonlocal\\b|\\bdef\\b|\\blambda\\b`, 'g');
const LOOPS = /\bfor\s+([^\n:]*?)\s+in\s+/g;
/** The text of the list that starts at `at` (its brackets balanced), or null. */
function listAt(body, at) {
  if (body[at] !== '[' && body[at] !== '(') return null;
  const close = body[at] === '[' ? ']' : ')';
  let depth = 0;
  for (let i = at; i < body.length; i++) {
    if (body[i] === body[at]) depth++;
    else if (body[i] === close && --depth === 0) return body.slice(at + 1, i);
  }
  return null;
}
/**
 * The paths the loop variable of «for p in roots» (or «for p in [...]») takes, where the list holds only paths
 * spelled out and neither the list nor the variable is changed anywhere else (assigned, added to, unpacked into,
 * «as p»…); or null.
 */
function loopPaths(body, name) {
  // Every loop that binds the name binds only it, over the same list.
  const binds = [...body.matchAll(LOOPS)].filter((m) => new RegExp(`(?<![\\w.])${esc(name)}\\b`).test(m[1]));
  if (!binds.length || binds.some((m) => m[1].trim() !== name) || ASSIGN(name).test(body)) return null;
  const sources = binds.map((m) => body.slice(m.index + m[0].length));
  let list = listAt(sources[0], 0);
  if (list != null) { if (binds.length > 1) return null; }
  else {
    const src = /^[A-Za-z_]\w*/.exec(sources[0])?.[0];
    if (!src || sources.some((x) => /^[A-Za-z_]\w*/.exec(x)?.[0] !== src)) return null;
    const defs = [...body.matchAll(new RegExp(`(?<![\\w.])${esc(src)}\\s*=(?!=)\\s*`, 'g'))];
    // Defined once, and never added to or changed in place afterwards.
    if (defs.length !== 1 || [...body.matchAll(ASSIGN(src))].length !== 1) return null;
    if (new RegExp(`(?<![\\w.])${esc(src)}\\s*(?:\\.\\s*(?:append|extend|insert|__\\w+__)\\b|\\[[^\\]]*\\]\\s*=(?!=))`).test(body)) return null;
    list = listAt(body, defs[0].index + defs[0][0].length);
  }
  return list == null ? null : literalPaths(list);
}

/** The one path a name is given, spelled out («w = Path('/tmp/x')»), if it's given nothing else and no loop binds it; or null. */
function assignedPath(body, name) {
  const given = [...body.matchAll(ASSIGN(name))];
  if (given.length !== 1 || !/^[A-Za-z_]\w*\s*=$/.test(given[0][0])) return null;
  if ([...body.matchAll(LOOPS)].some((m) => new RegExp(`(?<![\\w.])${esc(name)}\\b`).test(m[1]))) return null;
  const value = body.slice(given[0].index + given[0][0].length);
  return /^[ \t]*(?:(?:pathlib\.)?Path\(\s*)?[rRbBuU]?(["'`])([^"'`\n]+)\1\s*\)?(?:\.resolve\(\s*\))?[ \t]*(?:$|[;\n#])/.exec(value)?.[2] ?? null;
}

/**
 * What each recursive deletion in the code deletes: `{ path, sure }` per folder, `sure` when it's spelled out in
 * the call or in the list a loop runs over (enough for a temp folder to go by itself). A path given once to a
 * variable is only named in the reason; `{ path: null }` where it's known only when the code runs.
 */
function codeDeleteTargets(body) {
  const out = [];
  for (const m of String(body).matchAll(CODE_DELETE_CALL)) {
    const after = body.slice(m.index + m[0].length);
    const arg = /^\s*(?:(?:pathlib\.)?Path\(\s*)?[rRbBuU]?(["'`])([^"'`\n]+)\1/.exec(after);
    if (arg) { out.push({ path: arg[2], sure: true }); continue; }
    const name = /^\s*([A-Za-z_]\w*)\s*[,)]/.exec(after)?.[1];
    const list = name ? loopPaths(body, name) : null;
    if (list) { out.push(...list.map((p) => ({ path: p, sure: true }))); continue; }
    out.push({ path: name ? assignedPath(body, name) : null, sure: false });
  }
  return out;
}

/**
 * Code whose every recursive deletion is of a folder inside a temp folder, spelled out: «shutil.rmtree('/tmp/x')»,
 * or through the variable of a loop over a list of such folders («for p in roots: shutil.rmtree(p)»).
 */
function codeDeletesOnlyTemp(body, platform) {
  const all = codeDeleteTargets(body);
  return all.length > 0 && all.every((x) => x.sure && inTemp(x.path, platform));
}

/**
 * Why code that deletes recursively waits, naming what it deletes (not every path it mentions: a
 * «shutil.disk_usage('/mnt/c')» next to it deletes nothing); null if every deletion is of a temp folder.
 * A disk's root or a whole work folder is only yours; the rest the orchestrator decides.
 */
function codeDeleteVerdict(body, { roots = [], cwd = null, platform }) {
  if (!CODE_DELETE.test(body) || codeDeletesOnlyTemp(body, platform)) return null;
  const what = t('recursive deletion from code');
  const known = codeDeleteTargets(body).filter((x) => x.path);
  const full = (p) => (/^(?:[A-Za-z]:[\\/]|\/|~|\\\\)/.test(p) || !cwd ? p : resolveFrom(cwd, p));
  const root = known.find((x) => isRoot(full(x.path), platform))?.path ?? CODE_ROOT_DELETE.exec(body)?.[2];
  if (root) return { reason: t("{what} on a disk's root ({path})", { what, path: root }), critical: true, userOnly: true };
  const whole = known.find((x) => roots.some((r) => inside(r, [full(x.path)], platform)));
  if (whole) return { reason: t('{what} of a whole work folder ({path})', { what, path: whole.path }), critical: true, userOnly: true };
  const named = [...new Set(known.filter((x) => !(x.sure && inTemp(x.path, platform))).map((x) => x.path))];
  if (!named.length) return { reason: t('recursive deletion from code (its target is only known when it runs)'), critical: true };
  return { reason: t('recursive deletion from code ({path})', { path: named.slice(0, 3).join(', ') + (named.length > 3 ? ', …' : '') }), critical: true };
}

// «/» is a root on Windows too: through WSL it's the whole Linux disk.
const isRoot = (p, platform) => { const n = normalize(p, platform); return /^[a-z]:\\$/.test(n) || n === '/' || /^\/+$/.test(String(p).trim()) || /^\/mnt(?:\/[a-z])?\/?$/.test(String(p).trim()); };

/**
 * The folders an agent may write in by itself: the project, its worktree, the temp folders and Relevo's data
 * (where worktrees live).
 */
export function guardRoots({ projectPath, worktreePath, extra = [] }) {
  return [projectPath, worktreePath, os.tmpdir(), process.env.TEMP, process.env.TMP, '/tmp', ...extra].filter(Boolean);
}

/** Why a shell command must wait for you, or null. `critical`: it can't be undone (only you decide those). */
export function checkCommand(command, { roots = [], cwd = null, platform = process.platform } = {}) {
  const whole = String(command ?? '');
  let formats = false;
  // A heredoc's lines are text going into a file, not commands: «cat >> notes.md <<'EOF'» is judged, its body isn't.
  // Fed to a shell they are commands, judged line by line; fed to an interpreter they are code, judged as code.
  let codeHold = null; // the weightiest reason the code's own recursive deletions give
  const weightier = (a, b) => (!a ? b : b?.userOnly && !a.userOnly ? b : a);
  const launched = []; // the strings a program that can start processes may hand to a shell: «subprocess.run('rm -rf x', shell=True)»
  const asCode = (body) => {
    formats ||= codeFormats(body);
    codeHold = weightier(codeHold, codeDeleteVerdict(body, { roots, cwd, platform }));
    if (STARTS_PROCESS.test(body)) for (const m of body.matchAll(/(["'])((?:\\.|(?!\1)[^\\\n])*)\1/g)) if (/\s/.test(m[2])) launched.push(m[2]);
  };
  let flat = whole.replace(HEREDOC, (all, q, tag, tail, body, at) => {
    const head = whole.slice(whole.lastIndexOf('\n', at) + 1, at);
    if (FEEDS_SHELL.test(head)) return `<<${q}${tag}${q}${tail}\n${body}`;
    if (FEEDS_CODE.test(head)) asCode(body);
    return `<<${q}${tag}${q}${tail}`;
  });
  // The same for a PowerShell here-string piped to an interpreter: what it holds is code, not commands, and a
  // «'/'» in it («name.replace('/','-')») is a string, not a disk's root. Code that can start a process may run
  // commands of its own, so that one is still read word by word as well: without the «@'» and «'@» around it,
  // whose quotes would pair with the code's own and leave its strings («'… out/<label>/x.json'») read as commands.
  flat = flat.replace(HERE_STRING, (all, body, tail) => {
    if (!PIPED_TO_CODE.test(tail)) return all;
    asCode(body);
    return STARTS_PROCESS.test(body) ? `\n${body}\n${tail}` : `@'\n'@${tail}`;
  });
  // A one-liner that starts no process of its own is judged as code too, by what its deletions delete: allowed if
  // they only ever reach temp folders it spells out (as the same deletion with rm would be), and otherwise held
  // naming those folders, not a path it only reads («shutil.disk_usage('/mnt/c')» is no deletion of C:).
  // One that can start processes keeps being read word by word, as before.
  flat = flat.replace(INLINE_CODE, (all, q, body) => {
    if (!CODE_DELETE.test(body) || STARTS_PROCESS.test(body)) return all;
    codeHold = weightier(codeHold, codeDeleteVerdict(body, { roots, cwd, platform }));
    return all.replace(/shutil\.rmtree|\brimraf\b|fs\.rm(?:Sync)?|Directory\.Delete/g, (w) => `x_${w.replace(/\./g, '_')}`);
  });
  for (const m of whole.matchAll(/@(['"])[ \t]*\r?\n([\s\S]*?)\r?\n\1@/g)) formats ||= codeFormats(m[2]);
  for (const m of whole.matchAll(ONE_LINER)) formats ||= codeFormats(m[1]);
  if (formats) return { reason: t('disk formatting'), critical: true, userOnly: true };
  if (codeHold?.userOnly) return codeHold;
  // Deleting from code goes to the orchestrator, but not before the rest of the command is read: what comes after
  // it on the line («; git push --force», «rm -rf /mnt/v») may be only yours.
  let fromCode = codeHold;
  // A command the code hands to a shell that writes outside the project («subprocess.run('… > C:/x', shell=True)»)
  // waits too, if nothing weightier does.
  let launchedHold = null;
  for (const str of launched.slice(0, 200)) {
    const v = checkCommand(str, { roots, cwd, platform });
    if (v?.userOnly) return v;
    if (v?.critical && !fromCode) fromCode = v;
    else if (v && !launchedHold) launchedHold = v;
  }
  fromCode ??= launchedHold;
  const cmd = quietMentions(flat).trim();
  if (!cmd) return fromCode;
  // A wrapper's inner command counts too: bash -lc '…', powershell -Command "…", wsl -- …, cmd /c …
  // Each part is judged from the folder the command's own «cd» left it in (a wrapper's «cd» stays inside it).
  let here = cwd;
  const parts = splitCommand(cmd).flatMap((p) => {
    const inner = /(?:bash|sh|zsh)\s+(?:-\w+\s+)*-\w*c\s+(["'])([\s\S]*)\1/.exec(p) ?? /(?:powershell(?:\.exe)?|pwsh)\b[^"']*?-(?:Command|c)\s+(["'])([\s\S]*)\1/i.exec(p) ?? /cmd(?:\.exe)?\s+\/[cCkK]\s+(["']?)([\s\S]*)\1/.exec(p);
    // The wrapper is judged without the inner command (judged on its own, part by part): a «git push» inside
    // «bash -lc "cd x && git push …"» is read with its own arguments, not with the rest of the line.
    return inner ? [{ raw: p.slice(0, inner.index) + p.slice(inner.index + inner[0].length) }, ...splitCommand(inner[2]).map((x, i) => ({ raw: x, inner: true, first: i === 0 }))] : [{ raw: p }];
  });
  let innerHere = cwd;
  for (const { raw, inner, first } of parts) {
    const part = raw.replace(/^(?:wsl(?:\.exe)?\s+(?:(?:-d|--distribution|-u|--user|--cd)\s+\S+\s+)*(?:-e|--exec)\s+|wsl(?:\.exe)?\s+(?:-\S+\s+(?:\S+\s+)?)*--\s+|sudo\s+|env\s+(?:\S+=\S+\s+)*|exec\s+)/i, '').trim();
    if (inner && first) innerHere = here;
    const from = inner ? innerHere : here;
    const moved = changeDir(part, from, platform);
    if (moved !== undefined) { if (inner) innerHere = moved; else here = moved; continue; }
    // Rewriting a work branch of its own (after an amend) with --force-with-lease: the orchestrator decides it,
    // like a deletion. A plain --force, main or the integration branch still wait for you.
    if (leasePush(part)) return { reason: t('git push --force-with-lease to a work branch'), critical: true };
    for (const [re, why] of DESTRUCTIVE) {
      if (!re.test(part)) continue;
      const paths = absolutePaths(part);
      if (why === 'recursive deletion from code') {
        // Code read word by word (it can start processes of its own): what it deletes is named when it can be
        // known. A disk's root the command only mentions still waits for you, said as what it is.
        const v = codeDeleteVerdict(part, { roots, cwd: from, platform });
        if (v?.userOnly) return v;
        const named = paths.find((p) => isRoot(p, platform));
        if (named) return { reason: t("recursive deletion from code in a command that also names a disk's root ({path})", { path: named }), critical: true, userOnly: true };
        const whole = paths.find((p) => roots.some((r) => inside(r, [p], platform)));
        if (whole) return { reason: t('{what} of a whole work folder ({path})', { what: t(why), path: whole }), critical: true, userOnly: true };
        return v ?? { reason: t(why), critical: true };
      }
      const root = paths.find((p) => isRoot(p, platform));
      if (root) return { reason: t("{what} on a disk's root ({path})", { what: t(why), path: root }), critical: true, userOnly: true };
      // The project or a whole work folder (or what holds them): only you.
      const whole = paths.find((p) => roots.some((r) => inside(r, [p], platform)));
      if (whole) return { reason: t('{what} of a whole work folder ({path})', { what: t(why), path: whole }), critical: true, userOnly: true };
      // Inside a temp folder, named in full: allowed (what's there is disposable by definition).
      if (deletesOnlyTemp(part, platform)) break;
      return { reason: t(why), critical: true, userOnly: USER_ONLY.has(why) || undefined };
    }
    const deletes = DELETE_VERB.test(part);
    const verb = deletes || WRITE_VERB.test(part);
    // Quoted text is an argument, not a redirect: «perl -pi -e 's/<algorithm>/#include…/'» writes no «/#include».
    // Nor is a placeholder inside a path: «out/<label>/manifest.json» writes no «/manifest.json».
    const unquoted = part.replace(/(?<!>[ \t]*)("[^"]*"|'[^']*')/g, "''").replace(/<[A-Za-z_][\w.-]*>(?=[\\/])/g, '_');
    const redirects = [...unquoted.matchAll(/(?:^|[^>&\d])\d?>{1,2}[ \t]*("[^"]+"|'[^']+'|[^\s;&|<>]+)/g)].map((m) => m[1].replace(/^["']|["']$/g, ''))
      .filter((p) => /^(?:[A-Za-z]:[\\/]|\/|~)/.test(p) && !/^\/(?:dev\/(?:null|std)|tmp\b)/.test(p));
    if (!verb && !redirects.length) continue;
    if (deletes && /\$\{?\w+|%\w+%|\$\(/.test(part.replace(DELETE_VERB, ''))) return { reason: t("deletion through a path in a variable (it can't be checked beforehand)"), critical: true };
    // Only a redirect writes («objdump … > /tmp/x»): the program and the files it reads aren't written.
    let checked = verb ? absolutePaths(part) : redirects;
    // A copy only writes its destination (its last argument, or -Destination; robocopy's second); a move also
    // takes away its source. Windows switches (/MIR, /LOG:…) aren't paths.
    if (/^(?:sudo\s+)?(?:cp|copy|Copy-Item|cpi|xcopy|robocopy|install|rsync)\b/i.test(part)) {
      const windows = /^(?:copy|xcopy|robocopy)\b/i.test(part);
      const args = words(part).slice(1).filter((w) => !w.startsWith('-') && !(windows ? /^\/[A-Za-z]+(?::|$)/ : /^\/[A-Z]+$/).test(w));
      const dest = /-Destination\s+("[^"]+"|'[^']+'|\S+)/i.exec(part)?.[1]?.replace(/^["']|["']$/g, '') ?? (/^robocopy\b/i.test(part) ? args[1] : args[args.length - 1]);
      checked = [...(dest && /^(?:[A-Za-z]:[\\/]|\\\\|~|\/)/.test(dest) ? [dest] : []), ...redirects];
    }
    for (const p of checked) {
      if (isRoot(p, platform)) return { reason: t("operates on a disk's root ({path})", { path: p }), critical: true, userOnly: true };
      if (!inside(p, roots, platform)) return { reason: deletes ? t('deletes outside the project folder ({path})', { path: p }) : /^(?:mv|move|Move-Item|mi)\b/i.test(part) ? t('moves outside the project folder ({path})', { path: p }) : t('writes outside the project folder ({path})', { path: p }), critical: deletes };
    }
    // ..\..\ out of the project from where it runs.
    if (from && /(?:^|[\s"'])\.\.[\\/]/.test(part)) {
      for (const m of part.matchAll(/(?:^|[\s"'])((?:\.\.[\\/])+[^\s"'|;&<>]*)/g)) {
        const abs = resolveFrom(from, m[1]);
        if (!inside(abs, roots, platform)) return { reason: deletes ? t('deletes outside the project folder ({path})', { path: m[1] }) : t('writes outside the project folder ({path})', { path: m[1] }), critical: deletes };
      }
    }
  }
  return fromCode;
}

const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead']);

/**
 * A permission request from any agent: why it must wait for you, or null if it can go on its own.
 * `req` carries toolName and, when the agent says, the command, the input (Claude, ACP) or the folder a file
 * change wants (Codex's grantRoot).
 */
export function checkRequest(req, { roots, cwd, platform = process.platform } = {}) {
  const input = req.input && typeof req.input === 'object' ? req.input : {};
  const command = req.command ?? input.command ?? (Array.isArray(input) ? null : input.cmd) ?? null;
  const file = input.file_path ?? input.notebook_path ?? input.path ?? null;
  // The user's mailbox to the orchestrator (.relevo/al-orquestador): only the user and their outside auditor
  // write there; an agent that does speaks to the orchestrator as if it were the user.
  const MAILBOX = /\.relevo[\\/]+al-orquestador/i;
  if ((file && MAILBOX.test(String(file)) && (FILE_TOOLS.has(req.toolName) || req.toolName === 'fileChange'))
    || (command && MAILBOX.test(command) && /(^|[^-<>=!])>{1,2}|\b(tee|cp|mv|copy|move|Set-Content|Out-File|Add-Content|Copy-Item|Move-Item|New-Item|rename|ren)\b/i.test(command))) {
    return { reason: t("writes in the user's mailbox (.relevo/al-orquestador)"), mailbox: true };
  }
  if (command) { const v = checkCommand(command, { roots, cwd, platform }); if (v) return v; }
  if (file && (FILE_TOOLS.has(req.toolName) || req.toolName === 'fileChange' || !command)) {
    const abs = /^(?:[A-Za-z]:[\\/]|\/|~)/.test(file) ? file : cwd ? resolveFrom(cwd, file) : file;
    if (!inside(abs, roots, platform)) return { reason: READ_TOOLS.has(req.toolName) ? t('reads outside the project folder ({path})', { path: file }) : t('writes outside the project folder ({path})', { path: file }) };
  }
  if (req.grantRoot && !inside(req.grantRoot, roots, platform)) return { reason: t('wants to write outside the project folder ({path})', { path: req.grantRoot }) };
  // Agents that only describe what they want (Antigravity, some ACP ones): the text is checked as a command.
  if (!command && !file && req.text) { const v = checkCommand(req.text, { roots, cwd, platform }); if (v) return v; }
  return null;
}
