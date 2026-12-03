// The guard: ordinary work goes on by itself, what can't be undone waits for you.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkCommand, checkRequest, normalize } from '../lib/guard.mjs';

const W = { roots: ['V:\\masseffect\\me1-sw2', 'C:\\Users\\halco\\AppData\\Local\\RelevoHost\\data', 'C:\\Users\\halco\\AppData\\Local\\Temp'], cwd: 'V:\\masseffect\\me1-sw2', platform: 'win32' };
const U = { roots: ['/home/u/proj', '/tmp'], cwd: '/home/u/proj', platform: 'linux' };
const held = (cmd, ctx = W) => checkCommand(cmd, ctx)?.reason ?? null;

test('ordinary work goes on by itself', () => {
  for (const cmd of [
    "wsl.exe -d Ubuntu -- bash -lc 'cd /mnt/v/masseffect/me1-sw2; make -C runtime/host all'",
    'git status --short; git diff --check',
    'git add -A && git commit -m "wip" && git push origin master',
    "Get-Content -LiteralPath PROGRESS.md -Tail 25",
    'cmake --build build --config Release',
    'rm build/old.o',
    'Remove-Item out\\probe.txt',
    'Copy-Item C:\\Users\\halco\\Desktop\\token.txt V:\\masseffect\\me1-sw2\\.secrets\\token.txt',
    'cp /usr/lib/libfoo.so ./vendor/',
    'echo hola > /dev/null',
    'mkdir -p /mnt/v/masseffect/me1-sw2/out/run1',
    'python3 tools/check_nro.py out/lift.nro',
  ]) assert.equal(held(cmd), null, cmd);
  assert.equal(held('cp /usr/lib/libfoo.so ./vendor/', U), null);
});

test('recursive and mass deletions wait for you, inside the project too', () => {
  assert.match(held('rm -rf build'), /recursivo/);
  assert.match(held('sudo rm -r /mnt/v/masseffect'), /recursivo/);
  assert.match(held("find . -name '*.o' -delete"), /find -delete/);
  assert.match(held('Remove-Item -Recurse -Force out'), /Remove-Item -Recurse/);
  assert.match(held('del /s /q *.tmp'), /del \/s/);
  assert.match(held('rmdir /s /q dist'), /rmdir \/s/);
  assert.match(held("wsl.exe -d Ubuntu -- bash -lc 'cd /mnt/v/x; rm -rf out'"), /recursivo/);
  assert.match(held('powershell -Command "Remove-Item V:\\masseffect -Recurse"'), /Remove-Item -Recurse/);
  assert.match(held('python3 -c "import shutil; shutil.rmtree(\'out\')"'), /desde código/);
});

test('git commands that throw work away wait for you', () => {
  assert.match(held('git clean -fdx'), /git clean/);
  assert.match(held('git reset --hard HEAD~3'), /reset --hard/);
  assert.match(held('git checkout -- .'), /descarta/);
  assert.match(held('git push --force origin master'), /push --force/);
  assert.equal(held('git checkout -b nueva'), null);
});

test('deleting, moving or writing outside the project waits for you', () => {
  assert.match(held('Remove-Item I:\\recuvaV\\masseffect\\x.txt'), /fuera de la carpeta/);
  assert.match(held('rm /mnt/i/recuvaV/file.bin'), /fuera de la carpeta/);
  assert.match(held('Move-Item V:\\masseffect\\me1-sw2\\dist D:\\backup'), /fuera de la carpeta/);
  assert.match(held('echo x > C:\\Windows\\System32\\drivers\\etc\\hosts'), /fuera de la carpeta/);
  assert.match(held('Set-Content -Path D:\\notes.txt -Value hola'), /fuera de la carpeta/);
  assert.match(held('rm ../../otro/fichero'), /fuera de la carpeta/);
  assert.match(held('Remove-Item V:\\'), /raíz/);
  assert.match(held('rm $TARGET/file'), /variable/);
  assert.match(held('Remove-Item %OUT%\\x'), /variable/);
  assert.match(held('format D: /q'), /formateo/);
});

