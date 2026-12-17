// Relevo's guard inside agy: every tool call of a turn is judged before it runs, live.
//
// A headless agy can't ask: it denies what needs a permission, and says only the kind («command»), never which
// command. All Relevo could do was run the step again with --dangerously-skip-permissions, which lasted for the rest
// of the turn: the guard saw neither the first command nor any that came after it.
//
// agy does run a hook before each tool call (PreToolUse), with the whole call, and waits for its answer. Relevo's is
// a small script that passes the call to the host (guardDoor) and prints what it answers:
// - `auto_approve`: this call goes ahead, and only this one;
// - `deny`: it doesn't, with the reason, which the agent reads, and its turn goes on;
// - `allow`: whatever agy decides by itself (its normal check, which in headless denies what it would ask about).
// If the script can't reach the host it denies. If it can't even start, agy goes on with its normal check, which
// denies too: nothing dangerous goes through because the guard is broken.
//
// The hook comes in a folder of Relevo's own that each run adds to its workspace (--add-dir), so the user's hooks.json
// is never touched and their own agy sessions don't run it. (An agent file can carry hooks too, but agy keeps with
// each conversation the agent it was born with: the ones already open would go without.)

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { isWindows } from './platform.mjs';

/** A held action waits for the orchestrator, or for you, as long as it takes: agy's own limit is 30 s. */
const HOOK_TIMEOUT = 24 * 3600;

/** The command without quotes or paths: they come in the environment. Windows' goes through a .cmd for that. */
const hooksText = (windows) => `${JSON.stringify({ 'relevo-guard': { PreToolUse: [{ matcher: '*', hooks: [{
  type: 'command', command: windows ? '.\\relevo-guard.cmd' : '"$RELEVO_GUARD_NODE" ./relevo-guard.mjs', timeout: HOOK_TIMEOUT }] }] } }, null, 1)}\n`;
const CMD_TEXT = '@"%RELEVO_GUARD_NODE%" "%~dp0relevo-guard.mjs"\r\n';

const SCRIPT_TEXT = `// Written by Relevo: asks its guard about each action before agy runs it. See Host/lib/agyguard.mjs.
import net from 'node:net';
const { RELEVO_GUARD_PIPE: pipe, RELEVO_GUARD_KEY: key } = process.env;
const answer = (o) => { process.stdout.write(JSON.stringify(o) + '\\n', () => process.exit(0)); };
const refuse = () => answer({ decision: 'deny', reason: 'Relevo no ha podido revisar esta acción, así que no se hace. No busques otra forma de hacerla: si la necesitas, dilo al terminar.' });
let input = '';
process.stdin.setEncoding('utf8');
for await (const d of process.stdin) input += d;
if (!pipe) answer({ decision: 'allow' }); // not a run of Relevo's: agy decides
else {
  let reply = '';
  const s = net.connect(pipe, () => {
    let call = null;
    try { call = JSON.parse(input); } catch {}
    s.write(JSON.stringify({ key, call }) + '\\n');
  });
  s.setEncoding('utf8');
  s.on('data', (d) => { reply += d; });
  s.on('error', () => {});
  s.on('close', () => { try { const o = JSON.parse(reply); o.decision ? answer(o) : refuse(); } catch { refuse(); } });
}
`;

/** Writes the hook's folder next to Relevo's agent (<home>/.gemini/config) and returns its path, null if it can't. */
export function ensureGuardHook(home, windows = isWindows) {
  if (!home) return null;
  try {
    const root = path.join(home, '.gemini', 'config', 'relevo-guard');
    const dir = path.join(root, '.agents');
    const files = { 'relevo-guard.mjs': SCRIPT_TEXT, ...(windows ? { 'relevo-guard.cmd': CMD_TEXT } : {}), 'hooks.json': hooksText(windows) };
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(dir, name);
      let current = null;
      try { current = fs.readFileSync(file, 'utf8'); } catch {}
      if (current !== text) { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, text); }
    }
    return root;
  } catch {
    return null;
  }
}

/**
 * Where the hooks of every run knock: one local socket (a named pipe on Windows) for the whole host. Each run has a
 * key of its own, so a call is answered by the turn it belongs to, and by none once that turn is over.
 */
class GuardDoor {
  constructor() { this.runs = new Map(); this.server = null; this.pipe = null; }

  /**
   * Opens a run: `judge(call, reply)` gets each call and answers it once, when it can. Returns the environment its
   * agy needs and `close`, which refuses what is still waiting; null if the door can't open.
   */
  open(judge) {
    if (!this._listen()) return null;
    const key = crypto.randomBytes(18).toString('base64url');
    const run = { judge, waiting: new Set() };
    this.runs.set(key, run);
    return {
      env: { RELEVO_GUARD_PIPE: this.pipe, RELEVO_GUARD_KEY: key, RELEVO_GUARD_NODE: process.execPath },
      close: () => { this.runs.delete(key); for (const s of run.waiting) s.end(); run.waiting.clear(); },
    };
  }

