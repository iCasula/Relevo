// Commands Relevo runs itself, with no model: what the orchestrator already knows how to write in full (an FTP
// upload, a listing, a project script) and the check a task runs when its executor says it's done. An agent that
// only copies commands rereads its whole session for each one: on one host an uploader spent 3.5 M tokens in a
// day on 82 FTP commands it was handed word for word.
//
// One line, one command, run in turn in a folder of the project; the first one that fails stops the rest. What a
// command prints goes whole to a log and its last lines to the result. A line the guard would hold for someone to
// decide (a deletion, writing outside the project) isn't run at all: that goes to an executor, whose permission
// requests pass through the orchestrator as always.

import fs from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { spawnCLI, killTree } from './platform.mjs';
import { checkCommand } from './guard.mjs';

/** At most this many commands in one order. */
export const RUN_MAX_LINES = 12;
/** Minutes a run may take, unless the order says otherwise (tiempo="…"), and at most. */
export const RUN_MINUTES = 20;
export const RUN_MINUTES_MAX = 120;
/** What a step keeps of its output for the result: its last lines (the log has it all). */
const TAIL_LINES = 20;
const TAIL_CHARS = 2500;
const KEEP_CHARS = 64 * 1024;

/** The commands in an order's body: one per line, without blank lines, comments or a prompt («$ », «> », «PS> »). */
export function commandLines(body) {
  return String(body ?? '').replace(/```[^\n]*\n?/g, '').split(/\r?\n/)
    .map((l) => l.trim().replace(/^(?:PS[^>]*>|\$|>)\s+/, ''))
    .filter((l) => l && !/^(#|\/\/|rem\s)/i.test(l));
}

/** The minutes an order asks for (tiempo="45"), within bounds; the default without one. */
export function runMinutes(value, fallback = RUN_MINUTES) {
  const n = Number(String(value ?? '').match(/\d+/)?.[0]);
  return n > 0 ? Math.min(n, RUN_MINUTES_MAX) : fallback;
}

/** The first line the guard would hold, and why: { line, reason, userOnly }, or null when all of them may run. */
export function refusal(lines, { roots = [], cwd = null, platform = process.platform } = {}) {
  for (const line of lines) {
    const v = checkCommand(line, { roots, cwd, platform });
    if (v) return { line, reason: v.reason, userOnly: !!v.userOnly };
  }
  return null;
}

/** The shell a line runs in: PowerShell on Windows (as the agents there), sh elsewhere. */
export function shellFor(line, platform = process.platform) {
  if (platform !== 'win32') return { bin: '/bin/sh', args: ['-c', line] };
  // Encoded, so no quote in the line is read by anyone but PowerShell. UTF-8 both ways (accents in Python's
  // output), no progress bars (they come out as CLIXML on a redirected stream), and the command's own exit code.
  const script = [
    '$ProgressPreference = "SilentlyContinue"',
    // Without a console (a hidden window) setting it may throw: then the output stays in the system's code page.
    'try { $OutputEncoding = [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false) } catch {}',
    `& {\n${line}\n}`,
    '$ok = $?',
    'if ($global:LASTEXITCODE) { exit $global:LASTEXITCODE }',
    'if (-not $ok) { exit 1 }',
    'exit 0',
  ].join('\n');
  return { bin: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')] };
}

/** A command's output as it reads at the end: no colour codes, a progress line only as it was left. */
export function cleanOutput(text) {
  return String(text ?? '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .split('\n').map((l) => l.replace(/\r+$/, '').split('\r').pop()).join('\n');
}

/** The last lines of an output, short enough to read in a message. */
export function tailOf(text, lines = TAIL_LINES, chars = TAIL_CHARS) {
  const all = cleanOutput(text).replace(/\s+$/, '').split('\n');
  let out = all.slice(-lines).join('\n');
  if (out.length > chars) out = `…${out.slice(-chars)}`;
  else if (all.length > lines) out = `…\n${out}`;
  return out;
}

const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
/** A run's duration as the team reads it: «0,8 s», «47 s», «6 min». */
export const took = (ms) => (ms < 10_000 ? `${(ms / 1000).toFixed(1).replace('.', ',')} s` : ms < 120_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);
const stepState = (s) => (s.code === 0 ? 'bien' : s.code === -1 ? 'no se pudo ejecutar' : s.code === null ? (s.timedOut ? 'sin terminar: se acabó el tiempo' : 'detenido') : `FALLA con código ${s.code}`);
const fenced = (text) => `\`\`\`\n${text.replace(/```/g, "'''")}\n\`\`\``;

