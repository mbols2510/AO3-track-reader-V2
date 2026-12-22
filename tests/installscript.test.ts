import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installScript, launchCommand, parseUpdateResult, updatePaths } from '../apps/reader/src/main/installscript.ts';

const o = {
  msiPath: "C:\\Users\\O'Brien\\AppData\\Local\\Temp\\ArchiveTrackReader-2.2.1-x64.msi",
  pid: 4242,
  exePath: 'C:\\Program Files\\Archive Track Reader\\ArchiveTrackReader.exe',
  logPath: "C:\\Users\\O'Brien\\AppData\\Local\\Temp\\ArchiveTrackReader-update.log",
  msiLogPath: "C:\\Users\\O'Brien\\AppData\\Local\\Temp\\ArchiveTrackReader-update-msi.log",
  resultPath: "C:\\Users\\O'Brien\\AppData\\Local\\Temp\\ArchiveTrackReader-update.result",
  startedPath: "C:\\Users\\O'Brien\\AppData\\Local\\Temp\\ArchiveTrackReader-update.started",
  cancelPath: "C:\\Users\\O'Brien\\AppData\\Local\\Temp\\ArchiveTrackReader-update.cancel",
};

test('update helper ends every reader process, installs elevated, then always reopens the reader (#10)', () => {
  const lines = installScript(o).split('\n');
  const at = (re: RegExp) => lines.findIndex((l) => re.test(l));
  const transcript = at(/Start-Transcript/);
  const waitPid = at(/Wait-Process -Id 4242\b/);
  const kill = at(/taskkill\.exe \/F \/T \/IM 'ArchiveTrackReader\.exe'/);
  const install = at(/Start-Process -FilePath 'msiexec\.exe'/);
  const reopen = at(/Start-Process -FilePath 'C:\\Program Files\\Archive Track Reader\\ArchiveTrackReader\.exe'/);
  assert.ok(transcript >= 0 && waitPid > transcript && kill > waitPid && install > kill && reopen > install, installScript(o));
  assert.match(lines[install], /-Verb RunAs/);
  assert.match(lines[install], /-Wait -PassThru/);
  assert.match(lines[install], /'\/passive', '\/norestart'/);
  assert.match(lines[install], /'MSIRESTARTMANAGERCONTROL=Disable', 'REBOOT=ReallySuppress'/);
  // Reopen is in a finally block so it runs after success, cancel and failure alike.
  assert.ok(lines.findIndex((l) => /^\} finally \{/.test(l)) < reopen);
  assert.doesNotMatch(installScript(o), /SilentlyContinue'\s*$/m, 'must not blanket-silence errors');
});

test('update helper maps msiexec exit codes', () => {
  const s = installScript(o);
  assert.match(s, /\$code -eq 0 -or \$code -eq 3010\) \{ \$result = 'ok' \}/);
  assert.match(s, /\$code -eq 1602 -or \$code -eq 1223\) \{ \$result = 'cancelled' \}/);
  assert.match(s, /failed \$code/);
  assert.ok(s.includes(`Set-Content -LiteralPath 'C:\\Users\\O''Brien\\AppData\\Local\\Temp\\ArchiveTrackReader-update.result'`));
});

test('update helper quotes paths with spaces and apostrophes safely', () => {
  const s = installScript(o);
  assert.ok(s.includes(`'"C:\\Users\\O''Brien\\AppData\\Local\\Temp\\ArchiveTrackReader-2.2.1-x64.msi"'`), s);
  assert.ok(s.includes(`'"C:\\Users\\O''Brien\\AppData\\Local\\Temp\\ArchiveTrackReader-update-msi.log"'`), s);
});

test('update helper reports in first, and is started in a console of its own', () => {
  const lines = installScript(o).split('\n');
  assert.ok(lines.findIndex((l) => l.includes('update.started')) < lines.findIndex((l) => l.includes('Start-Transcript')));
  assert.ok(lines.findIndex((l) => l.includes('update.cancel')) < lines.findIndex((l) => l.includes('taskkill')), 'a late helper stops before touching the reader');
  const c = launchCommand('C:\\Temp dir\\x.ps1');
  assert.equal(c.file, 'cmd.exe');
  assert.match(c.args.at(-1)!, /^"start "[^"]+" powershell\.exe .*-File "C:\\Temp dir\\x\.ps1""$/);
});

test('result file parsing and paths', () => {
  assert.deepEqual(parseUpdateResult('ok\r\n'), { kind: 'ok' });
  assert.deepEqual(parseUpdateResult('\uFEFFcancelled'), { kind: 'cancelled' });
  assert.deepEqual(parseUpdateResult('failed 1603\n'), { kind: 'failed', code: '1603' });
  assert.equal(parseUpdateResult('garbage'), null);
  assert.equal(updatePaths('C:\\T\\').resultPath, 'C:\\T\\ArchiveTrackReader-update.result');
});