test('file tools and file changes outside the project wait for you', () => {
  assert.equal(checkRequest({ toolName: 'Write', input: { file_path: 'V:\\masseffect\\me1-sw2\\README.md' } }, W), null);
  assert.equal(checkRequest({ toolName: 'Edit', input: { file_path: 'src/a.c' } }, W), null);
  assert.match(checkRequest({ toolName: 'Write', input: { file_path: 'D:\\otra\\x.c' } }, W).reason, /fuera/);
  assert.match(checkRequest({ toolName: 'fileChange', grantRoot: 'C:\\' }, W).reason, /fuera/);
  assert.match(checkRequest({ toolName: 'Bash', input: { command: 'rm -rf node_modules' } }, U).reason, /recursivo/);
  assert.equal(checkRequest({ toolName: 'Bash', input: { command: 'npm test' } }, U), null);
});

test('paths are compared the same whichever way they are written', () => {
  assert.equal(normalize('/mnt/v/masseffect/me1-sw2/out', 'win32'), 'v:\\masseffect\\me1-sw2\\out');
  assert.equal(normalize('V:/MassEffect/me1-sw2/', 'win32'), 'v:\\masseffect\\me1-sw2');
});

test('what TORRE stopped by mistake goes on by itself', () => {
  const tw = { ...W, cwd: 'C:\\Users\\halco\\AppData\\Local\\RelevoHost\\data\\worktrees\\me1-sw2-f2c060' };
  for (const cmd of [
    // Git Bash writes drives as /v/…
    'cp /c/Users/halco/AppData/Local/RelevoHost/data/worktrees/me1-sw2-f2c060/tools/cap_compute_vsharp.py /v/masseffect/me1-sw2/tools/; cd /v/masseffect/me1-sw2; git add tools/cap_compute_vsharp.py',
    // A program run from outside the project, writing only through a redirect into it or into /tmp.
    "cd /v/masseffect/me1-sw2/runtime/switch && (wsl -d Ubuntu -- bash -lc 'cd /mnt/v/masseffect/me1-sw2/runtime/switch && /opt/devkitpro/devkitA64/bin/aarch64-none-elf-objdump -d runtime-lift.elf > /tmp/lift.dis 2>/dev/null; grep -c \"x18\" /tmp/lift.dis' > /tmp/dis_out.txt 2>&1 &) ; sed -n 1,60p source/lift_threads.c",
    "wsl.exe --distribution Ubuntu -- bash -lc 'cd /mnt/v/masseffect/me1-sw2/runtime/host; timeout 2s env ME1_ENTRY=0x80 qemu-aarch64-static -L /usr/aarch64-linux-gnu build/lift-host >/mnt/v/masseffect/me1-sw2/runtime/host/build/test-after.log 2>/mnt/v/masseffect/me1-sw2/runtime/host/build/test-after.err; echo rc=$?'",
    // A heredoc's text mentions paths: it's what goes into the file, not a command.
    "cd /v/masseffect/me1-sw2 && cat >> PROGRESS.md <<'EOF'\n### Notas\n- la captura se guardó en C:/Temp/ y se copió a D:\\backup > E:\\x\nEOF\ngit add PROGRESS.md",
    // robocopy's switches aren't paths; it writes its second argument.
    "robocopy C:\\Users\\halco\\Desktop\\dump V:\\masseffect\\me1-sw2\\dump /E /LOG:'V:\\masseffect\\me1-sw2\\copy.log'",
  ]) assert.equal(held(cmd, tw), null, cmd);
  assert.match(held('robocopy V:\\masseffect\\me1-sw2\\out D:\\backup /E', W), /fuera/);
  assert.match(held("cat > /etc/hosts <<'EOF'\n1.2.3.4 x\nEOF", U), /fuera/);
  assert.match(held("bash -lc 'objdump -d a.elf > /home/u/otro/x.txt'", U), /fuera/);
  assert.equal(normalize('/v/masseffect/me1-sw2', 'win32'), 'v:\\masseffect\\me1-sw2');
});

test('only what cannot be undone is critical: the rest can be approved by the orchestrator', () => {
  const crit = (cmd) => checkCommand(cmd, W)?.critical;
  assert.equal(crit('rm -rf build'), true);
  assert.equal(crit('git reset --hard'), true);
  assert.equal(crit('Remove-Item I:\\recuvaV\\x.txt'), true);
  assert.equal(crit('rm $TARGET/file'), true);
  assert.equal(crit('Remove-Item V:\\'), true);
  assert.equal(crit('format D: /q'), true);
  assert.equal(crit('Copy-Item out\\a.bin D:\\backup\\a.bin'), false);
  assert.equal(crit('Move-Item V:\\masseffect\\me1-sw2\\dist D:\\backup'), false);
  assert.equal(crit('echo x > D:\\notes.txt'), false);
  assert.equal(checkRequest({ toolName: 'Write', input: { file_path: 'D:\\otra\\x.c' } }, W).critical, undefined);
});