const short = (sha) => String(sha ?? '').slice(0, 9);

/**
 * Where a folder's code stood when Relevo ran something there (gitops.sourceAsync), as the team reads it:
 * «rama e1/t12-x en 4b74d515a, sin cambios sin commit». What a build or a check went over, in sight of whoever
 * reads its result: the commit it was asked for or another one. → null outside a repository.
 */
export function sourceText(src) {
  if (!src?.head) return null;
  const at = `${src.branch ? `rama ${src.branch}` : 'sin rama (detached HEAD)'} en ${short(src.head)}`;
  if (src.changed == null) return at;
  return `${at}, ${src.changed ? `con ${src.changed === 1 ? '1 fichero cambiado' : `${src.changed} ficheros cambiados`} sin commit` : 'sin cambios sin commit'}`;
}

/**
 * Why an order that names its commit (commit="8ac35e8c3", or a branch) doesn't run: the folder isn't exactly at
 * that commit, with nothing changed over it. → null when it is.
 */
export function sourceRefusal(want, src, cwd) {
  if (!src) return `${cwd} no es un repositorio git: no puedo comprobar que esté en ${want}.`;
  if (!src.wanted) return `En ${cwd}, git no conoce «${want}»: si viene del remoto, falta un fetch; si no, revisa el nombre.`;
  const named = short(src.wanted) === short(want) ? want : `${want} (${short(src.wanted)})`;
  if (src.head !== src.wanted) return `${cwd} está en ${sourceText(src)}, no en ${named}. Ponlo en ese commit con una tarea a quien trabaja ahí, o ejecuta donde ya lo esté.`;
  if (src.changed == null) return `no he podido ver si ${cwd} tiene cambios sin commit (git status no respondió).`;
  if (src.changed) return `${cwd} está en ${named}, pero con ${src.changed === 1 ? '1 fichero cambiado' : `${src.changed} ficheros cambiados`} sin commit: no es exactamente ese commit. Que se haga commit o se descarten con una tarea, y vuelve a pedirlo.`;
  return null;
}

/**
 * What came of an order to run commands, for the orchestrator (in Spanish, as all it reads): where it ran and
 * what code that folder had, each command with how it ended, the last lines of the one that failed or ended the
 * run (three of the others), what didn't run and where the whole log is.
 */
export function runText({ id, lines, cwd, minutes }, res, logFile, src = null) {
  const ok = res.failed === null && !res.timedOut && !res.aborted && res.steps.length === lines.length;
  const how = ok ? (lines.length === 1 ? 'el comando ha ido bien' : `los ${lines.length} comandos han ido bien`)
    : res.timedOut ? `se acabó el tiempo (${minutes} min)` : res.aborted ? 'se detuvo' : `falla el ${res.failed + 1}.º de ${lines.length}`;
  const code = sourceText(src);
  const out = [`Ejecución n.º ${id} (en ${cwd}${code ? `, ${code}` : ''}): ${how}, en ${took(res.ms)}.`];
  res.steps.forEach((s, i) => {
    out.push(`${i + 1}. ${stepState(s)} (${took(s.ms)}): ${clip(s.line, 300)}`);
    const full = i === res.steps.length - 1 || s.code !== 0;
    const tail = tailOf(s.output, full ? 20 : 3, full ? 2500 : 400);
    if (tail.trim()) out.push(fenced(tail));
    else if (full) out.push('(sin salida)');
  });
  const skipped = lines.slice(res.steps.length);
  if (skipped.length) out.push(`No se ejecutaron: ${skipped.map((l) => clip(l, 120)).join(' ; ')}`);
  if (logFile) out.push(`Log entero: ${logFile}`);
  return out.join('\n');
}

