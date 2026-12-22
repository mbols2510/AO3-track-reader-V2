import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installScript, launchHelper, updatePaths } from '../apps/reader/src/main/installscript.ts';

// Runs on the Windows CI runner only: starts the helper exactly the way the reader does.
const skip = process.platform !== 'win32';

test('Windows: the update helper really starts, also from a folder with spaces and an apostrophe', { skip }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "up dater O'Brien "));
  const p = updatePaths(dir);
  const out = join(dir, 'ran.txt');
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  await launchHelper(`Set-Content -LiteralPath ${q(p.startedPath)} -Value 1\nSet-Content -LiteralPath ${q(out)} -Value done`, p);
  await new Promise((r) => setTimeout(r, 2000));
  assert.match(readFileSync(out, 'utf8'), /done/);
});

test('Windows: the real install script parses without errors', { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'upd-'));
  const p = updatePaths(dir);
  writeFileSync(p.scriptPath, `\uFEFF${installScript({ msiPath: join(dir, 'x.msi'), pid: 1, exePath: 'C:\\Program Files\\A B\\A.exe', ...p })}`);
  const errors = execFileSync('powershell.exe', ['-NoProfile', '-Command',
    `$e=$null; [System.Management.Automation.Language.Parser]::ParseFile('${p.scriptPath}', [ref]$null, [ref]$e) | Out-Null; $e | ForEach-Object { $_.Message }`]).toString();
  assert.equal(errors.trim(), '');
});