test('relative paths are judged from where the command\'s own cd left it', () => {
  // TORRE: «borra fuera de la carpeta del proyecto (../padfix8-build.log)», but it was out/padfix8-build.log.
  assert.equal(held("cd /v/masseffect/me1-sw2/out/scan; wsl -e bash -lc \"ps -ef | grep -c '[b]uild_padfix8'\"; rm -f ../padfix8-build.log; nohup wsl -e bash build_padfix8.sh >/dev/null 2>&1 & echo started"), null);
  assert.equal(held('cd out\\scan && Remove-Item ..\\old.log'), null);
  assert.equal(held('Set-Location -LiteralPath "V:\\masseffect\\me1-sw2\\out"; del ..\\notes.txt'), null);
  assert.equal(held('cd /mnt/v/masseffect/me1-sw2/out/scan && rm ../x.log'), null);
  // Still out of the project once you follow the cd.
  assert.match(held('cd /v/masseffect/me1-sw2/out && rm -f ../../other.log'), /borra fuera de la carpeta del proyecto/);
  assert.match(held('cd V:\\masseffect && rm notes.txt ..\\x.txt'), /fuera de la carpeta/);
  // A wrapper's cd stays inside it; a folder that can't be known keeps the one before.
  assert.match(held("bash -c 'cd /v/masseffect/me1-sw2/out/scan'; rm ../x.log"), /fuera de la carpeta/);
  assert.equal(held("bash -lc 'cd out/scan && rm ../x.log'"), null);
  assert.match(held('cd $BUILD; rm ../x.log'), /fuera de la carpeta/);
  assert.equal(held('cd /home/u/proj/a/b && rm ../c.txt', U), null);
  assert.match(held('cd /home/u/proj && rm ../c.txt', U), /fuera de la carpeta/);
});

test('only disks and a forced push are yours alone; other deletions can go to the orchestrator', () => {
  const only = (cmd) => checkCommand(cmd, W)?.userOnly ?? false;
  assert.equal(only('rm -rf build'), false);
  assert.equal(only('git reset --hard HEAD~1'), false);
  assert.equal(only('Remove-Item -Recurse C:\\otro'), false);
  assert.equal(only('format D:'), true);
  assert.equal(only('git push --force origin master'), true);
  assert.equal(only('rm -rf V:\\'), true);
});

test("a team's work folders: writing there goes on; deleting one whole, or /, is only yours", async () => {
  const { workDir } = await import('../lib/guard.mjs');
  const T = { ...W, roots: [...W.roots, '/home/icasula'] };
  assert.equal(held('wsl -e bash -lc "python3 x.py > /home/icasula/e4/out.log 2>&1"', T), null);
  assert.match(held('wsl -e bash -lc "python3 x.py > /home/otro/out.log 2>&1"', T), /fuera de la carpeta/);
  assert.match(held('wsl -e bash -lc "cd /home/icasula/e4 && rm -rf build"', T), /^borrado recursivo \(rm -r\)$/);
  for (const cmd of ['wsl -e rm -rf /home/icasula', 'wsl -e rm -rf /home', 'Remove-Item -Recurse V:\\masseffect\\me1-sw2', 'bash -c "rm -rf /"']) {
    assert.equal(checkCommand(cmd, T)?.userOnly, true, cmd);
  }
  for (const ok of ['/home/icasula', '/mnt/v/masseffect/x', 'V:\\masseffect']) assert.equal(workDir(ok), ok);
  for (const bad of ['/', '/home', '/mnt/v', 'V:\\', '~/x', 'build', '/home/icasula/../..']) assert.equal(workDir(bad), null, bad);
});

test('--force-with-lease of its own work branch goes to the orchestrator; plain force, main or integration only to you', () => {
  const lease = checkCommand('wsl -e bash -lc "cd /home/icasula/e4 && git commit --amend --no-edit && git push --force-with-lease origin e4/t8b && git status --short"', W);
  assert.equal(lease.reason, 'git push --force-with-lease a una rama de trabajo');
  assert.equal(lease.userOnly, undefined);
  for (const cmd of ['git push --force-with-lease origin integration/me1', 'git push --force-with-lease origin main', 'git push --force-with-lease', 'git push --force origin e4/x', 'git push -f origin e4/x', 'git push --force-with-lease origin +e4/x']) {
    assert.equal(checkCommand(cmd, W)?.userOnly, true, cmd);
  }
});