/**
 * What a task's check found, as a line of its executor's report: short when it passes, with its output when not;
 * and the code it went over (src), so a task done on another branch or with its work not committed shows.
 */
export function checkText(taskId, res, logFile, cwd, src = null) {
  const ok = res.failed === null && !res.timedOut && !res.aborted;
  const last = res.steps[res.steps.length - 1];
  const code = sourceText(src);
  const where = `${cwd ? `, en ${cwd}` : ''}${code ? `, ${code}` : ''}`;
  if (ok) {
    const tail = last ? tailOf(last.output, 6, 800) : '';
    return `(Comprobación de Relevo al terminar T${taskId}${where}: bien, en ${took(res.ms)}: ${res.steps.map((s) => clip(s.line, 160)).join(' ; ')}${tail.trim() ? `\n${fenced(tail)}` : ''})`;
  }
  const bad = res.steps[res.failed ?? res.steps.length - 1];
  const what = bad ? `${stepState(bad)} en «${clip(bad.line, 200)}»` : res.timedOut ? 'se acabó el tiempo antes de empezar' : 'se detuvo';
  const tail = bad ? tailOf(bad.output) : '';
  return `(Comprobación de Relevo al terminar T${taskId}${where}: ${what}, en ${took(res.ms)}. No des la tarea por buena sin mirarlo.${tail.trim() ? `\n${fenced(tail)}` : ''}${logFile ? `\nLog entero: ${logFile}` : ''})`;
}

/**
 * Runs the lines one after another in `cwd`, until one fails, the time runs out or `signal` aborts.
 * → { steps: [{ line, code, ms, output }], failed: index of the one that failed or null, timedOut, aborted, ms }
 * (`code` is null for a command stopped from outside, and -1 for one that couldn't start.)
 */
export async function runLines(lines, { cwd, env = process.env, minutes = RUN_MINUTES, logFile = null, platform = process.platform, signal = null, spawn = spawnCLI } = {}) {
  const started = Date.now();
  const deadline = started + minutes * 60_000;
  const steps = [];
  let log = null;
  if (logFile) {
    try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); log = fs.createWriteStream(logFile, { flags: 'a' }); } catch { log = null; }
  }
  const write = (s) => { try { log?.write(s); } catch {} };
  let failed = null, timedOut = false, aborted = false;
  for (const [i, line] of lines.entries()) {
    if (signal?.aborted) { aborted = true; break; }
    const left = deadline - Date.now();
    if (left <= 0) { timedOut = true; break; }
    write(`\n$ ${line}\n`);
    const step = await runOne(line, { cwd, env, platform, ms: left, signal, spawn, write });
    steps.push(step);
    write(`[${step.code === null ? (step.timedOut ? 'tiempo agotado' : 'detenido') : `código ${step.code}`} · ${Math.round(step.ms / 1000)} s]\n`);
    if (step.timedOut) timedOut = true;
    if (step.aborted) aborted = true;
    if (step.code !== 0) { failed = i; break; }
  }
  await new Promise((r) => (log ? log.end(r) : r()));
  return { steps, failed, timedOut, aborted, ms: Date.now() - started };
}

function runOne(line, { cwd, env, platform, ms, signal, spawn, write }) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const { bin, args } = shellFor(line, platform);
    let output = '', child, done = false, timedOut = false, aborted = false;
    const keep = (s) => { output += s; if (output.length > KEEP_CHARS * 2) output = output.slice(-KEEP_CHARS); write(s); };
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      resolve({ line, code, ms: Date.now() - t0, output, timedOut, aborted });
    };
    const onAbort = () => { aborted = true; killTree(child); };
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, ms);
    try {
      child = spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      keep(`${e.message}\n`);
      return finish(-1);
    }
    signal?.addEventListener?.('abort', onAbort, { once: true });
    const out = new StringDecoder('utf8'), err = new StringDecoder('utf8');
    child.stdout?.on('data', (d) => keep(out.write(d)));
    child.stderr?.on('data', (d) => keep(err.write(d)));
    child.on('error', (e) => { keep(`${e.message}\n`); finish(-1); });
    child.on('close', (code) => { keep(out.end() + err.end()); finish(timedOut || aborted ? null : code ?? null); });
  });
}
