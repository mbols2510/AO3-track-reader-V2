import { spawn } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
/**
 * The small PowerShell helper that installs an update for "Install now" (#10).
 *
 * Why the old helper could hang with a "please close the application" prompt and then do nothing:
 *  - It only *waited* for the reader's processes (and silently gave up after 30-60 s). Any
 *    ArchiveTrackReader.exe still alive (Electron's GPU/renderer/utility helpers share the exe, and
 *    views of a BaseWindow are not torn down by app.quit() alone) made Windows Installer's
 *    Restart Manager show its "files in use - close the application" dialog, which /passive does
 *    NOT suppress. That dialog belongs to the elevated installer, so it can sit behind other windows
 *    and msiexec -Wait never returned: no install, and no relaunch either.
 *  - $ErrorActionPreference = 'SilentlyContinue' in a hidden window swallowed every failure, and no
 *    log of the helper itself existed, so nobody could tell what had happened.
 *  - msiexec was started from a non-elevated process for a per-machine MSI; if the elevation was
 *    lost or the prompt dismissed nothing reported it.
 *
 * Now the helper: waits briefly for a clean exit, then force-kills whatever is left
 * (taskkill /F /T), runs msiexec elevated (UAC is shown explicitly) with the Restart Manager and
 * reboots disabled, checks the exit code, writes a transcript, the msi log and a one-line result
 * file the reader shows on its next start, and always starts the reader again.
 */
export interface InstallScriptOptions {
  msiPath: string;
  pid: number;
  exePath: string;
  /** Transcript of this helper. */
  logPath: string;
  /** Verbose Windows Installer log. */
  msiLogPath: string;
  /** One line: "ok", "cancelled" or "failed <code>"; read and deleted by the reader at its next start. */
  resultPath: string;
  /** Written by the helper as its first action; the reader only closes once it sees this. */
  startedPath: string;
  /** Written by the reader when it gave up waiting: a helper that starts late must then do nothing. */
  cancelPath: string;
}

/** Where the helper writes in a given temp folder. */
export function updatePaths(tempDir: string, sep = '\\') {
  const j = (n: string) => `${tempDir.replace(/[\\/]+$/, '')}${sep}${n}`;
  return { cancelPath: j('ArchiveTrackReader-update.cancel'), scriptPath: j('ArchiveTrackReader-update.ps1'), startedPath: j('ArchiveTrackReader-update.started'), logPath: j('ArchiveTrackReader-update.log'), msiLogPath: j('ArchiveTrackReader-update-msi.log'), resultPath: j('ArchiveTrackReader-update.result') };
}

/** Quote for a single-quoted PowerShell string. */
const q = (s: string) => `'${s.replace(/'/g, "''")}'`;