test("a push is judged by its own arguments: a later statement's «-f» on the line isn't a forced push", () => {
  // What stopped an executor for hours: Codex on Windows wraps the lines in powershell -Command "…" with \" inside,
  // and after a plain push came PowerShell's format operator.
  const tail = `git add scripts/t1841/close.py; git commit -m \\"T1841 bind witnesses\\"; git push origin entrega/t1841-packed-asm; git ls-remote origin refs/heads/entrega/t1841-packed-asm; git status --short; Get-PSDrive C,V | ForEach-Object { '{0} free_bytes={1}' -f "'$_.Name,$_.Free }'`;
  const wrap = (lines) => `"C:\\\\WINDOWS\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe" -Command "@'\nfrom pathlib import Path\np=Path('scripts/t1841/close.py');s=p.read_text();s=s.replace(\\"'a']\\",\\"'a','b']\\")\np.write_bytes(s.encode())\n'@ | python -\n${lines}`;
  assert.equal(held(wrap(tail)), null);
  assert.equal(held("git push origin e4/x; Get-PSDrive C | ForEach-Object { '{0}' -f $_.Free }"), null);
  assert.equal(held('git push origin e4/x && git tag -f v1'), null);
  assert.equal(held('git push -u origin e4/x --follow-tags'), null);
  // A forced one in the same shape still waits for you.
  assert.match(held(wrap(tail.replace('git push origin entrega', 'git push --force origin entrega'))), /push --force/);
  for (const cmd of ['git status; git push -f origin e4/x; git log -1', 'git push origin e4/x --force', 'git push -uf origin e4/x', 'git push origin +e4/x', 'git push --force-if-includes origin e4/x', 'git push origin "e4/x" --force | tee log.txt']) {
    assert.equal(checkCommand(cmd, W)?.userOnly, true, cmd);
  }
});

test('a report that quotes «git push --force» pushes nothing; a script that can start a process is judged as before', () => {
  const report = (body) => `@'\nimport json,pathlib\n${body}\npathlib.Path('out/report.json').write_text(json.dumps(r))\n'@ | python -`;
  assert.equal(held(report("r=dict(conclusion='el guard la etiqueta git push --force, pero el comando contiene git push origin entrega/x sin force')")), null);
  assert.equal(held("@'\nPara reescribir la rama: git push --force origin e4/x\n'@ | Set-Content docs/notas.md"), null);
  assert.match(held(report("import subprocess\n# luego: git push --force origin e4/x\nr={}")), /push --force/);
  assert.match(held("@'\ngit push --force origin e4/x\n'@ | Set-Content scripts/publica.ps1"), /push --force/);
  assert.match(held("@'\ngit push --force origin e4/x\n'@ | powershell -"), /push --force/);
});

test('quoted text is no redirect: a perl substitution with «<algorithm>/#include» writes nothing at /#include', () => {
  assert.equal(held(`wsl -e bash -lc "cd /tmp/x; perl -0pi -e 's/#include <algorithm>/#include <new>/' scripts/x.py; git diff --stat"`), null);
  assert.match(held('echo hola > "C:\\Users\\x\\a.txt"'), /fuera de la carpeta/);
});

test("a script that starts a process and names «out/<label>/manifest.json» in a string writes nothing at /manifest.json (T2657's receipt)", () => {
  // As Ejecutor 4 sent it: its quotes paired with the here-string's «@'» and the placeholder read as «> /manifest…».
  const receipt = `@'
import json,subprocess,datetime,shutil
from pathlib import Path
O=Path('out/t2657');W='out/wt-e4-fixed';commit=subprocess.check_output(['git','-C',W,'rev-parse','HEAD'],text=True).strip()
j=dict(task='T2657',extract_command_template='python '+W+'/scripts/t2657/extract.py out/t2657/collection/<label>/manifest.sha256.json out/t2657/<label>-analysis.json',free_bytes={d:shutil.disk_usage(d+':/').free for d in ['C','V']})
(O/'prepared-receipt.json').write_text(json.dumps(j,indent=2)+'\\n')
'@ | python -`;
  assert.equal(held(receipt), null);
  assert.equal(held('python tools/extract.py out/<label>/manifest.json'), null);
  assert.equal(held("@'\nimport subprocess\n# it's the template\nt='python run.py out/<label>/m.json'\n'@ | python -"), null);
  // What it hands to a shell is still read: a write outside, a deletion of a disk, a forced push.
  assert.match(held("@'\nimport subprocess\nsubprocess.run('echo x > C:/Users/x/a.txt', shell=True)\n'@ | python -"), /fuera de la carpeta del proyecto \(C:\/Users\/x\/a\.txt\)/);
  assert.equal(checkCommand("@'\nimport subprocess\nsubprocess.run('rm -rf /mnt/v', shell=True)\n'@ | python -", W)?.userOnly, true);
  assert.match(held('echo hola >/manifest.json'), /fuera de la carpeta/);
});

