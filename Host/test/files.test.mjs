import './spanish.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { imageFile, isTextFile, readThreadImage } from '../lib/files.mjs';
import { Host, HOST_FEATURES } from '../lib/host.mjs';
import { checkRequest } from '../lib/guard.mjs';

test('a file:// link path from the iPhone (/V:/…) is the drive path on Windows', () => {
  assert.equal(imageFile('/V:/acme/out/png/a.png', 'C:\\proj', true), 'V:/acme/out/png/a.png');
  assert.equal(imageFile('V:\\out\\a.png', 'C:\\proj', true), 'V:\\out\\a.png');
  assert.equal(imageFile('//wsl.localhost/Ubuntu/home/a.png', 'C:\\proj', true), '//wsl.localhost/Ubuntu/home/a.png');
  assert.equal(imageFile('out/a.png', 'C:\\proj', true), 'C:\\proj\\out\\a.png');
  assert.equal(imageFile('/tmp/a.png', '/proj', false), '/tmp/a.png');
});

test('an image a link names percent-encoded can be read by its decoded path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevo-img-'));
  const file = path.join(dir, 'a b.png');
  fs.writeFileSync(file, 'png');
  const thread = { projectPath: dir, items: [{ text: `[a b.png](file://${encodeURI(file)})` }] };
  assert.equal(String(readThreadImage(thread, file)), 'png');
  assert.throws(() => readThreadImage({ projectPath: dir, items: [] }, file), /no aparece/);
  fs.rmSync(dir, { recursive: true });
});

test('what can be attached as text is told by what is in the file, not by its name', () => {
  const yes = (name, data) => assert.equal(isTextFile(name, Buffer.from(data)), true, name);
  const no = (name, data) => assert.equal(isTextFile(name, Buffer.from(data)), false, name);
  yes('fix.patch', 'diff --git a/x b/x\n@@ -1 +1 @@\n-a\n+á ✓\n');
  yes('Makefile', 'all:\n\tmake -j3\n');
  yes('run.ps1', '\ufeffGet-Process | Sort-Object CPU\r\n');
  yes('tool.sh', '#!/bin/sh\necho hola\n');
  yes('build.log', '\u001b[31merror\u001b[0m in x.c\n'.repeat(20) + '\b');
  yes('salida.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('PowerShell escribe así: ñ\r\n', 'utf16le')]));
  yes('viejo.csv', Buffer.from('año;tamaño\r\n2026;3\r\n', 'latin1'));
  // The same bytes under any name.
  const elf = Buffer.concat([Buffer.from('\x7fELF\x02\x01\x01'), Buffer.alloc(40), Buffer.from('main')]);
  for (const name of ['app', 'notas.txt', 'a.json']) no(name, elf);
  no('x.txt', Buffer.concat([Buffer.from('MZ'), Buffer.from([0x90, 0, 3, 0, 0, 0])]));
  no('x.md', Buffer.from([0x50, 0x4b, 3, 4, 20, 8, 8, 1, 0x41, 0x42]));
  no('x.csv', Buffer.from([0x1f, 0x8b, 8, 8, 0xe4, 0x99, 0x41, 0x42]));
  no('x.txt', '%PDF-1.4\n1 0 obj\n');
  no('x.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from([0x41, 0, 0, 0, 0x42, 0])]));
  no('x.txt', Buffer.from([0xff, 0xfe, 0x41])); // half a character
  // And a program's ending, whatever is in it.
  for (const name of ['setup.exe', 'A.DLL', 'x.lnk', 'p.jar']) no(name, 'hola');
});

/** A host with a team of two: the orchestrator's thread, and an executor working in another folder. */
function stand() {
  const dir = fs.mkdtempSync(path.join(os.homedir(), '.relevo-test-'));
  const h = Object.create(Host.prototype);
  const lead = { id: 'LEAD', projectPath: path.join(dir, 'project'), team: { id: 'X', role: 'orchestrator' } };
  const member = { id: 'EXEC', projectPath: path.join(dir, 'project'), team: { id: 'X', role: 'executor' }, worktree: { path: path.join(dir, 'wt') } };
  Object.assign(h, { config: { dataDir: path.join(dir, 'data') }, state: { settings: {} }, teams: { byId: () => ({}) }, projects: () => [] });
  return { dir, h, lead, member, end: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const b64 = (s) => Buffer.from(s).toString('base64');

test('a text file sent with a message is kept as plain data under a safe name, beside the thread\'s images', () => {
  const { dir, h, lead, end } = stand();
  try {
    assert.ok(HOST_FEATURES.includes('fileAttachments'));
    const { path: file } = h.saveTextUpload(lead, '../../C:\\x\\mi parche $(id);.patch', b64('diff\n'));
    assert.equal(path.dirname(file), path.join(dir, 'data', 'uploads', 'LEAD'));
    assert.match(path.basename(file), /^\d+-mi_parche_id_\.patch$/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'diff\n');
    if (process.platform !== 'win32') {
      const script = h.saveTextUpload(lead, 'run.sh', b64('#!/bin/sh\nexit 1\n')).path;
      assert.equal(fs.statSync(script).mode & 0o777, 0o600, 'a script is not made executable');
    }
    const [one, two] = [1, 2].map(() => h.saveTextUpload(lead, 'a.txt', b64('x')).path);
    assert.notEqual(one, two);
    assert.throws(() => h.saveTextUpload(lead, 'a.txt', ''), /está vacío o pasa de 10 MB/);
    assert.throws(() => h.saveTextUpload(lead, 'a.txt', Buffer.alloc((10 << 20) + 1, 97).toString('base64')), /está vacío o pasa de 10 MB/);
    assert.throws(() => h.saveTextUpload(lead, 'a.txt', Buffer.from([1, 0, 2]).toString('base64')), /Solo se pueden adjuntar ficheros de texto.*a\.txt/);
    // The images' way stays as it was.
    assert.throws(() => h.saveUpload(lead, 'a.txt', b64('x')), /Solo imágenes/);
    assert.match(h.saveUpload(lead, 'a.png', b64('png')).path, /-a\.png$/);
  } finally { end(); }
});

test('a member may read a file you sent the orchestrator by the path it is given; running it still goes through the guard', () => {
  const { h, lead, member, end } = stand();
  try {
    const { path: file } = h.saveTextUpload(lead, 'limpia.sh', b64('rm -rf x\n'));
    for (const t of [lead, member]) {
      const judge = (req) => checkRequest(req, { roots: h._guardRoots(t), cwd: t.worktree?.path ?? t.projectPath });
      assert.equal(judge({ toolName: 'Read', input: { file_path: file } }), null);
      assert.equal(judge({ toolName: 'Bash', input: { command: `cat "${file}"` } }), null);
      assert.ok(judge({ toolName: 'Bash', input: { command: `bash "${file}" && rm -rf src` } }), 'what it does besides is judged as ever');
    }
  } finally { end(); }
});
