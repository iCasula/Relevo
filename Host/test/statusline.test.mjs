import './spanish.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readableStatus, looksLikeCommand } from '../lib/statusline.mjs';

test('the Live Activity says what a command does in a few words, not its raw text', () => {
  const cases = [
    ["@'\nfrom pathlib import Path\nimport subprocess\n'@ | python -", 'Ejecutando un script de Python'],
    ["@'\nconsole.log(1)\n'@ | node", 'Ejecutando un script de Node'],
    ['python out/t2457-combined-stress/game/run.py --elf x.elf', 'Ejecutando run.py'],
    ['C:\\Python312\\python.exe -m pytest tests', 'Ejecutando pytest (Python)'],
    ['python -c "import sys; print(sys.version)"', 'Ejecutando un script de Python'],
    ['git push origin e1/t2472-semaphore-condvars', 'git push origin'],
    ["wsl -d Ubuntu -- bash -lc 'make -C build -j8'", 'Ejecutando make build (en WSL)'],
    ['Get-ChildItem -Recurse V:\\acme\\firmware\\out', 'Ejecutando Get-ChildItem out'],
    ['& "C:\\tools\\dev_ftp.exe" list /app/runs', 'Ejecutando dev_ftp list'],
    ['$ ls -la', 'Ejecutando ls'],
  ];
  for (const [cmd, want] of cases) assert.equal(readableStatus(cmd), want, cmd);
  // Words stay as they are.
  for (const said of ['Pensando…', 'Codex está trabajando…', 'Esperando tu aprobación…', 'Leyendo docs/PLAN-RENDIMIENTO.md']) {
    assert.equal(looksLikeCommand(said), false, said);
    assert.equal(readableStatus(said), said);
  }
  // A tool the agent says is a command, whatever it looks like.
  assert.equal(readableStatus('cmake --build build', true), 'Ejecutando cmake build');
});