test("the user's mailbox to the orchestrator: an agent may read it, not write in it", async () => {
  const { checkRequest } = await import('../lib/guard.mjs');
  const roots = ['/p'];
  assert.equal(checkRequest({ toolName: 'Write', input: { file_path: '/p/.relevo/al-orquestador/nota.md' } }, { roots, cwd: '/p', platform: 'linux' })?.mailbox, true);
  assert.equal(checkRequest({ toolName: 'Bash', input: { command: "printf 'T96 E3: coordinad QEMU' > /p/.relevo/al-orquestador/e3.txt" } }, { roots, cwd: '/p', platform: 'linux' })?.mailbox, true);
  assert.equal(checkRequest({ toolName: 'Bash', input: { command: 'ls /p/.relevo/al-orquestador' } }, { roots, cwd: '/p', platform: 'linux' }), null);
  assert.equal(checkRequest({ toolName: 'Write', input: { file_path: '/p/docs/x.md' } }, { roots, cwd: '/p', platform: 'linux' }), null);
});

test("a WSL distro's files seen from Windows count as its Linux paths (a team's workDirs /home/x)", () => {
  const ctx = { ...W, roots: [...W.roots, '/home/icasula'] };
  const req = (toolName, file_path) => checkRequest({ toolName, input: { file_path } }, ctx);
  assert.equal(req('Write', '\\\\wsl.localhost\\Ubuntu\\home\\icasula\\e1-t257\\a.c'), null);
  assert.equal(req('Edit', '\\\\wsl$\\Ubuntu\\home\\icasula\\x.py'), null);
  assert.match(req('Write', '\\\\wsl.localhost\\Ubuntu\\etc\\passwd').reason, /^escribe fuera/);
  assert.match(req('Read', '\\\\wsl.localhost\\Ubuntu\\etc\\hosts').reason, /^lee fuera/);
  assert.notEqual(normalize('\\\\wsl.localhost\\Ubuntu', 'win32'), '');
});