export function installScript(o: InstallScriptOptions): string {
  const name = o.exePath.split(/[\\/]/).pop()!;
  const base = name.replace(/\.exe$/i, '');
  const msiArgs = [
    '/i', `"${o.msiPath}"`,
    '/passive', '/norestart',
    // Never ask the user to close applications or reboot: we have already ended every reader process.
    'MSIRESTARTMANAGERCONTROL=Disable', 'REBOOT=ReallySuppress',
    '/l*v', `"${o.msiLogPath}"`,
  ];
  return [
    "$ErrorActionPreference = 'Continue'",
    `try { Set-Content -LiteralPath ${q(o.startedPath)} -Value $PID -Encoding ASCII } catch {}`,
    `if (Test-Path -LiteralPath ${q(o.cancelPath)}) { exit }`,
    `try { Start-Transcript -LiteralPath ${q(o.logPath)} -Append | Out-Null } catch {}`,
    `$result = 'failed unknown'`,
    'try {',
    `  $Host.UI.RawUI.WindowTitle = 'Archive Track Reader - installing update'`,
    `  Write-Host "Updater started $(Get-Date -Format o)"`,
    // This window stays visible on purpose: a UAC prompt raised from a hidden background process is not given
    // the foreground and can sit unseen as a flashing taskbar button. A visible window also shows what is happening.
    `  Write-Host 'Archive Track Reader is updating. Click Yes on the Windows permission prompt when it appears.'`,
    // 1. Let the reader exit by itself, briefly...
    `  Wait-Process -Id ${Math.trunc(o.pid)} -Timeout 20 -ErrorAction SilentlyContinue`,
    `  Get-Process -Name ${q(base)} -ErrorAction SilentlyContinue | Wait-Process -Timeout 5 -ErrorAction SilentlyContinue`,
    // 2. ...then end every leftover reader process, children included.
    `  & taskkill.exe /F /T /IM ${q(name)} 2>&1 | Write-Host`,
    '  Start-Sleep -Seconds 1',
    `  $left = @(Get-Process -Name ${q(base)} -ErrorAction SilentlyContinue)`,
    '  Write-Host "Reader processes still running: $($left.Count)"',
    // 3. Install, elevated so Windows shows the UAC prompt itself.
    '  $code = -1',
    '  try {',
    `    $p = Start-Process -FilePath 'msiexec.exe' -Verb RunAs -ArgumentList @(${msiArgs.map(q).join(', ')}) -Wait -PassThru`,
    '    $code = $p.ExitCode',
    '  } catch {',
    '    Write-Host "msiexec could not be started: $($_.Exception.Message)"',
    // 1223 = ERROR_CANCELLED: the user declined the UAC prompt.
    '    if ($_.Exception.NativeErrorCode -eq 1223 -or $_.Exception.Message -match "cancel") { $code = 1223 }',
    '  }',
    '  Write-Host "msiexec exit code: $code"',
    "  if ($code -eq 0 -or $code -eq 3010) { $result = 'ok' }",
    "  elseif ($code -eq 1602 -or $code -eq 1223) { $result = 'cancelled' }",
    '  else { $result = "failed $code" }',
    '} catch {',
    '  Write-Host "Updater error: $($_.Exception.Message)"',
    "  $result = 'failed script'",
    '} finally {',
    `  try { Set-Content -LiteralPath ${q(o.resultPath)} -Value $result -Encoding ASCII } catch {}`,
    // Always reopen the reader: the new version after a good install, the old one otherwise.
    `  if (Test-Path -LiteralPath ${q(o.exePath)}) { Start-Process -FilePath ${q(o.exePath)} -WorkingDirectory ${q(o.exePath.replace(/[\\/][^\\/]*$/, ''))} }`,
    '  Write-Host "Updater finished: $result"',
    '  try { Stop-Transcript | Out-Null } catch {}',
    '}',
  ].join('\n');
}

/**
 * How to start the helper. PowerShell spawned directly and detached gets no console on Windows and quits
 * before running a line (the reader closed and nothing else happened, not even a log). `start` gives it a
 * console of its own, independent of the reader. The script goes in a file: cmd.exe limits command length.
 */
export function launchCommand(scriptPath: string) {
  return {
    file: 'cmd.exe',
    args: ['/d', '/s', '/c', `"start "Archive Track Reader update" powershell.exe -NoProfile -ExecutionPolicy Bypass -File "${scriptPath}""`],
    options: { detached: true, stdio: 'ignore' as const, windowsVerbatimArguments: true },
  };
}

/** Writes and starts the helper; resolves once it is running, rejects if it never reports in. */
export async function launchHelper(script: string, paths: { scriptPath: string; startedPath: string; cancelPath: string }, timeoutMs = 30_000): Promise<void> {
  rmSync(paths.startedPath, { force: true });
  rmSync(paths.cancelPath, { force: true });
  writeFileSync(paths.scriptPath, `\uFEFF${script}`, 'utf8'); // the BOM makes Windows PowerShell read non-ASCII paths correctly
  const c = launchCommand(paths.scriptPath);
  const child = spawn(c.file, c.args, c.options);
  let failure: Error | null = null;
  child.once('error', (e) => { failure = e; });
  child.unref();
  for (const until = Date.now() + timeoutMs; Date.now() < until; await new Promise((r) => setTimeout(r, 200))) {
    if (failure) throw failure;
    if (existsSync(paths.startedPath)) return;
  }
  writeFileSync(paths.cancelPath, 'gave up');
  throw new Error(`The helper did not start within ${Math.round(timeoutMs / 1000)} seconds (blocked by antivirus or a PowerShell policy?).`);
}

export type UpdateOutcome = { kind: 'ok' | 'cancelled' | 'failed'; code?: string };

/** Parses the helper's result file ("ok", "cancelled", "failed 1603"). */
export function parseUpdateResult(text: string): UpdateOutcome | null {
  const t = text.replace(/^﻿/, '').trim().toLowerCase();
  if (t === 'ok') return { kind: 'ok' };
  if (t === 'cancelled') return { kind: 'cancelled' };
  const m = t.match(/^failed(?:\s+(\S+))?$/);
  return m ? { kind: 'failed', code: m[1] } : null;
}
