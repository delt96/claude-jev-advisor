import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { powerShellExe } from '../src/rm/powershell.js';

const aliasDir = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps') : '';
const aliasPresent = (() => {
  try {
    return aliasDir !== '' && fs.lstatSync(path.join(aliasDir, 'pwsh.exe')).isSymbolicLink();
  } catch {
    return false;
  }
})();

test('a pwsh.exe file on PATH is chosen, and powershell.exe when there is none', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pwsh-'));
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'none-'));
  fs.writeFileSync(path.join(dir, 'pwsh.exe'), '');
  assert.equal(powerShellExe({ PATH: [empty, dir].join(path.delimiter) }), path.join(dir, 'pwsh.exe'));
  assert.equal(powerShellExe({ PATH: empty }), 'powershell.exe');
  assert.equal(powerShellExe({}), 'powershell.exe');
});

test('the pwsh.exe app execution alias of the MSIX package is chosen', { skip: !aliasPresent && 'no pwsh.exe app execution alias on this machine' }, () => {
  assert.equal(powerShellExe({ PATH: aliasDir }), path.join(aliasDir, 'pwsh.exe'));
});