test('a report that only names disk tools goes on; anything that could run them still waits for you', () => {
  const disk = (cmd, ctx = W) => { const v = checkCommand(cmd, ctx); return v?.reason.startsWith('formateo de disco') ? (v.userOnly ? 'you' : 'lead') : v ? `other: ${v.reason}` : null; };
  const report = [
    'from pathlib import Path',
    "L=['Propuesta, sin ejecutar: PowerShell elevado; diskpart.exe con create vdisk file=\"V:\\\\wsl-build\\\\me1-build.vhdx\"',",
    " 'Primera vez exclusivamente: wsl -d Ubuntu -u root -- mkfs.ext4 -L me1-build $buildDevice; nunca repetir mkfs',",
    " 'No usar Format-Volume ni Clear-Disk; format D: queda fuera']",
    "Path('out/disk-policy/inventory.txt').write_text('\\n'.join(L), encoding='utf-8')",
  ].join('\n');
  // What stopped a researcher three times in ten minutes: writing the inventory it was asked for.
  assert.equal(disk(`@'\n${report}\n'@ | python -`), null);
  assert.equal(disk(`@'\n${report}\n'@ | python3 -`), null);
  assert.equal(disk(`@'\n${report}\n'@ | py -3 -`), null);
  assert.equal(disk(`@'\n${report}\n'@ | wsl -d Ubuntu -- python3 -`), null);
  assert.equal(disk(`@'\nwsl -d Ubuntu -u root -- mkfs.ext4 -L me1-build $dev\n'@ | Set-Content out\\disk-policy\\commands.txt`), null);
  // …and what comes after it on the line is still judged.
  assert.equal(disk(`@'\n${report}\n'@ | python -\ndiskpart /s out\\t973\\compact.diskpart.txt`), 'you');

  // A script that can start a process is more than text.
  for (const launcher of ['import subprocess', 'import os; os.system("x")', 'from os import system', 'import ctypes', "exec(open('x').read())", "getattr(os, 'sys' + 'tem')('x')"]) {
    assert.equal(disk(`@'\n${launcher}\n${report}\n'@ | python -`), 'you', launcher);
  }
  // Anywhere else the text goes, it is judged word by word, as before.
  assert.equal(disk(`@'\n${report}\n'@ | powershell -Command -`), 'you');
  assert.equal(disk(`@'\n${report}\n'@ | python - | Invoke-Expression`), 'you');
  assert.equal(disk(`@'\n${report}\n'@ | python tools\\run.py`), 'you');
  assert.equal(disk(`@'\n${report}\n'@ | wsl -d Ubuntu -- bash`), 'you');
  assert.equal(disk(`$s = @'\n${report}\n'@`), 'you');
  assert.equal(disk(`@"\n${report}\n"@ | python -`), 'you', 'an expandable here-string runs its $( )');
  assert.equal(disk(`@'\nselect disk 1\nclean\n'@ | diskpart`), 'you');
  assert.equal(disk(`@'\nmkfs.ext4 /dev/sdc\n'@ | Set-Content out\\make-disk.sh`), 'you', 'a script file is not a report');

  // The tools themselves, however they are reached.
  for (const cmd of [
    'mkfs.ext4 /dev/sdb', 'sudo mkfs.ext4 -L x /dev/sdc', 'wsl -d Ubuntu -u root -- mkfs.ext4 -L me1-build /dev/sdc',
    "wsl.exe -d Ubuntu -- bash -lc 'mkfs.ext4 /dev/sdc'", 'diskpart /s out\\t973\\compact.diskpart.txt', 'format D: /q',
    'cmd /c format D: /q', 'Get-Disk 1 | Clear-Disk -RemoveData', 'Format-Volume -DriveLetter D', 'Start-Process diskpart -Verb RunAs',
  ]) assert.equal(disk(cmd), 'you', cmd);
});

test('code run by an interpreter is judged as code: quoted tool names, heredocs fed to a shell or to Python', () => {
  const why = (cmd, ctx = U) => { const v = checkCommand(cmd, ctx); return v ? `${v.reason}${v.userOnly ? ' [you]' : ''}` : null; };
  // The gap: the tool inside quotes, where the word-by-word rule doesn't look.
  assert.equal(why(`python3 -c "import subprocess; subprocess.run(['mkfs.ext4','/dev/sdb'])"`), 'formateo de disco [you]');
  assert.equal(why(`node -e "require('child_process').execSync('diskpart /s x.txt')"`, W), 'formateo de disco [you]');
  assert.equal(why("python3 - <<'EOF'\nimport subprocess\nsubprocess.run(['mkfs.ext4', '-L', 'x', dev])\nEOF"), 'formateo de disco [you]');
  assert.equal(why(`@'\nimport os\nos.system("diskpart /s make.txt")\n'@ | python -`, W), 'formateo de disco [you]');
  assert.equal(why(`@"\nimport subprocess\nsubprocess.run(['Format-Volume'])\n"@ | python -`, W), 'formateo de disco [you]');
  // Code that can't start a process only mentions it.
  assert.equal(why(`python3 -c "print('mkfs.ext4 /dev/sdb')"`), null);
  assert.equal(why("python3 - <<'EOF'\nprint('formatear con mkfs.ext4 y diskpart')\nEOF"), null);
  // A heredoc into a file is still text, whatever it says.
  assert.equal(why("cat >> notes.md <<'EOF'\nUsa subprocess y mkfs.ext4 con cuidado; rm -rf nunca\nEOF"), null);
  // Fed to a shell, its lines are commands.
  assert.equal(why("bash -s <<'EOF'\nmkfs.ext4 /dev/sdb\nEOF"), 'formateo de disco [you]');
  assert.match(why("wsl -d Ubuntu -- bash <<'EOF'\ncd /tmp\nrm -rf build\nEOF", W), /recursivo/);
  assert.equal(why("bash <<'EOF'\necho hola\nmake -C runtime all\nEOF"), null);
  // Fed to Python, a recursive deletion is seen too (the orchestrator decides it, like any other).
  assert.equal(why("python3 - <<'EOF'\nimport shutil\nshutil.rmtree('out/old')\nEOF"), 'borrado recursivo desde código');
  assert.equal(why("python3 - <<'EOF'\nfrom pathlib import Path\nPath('out/x.txt').write_text('hola')\nEOF"), null);
});


