// Folders and images on the host, for clients that aren't on the same machine: browsing to pick a project
// folder, and the images a thread mentions (the Mac's `fetchImage`).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isWindows } from './platform.mjs';
import { t } from './i18n.mjs';

const IMAGE = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;
const MAX_IMAGE = 12 << 20;

/** Programs and packages: never kept, whatever is in them. */
const PROGRAM = /\.(exe|dll|com|scr|pif|cpl|sys|msi|msix|appx|lnk|so|dylib|jar|class|apk)$/i;
/** Files that can be all printable characters and still aren't text to read: a PDF, a static library. */
const NOT_TEXT = /^(?:%PDF-|!<arch>)/;
/** Control characters no text has, past tabs, line ends and the escape of a terminal's colours. */
const CONTROL = /[\x00-\x08\x0e-\x1a\x1c-\x1f\x7f]/g;

/**
 * Whether a file is text an agent can read (source, a log, a patch, a table), by what is in it: UTF-8, UTF-16 with its
 * mark (what PowerShell writes) or an older one-byte encoding. A name ending in .txt makes nothing text, and a program's
 * ending is refused even over text. A script is text: it is kept as any other, and nothing here runs it.
 */
export function isTextFile(name, buf) {
  if (PROGRAM.test(String(name ?? '')) || NOT_TEXT.test(buf.subarray(0, 8).toString('latin1'))) return false;
  const decode = (encoding) => { try { return new TextDecoder(encoding, { fatal: true }).decode(buf); } catch { return null; } };
  const controls = (s) => s.match(CONTROL)?.length ?? 0;
  const mark = buf.length >= 2 ? buf.readUInt16BE(0) : 0;
  if (mark === 0xfffe || mark === 0xfeff) {
    const s = decode(mark === 0xfffe ? 'utf-16le' : 'utf-16be');
    return s != null && controls(s) === 0;
  }
  if (buf.includes(0)) return false;
  const s = decode('utf-8');
  // A log may carry the odd bell or backspace of a progress bar; without even being UTF-8, none.
  return s != null ? controls(s) <= buf.length / 100 : controls(buf.toString('latin1')) === 0;
}

/** Where browsing starts: drives on Windows, / and the home folder elsewhere. */
export function roots() {
  if (isWindows) {
    const drives = [];
    for (let c = 65; c <= 90; c++) {
      const d = `${String.fromCharCode(c)}:\\`;
      try { fs.accessSync(d); drives.push(d); } catch {}
    }
    return [os.homedir(), ...drives];
  }
  return [os.homedir(), '/'];
}

/** The subfolders of `dir` (hidden ones left out), each marked when it's a git repository. */
export function listDirectory(dir) {
  const target = path.resolve(dir || os.homedir());
  const entries = fs.readdirSync(target, { withFileTypes: true });
  const folders = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.') || e.name.startsWith('$') || e.name === 'node_modules') continue;
    const p = path.join(target, e.name);
    let git = false;
    try { git = fs.existsSync(path.join(p, '.git')); } catch {}
    folders.push({ name: e.name, path: p, git });
    if (folders.length >= 1000) break;
  }
  folders.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  const parent = path.dirname(target);
  return { path: target, parent: parent === target ? null : parent, folders, roots: roots(), separator: path.sep };
}

export const isImagePath = (p) => IMAGE.test(String(p ?? ''));

/**
 * An image the thread mentions, read from the project (relative paths) or an absolute path the thread
 * names. Only images, and only paths that appear in the thread's text, as on the Mac.
 */
export function readThreadImage(thread, requested) {
  if (!isImagePath(requested)) throw new Error(t('Only images can be viewed'));
  const forms = [...new Set([requested, encodeURI(requested)])]; // a `file://` link names it percent-encoded
  const mentioned = thread.items.some((i) => forms.some((f) => (i.text ?? '').includes(f) || (i.output ?? '').includes(f) || (i.title ?? '').includes(f)));
  if (!mentioned) throw new Error(t("That image doesn't appear in this thread"));
  const file = imageFile(requested, thread.projectPath);
  const st = fs.statSync(file);
  if (!st.isFile()) throw new Error(t('Not a file'));
  if (st.size > MAX_IMAGE) throw new Error(t('The image is too large (over 12 MB)'));
  return fs.readFileSync(file);
}

/**
 * Where a requested image is on disk. On Windows a `file:///V:/x.png` link comes from the iPhone as
 * `/V:/x.png` (the URL's path): that is the drive V:, not a folder on the current drive.
 */
export function imageFile(requested, projectPath, win = isWindows) {
  const p = win ? requested.replace(/^[\\/]([A-Za-z]:[\\/])/, '$1') : requested;
  const P = win ? path.win32 : path;
  return P.isAbsolute(p) ? p : P.resolve(projectPath, p);
}