  // Listening on a path binds at once: by the time agy has started, the door is open.
  _listen() {
    if (this.server) return true;
    const name = `relevo-agy-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    this.pipe = isWindows ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), `${name}.sock`);
    // A socket's path has a limit (104 characters on a Mac): a long temp folder doesn't fit.
    if (!isWindows && Buffer.byteLength(this.pipe) > 100) this.pipe = path.join('/tmp', `${name}.sock`);
    try {
      const server = net.createServer((s) => this._connected(s));
      server.on('error', () => { if (this.server === server) this.server = null; });
      server.listen(this.pipe);
      server.unref();
      this.server = server;
      if (!isWindows) {
        const file = this.pipe;
        try { fs.chmodSync(file, 0o600); } catch {}
        process.once('exit', () => { try { fs.unlinkSync(file); } catch {} });
      }
      return true;
    } catch {
      this.server = null;
      return false;
    }
  }

  _connected(s) {
    let text = '', run = null;
    s.setEncoding('utf8');
    s.on('error', () => {});
    s.on('close', () => run?.waiting.delete(s));
    s.on('data', (d) => {
      if (run) return;
      text += d;
      const end = text.indexOf('\n');
      if (end < 0) return;
      let o = null;
      try { o = JSON.parse(text.slice(0, end)); } catch {}
      run = this.runs.get(o?.key) ?? null;
      if (!run || !o.call?.toolCall) { s.end(); return; } // no answer: the script denies
      run.waiting.add(s);
      const gone = () => s.destroyed || s.writableEnded;
      const reply = (decision, reason = null) => { if (!gone()) s.end(`${JSON.stringify({ decision, ...(reason ? { reason } : {}) })}\n`); };
      try { run.judge(o.call, reply, gone); } catch { s.end(); }
    });
  }
}
export const guardDoor = new GuardDoor();

/** agy's tools under the names the guard knows. They change with the model: read_file with some, view_file with others. */
const TOOL_NAMES = [
  [/^search_web$/, 'WebSearch'], [/^read_url_content$/, 'WebFetch'], [/^(view|read)_/, 'Read'],
  [/^grep_search$/, 'Grep'], [/^find_by_name$/, 'Glob'], [/^list_dir$/, 'LS'],
  [/^(write_to_file|write_file|create_file)$/, 'Write'], [/(^|_)(edit|replace)_/, 'Edit'], [/(^|_)(delete|move|rename|copy)_/, 'Write'],
];
const COMMAND_PARAMS = ['CommandLine', 'command', 'Input'];
const FILE_PARAMS = ['TargetFile', 'AbsolutePath', 'Path', 'DirectoryPath', 'SearchPath', 'SearchDirectory', 'file_path', 'path'];
/** Tools that touch nothing by themselves: its tasks, its timers, the end of its turn. With a command (what it types into a running one) they are judged. */
const NEUTRAL = /^(finish|wait|manage_task|command_status|send_command_input|schedule|ask_question)$/;
const first = (args, names) => { for (const n of names) if (typeof args[n] === 'string' && args[n].trim()) return args[n]; return null; };

/** A call of agy's as the guard, the team and the cards read any agent's: { toolName, command, input, title, cwd }. */
export function guardRequest(name, args, cwd = null) {
  const a = args && typeof args === 'object' ? args : {};
  const command = first(a, COMMAND_PARAMS);
  const file = command ? null : first(a, FILE_PARAMS);
  const toolName = command ? 'Bash' : TOOL_NAMES.find(([re]) => re.test(name))?.[1] ?? name;
  return {
    toolName, command, cwd: (typeof a.Cwd === 'string' && a.Cwd) || cwd || null,
    input: { ...a, ...(command ? { command } : {}), ...(file ? { file_path: file } : {}) },
    title: command ?? (file ? `${name}: ${file}` : name), neutral: !command && NEUTRAL.test(name),
  };
}

/**
 * agy's own folders for a conversation, which it uses without asking: its artifacts and, to read, the long outputs it
 * keeps beside them and the guides it comes with. Never its whole folder: the sign-in is there.
 */
export function ownFolders(call, toolName) {
  const brain = call?.artifactDirectoryPath;
  if (typeof brain !== 'string' || !/[\\/]\.gemini[\\/].*[\\/]brain[\\/][^\\/]+[\\/]?$/.test(brain)) return [];
  const p = /\\/.test(brain) ? path.win32 : path.posix;
  return toolName === 'Bash' ? [] : ['Read', 'Grep', 'Glob', 'LS'].includes(toolName) ? [brain, p.join(p.dirname(p.dirname(brain)), 'builtin')] : [brain];
}