test("Python fed a here-string is code: a «'/'» in it is a string, so deleting a temp folder goes to the orchestrator", () => {
  // What reached the user on 2-dic: a cleanup of /tmp/me1-build/t2004 read as «a disk's root (/)» because of
  // name.replace('/','-') a few lines above.
  const cleanup = [
    'import pathlib,shutil,json',
    "w=pathlib.Path('/tmp/me1-build/t2004');o=pathlib.Path('/mnt/v/masseffect/me1-sw2/out/t2004')",
    "for name in ['bank/backend.cpp','worker/worker.cpp']:shutil.copy2(w/name,o/(name.replace('/','-')))",
    'shutil.rmtree(w)',
  ].join('\n');
  for (const sink of ['| wsl -d Ubuntu -- python3 -; python scripts/t2004/publish.py; git add scripts/t2004', '| python -', '| py -3 -']) {
    const v = checkCommand(`@'\n${cleanup}\n'@ ${sink}`, W);
    assert.equal(v?.reason, 'borrado recursivo desde código', sink);
    assert.equal(v.critical, true);
    assert.equal(v.userOnly, undefined, `${sink}: the orchestrator decides it`);
  }
  // Naming a root in the code it deletes is still only yours.
  for (const root of ["shutil.rmtree('/')", "shutil.rmtree(pathlib.Path('/'))", "shutil.rmtree('/mnt/v')", "shutil.rmtree(r'V:\\\\')", "shutil.rmtree('C:/')"]) {
    assert.equal(checkCommand(`@'\nimport shutil,pathlib\n${root}\n'@ | python -`, W)?.userOnly, true, root);
  }
  // What comes after the code on the line is still read, and the worst of the two counts.
  assert.equal(checkCommand(`@'\n${cleanup}\n'@ | python -; git push --force origin master`, W)?.userOnly, true);
  assert.equal(checkCommand(`@'\n${cleanup}\n'@ | python -; Remove-Item -Recurse V:\\`, W)?.userOnly, true);
  // Code that can start processes may run commands of its own: those are read word by word, as before.
  assert.equal(checkCommand(`@'\nimport subprocess\nsubprocess.run('rm -rf /', shell=True)\n'@ | python -`, W)?.userOnly, true);
  // Not code fed to an interpreter: as before.
  assert.equal(checkCommand(`@'\n${cleanup}\n'@ | python tools\\run.py`, W)?.userOnly, true, 'a script of its own reads the text as data');
  assert.equal(checkCommand(`@'\n${cleanup}\n'@ | python - | Invoke-Expression`, W)?.userOnly, true);
  // A heredoc to Python that deletes, followed by a root deletion: the root one is not missed any more.
  assert.equal(checkCommand(`python3 - <<'EOF'\nimport shutil\nshutil.rmtree('/home/u/proj/build')\nEOF\nrm -rf /`, U)?.userOnly, true);
  assert.equal(checkCommand(`python3 - <<'EOF'\nimport shutil\nshutil.rmtree('/home/u/proj/build')\nEOF`, U)?.reason, 'borrado recursivo desde código');
});

test('deleting inside /tmp is allowed by itself; /tmp itself, a wildcard right under it, «..» or a variable are not', () => {
  for (const cmd of [
    'rm -rf /tmp/me1-build/t2004',
    'wsl -d Ubuntu -- rm -rf /tmp/me1-build/t2004 /tmp/me1-build/t2005',
    "wsl -d Ubuntu -- bash -lc 'rm -rf /tmp/me1-build/t2004'",
    'rm -rf /tmp/me1-build/*.o',
    "@'\nimport shutil\nshutil.rmtree('/tmp/me1-build/t2004')\n'@ | wsl -d Ubuntu -- python3 -",
    "python3 - <<'EOF'\nimport shutil,pathlib\nshutil.rmtree(pathlib.Path('/tmp/me1-build/x'))\nEOF",
  ]) assert.equal(checkCommand(cmd, W), null, cmd);
  assert.equal(checkCommand('rm -rf /tmp/me1-build/t2004', U), null);
  // Not all of it in /tmp, or not known before it runs: as before (the orchestrator decides).
  for (const cmd of ['rm -rf /tmp', 'rm -rf /tmp/*', 'rm -rf /tmp/../home/icasula/x', 'rm -rf /tmp/me1-build build', 'rm -rf $TMPDIR/x', 'rm -rf /tmp/x /home/icasula/e2', 'find /tmp/x -delete']) {
    assert.ok(checkCommand(cmd, U)?.critical, cmd);
  }
  // Code: only when every deletion names a temp folder; a variable may hold anything.
  assert.equal(checkCommand("@'\nimport shutil\nw='/tmp/x'\nshutil.rmtree(w)\n'@ | python -", W)?.reason, 'borrado recursivo desde código');
  assert.equal(checkCommand("@'\nimport shutil\nshutil.rmtree('/tmp/x')\nshutil.rmtree('/home/icasula/y')\n'@ | python -", W)?.reason, 'borrado recursivo desde código');
});

