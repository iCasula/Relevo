// Folders and images on the host, for clients that aren't on the same machine: browsing to pick a project
// folder, and the images a thread mentions (the Mac's `fetchImage`).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isWindows } from './platform.mjs';
import { t } from './i18n.mjs';

const IMAGE = /\.(png|jpe?g|gif|webp|bmp|svg)$/i;
const MAX_IMAGE = 12 << 20;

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