test('code that archives its temp folders and deletes them in a loop over a list it spells out is allowed, also as python -c', () => {
  // As E3 sent it (T2350): archive two /tmp folders of its own, then delete them, from a one-liner through WSL.
  const real = `wsl -d Ubuntu -- python3 -c "from pathlib import Path;import tarfile,shutil,json; roots=[Path('/tmp/me1-build/t2350-bank').resolve(),Path('/tmp/me1-build/t2350-observer').resolve()];assert all(str(p) in ['/tmp/me1-build/t2350-bank','/tmp/me1-build/t2350-observer'] for p in roots); o=Path('/mnt/v/masseffect/me1-sw2/out/t2350-call-observers'); rows=[]
with tarfile.open(o/'bank-artifacts.tar.gz','w:gz') as t:
 for p in roots:
  fs=[x for x in p.rglob('*') if x.is_file()];rows.append(dict(path=str(p),files=len(fs),bytes=sum(x.stat().st_size for x in fs)));t.add(p,arcname=p.name)
(o/'temp-retirement.json').write_text(json.dumps(rows,indent=2))
for p in roots:shutil.rmtree(p)
print(rows)"
wsl -d Ubuntu -- df -h /`;
  assert.equal(checkCommand(real, W), null);
  for (const cmd of [
    `python3 -c "import shutil; shutil.rmtree('/tmp/x')"`,
    `python3 -c "import shutil\nfor d in ['/tmp/a', '/tmp/b']: shutil.rmtree(d)"`,
    "python3 - <<'EOF'\nimport shutil\nroots=['/tmp/a','/tmp/b']\nfor d in roots: shutil.rmtree(d)\nEOF",
  ]) assert.equal(checkCommand(cmd, U), null, cmd);
  // Anything the list or the variable could become, or a list not all in /tmp: the orchestrator decides, as before.
  for (const cmd of [
    `python3 -c "import shutil\nfor d in ['/tmp/a', '/home/x']: shutil.rmtree(d)"`,
    `python3 -c "import shutil\nfor d in ['/tmp/a']:\n d+='/../../home'\n shutil.rmtree(d)"`,
    `python3 -c "import shutil\nr=['/tmp/a']\nr.append('/home')\nfor d in r: shutil.rmtree(d)"`,
    `python3 -c "import shutil\nr=['/tmp/a']\nr+=['/home']\nfor d in r: shutil.rmtree(d)"`,
    `python3 -c "import shutil\nr=['/tmp/a']\nr[0]='/home'\nfor d in r: shutil.rmtree(d)"`,
    `python3 -c "import shutil\nfor d in ['/tmp/a']: pass\nfor d in ['/home']: shutil.rmtree(d)"`,
    `python3 -c "import shutil\nfor d in ['/tmp/a'+x]: shutil.rmtree(d)"`,
    `python3 -c "import shutil\nfor d in ['/tmp']: shutil.rmtree(d)"`,
    `python3 -c "import shutil,subprocess\nfor d in ['/tmp/a']: shutil.rmtree(d)"`,
    `python3 -c "import shutil,sys\nd=sys.argv[1]\nshutil.rmtree(d)"`,
  ]) assert.match(checkCommand(cmd, U)?.reason ?? '', /^borrado recursivo desde código/, cmd);
  // What comes after it on the line is still read.
  assert.ok(checkCommand(`python3 -c "import shutil; shutil.rmtree('/tmp/x')"; rm -rf /home/x`, U)?.critical);
  assert.equal(checkCommand(`python3 -c "import shutil; shutil.rmtree('/')"`, U)?.userOnly, true);
});
