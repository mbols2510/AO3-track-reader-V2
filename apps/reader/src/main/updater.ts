import { app, dialog, shell, type BaseWindow } from 'electron';
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isNewerVersion as isNewer } from '@ao3track/core';
import type { Prefs } from './state.ts';
import { installScript, launchHelper, parseUpdateResult, updatePaths } from './installscript.ts';
import { downloadVerified, DamagedDownload } from './download.ts';

export interface UpdateInfo { configured: boolean; error?: string | null; version?: string; name?: string; notes?: string; url?: string; files?: { name: string; size: number; sha256?: string }[] }
export type CheckResult =
  | { state: 'no-tracker' | 'not-configured' | 'up-to-date' | 'skipped' | 'later' | 'installing' | 'opened' }
  | { state: 'error'; error: string };


/** Plain-text summary of Markdown release notes for the dialog. */
const summary = (md = '') => md.replace(/\r/g, '').split('\n')
  .filter((l) => /^\s*[-*] /.test(l)).slice(0, 6)
  .map((l) => `• ${l.replace(/^\s*[-*] /, '').replace(/\*\*|`|\[([^\]]+)\]\([^)]+\)/g, (_m, t) => t ?? '').replace(/ \(#\d+\)/g, '').split('. ')[0]}`)
  .join('\n');

/**
 * Asks the user's tracker whether a newer reader exists (the tracker can see the private
 * GitHub repo) and offers to install it. Installing downloads the MSI through the tracker
 * and runs it; the MSI upgrades in place and keeps all data.
 */
export async function checkForUpdate(win: BaseWindow, prefs: () => Prefs, save: () => void, opts: { manual: boolean; toast: (t: string) => void; /** Ends the whole app for good (no hidden window, no lingering process). */ exit: () => void }): Promise<CheckResult> {
  const base = prefs().trackerUrl.trim().replace(/\/+$/, '');
  if (!base) return { state: 'no-tracker' };
  const key = prefs().trackerKey.trim();
  const headers: Record<string, string> = key ? { 'X-Api-Key': key } : {};
  let info: UpdateInfo;
  try {
    const r = await fetch(`${base}/api/app-update${opts.manual ? '?force=1' : ''}`, { headers, signal: AbortSignal.timeout(20_000) });
    if (r.status === 404) return { state: 'not-configured' }; // tracker older than 2.2
    if (!r.ok) return { state: 'error', error: `Tracker returned HTTP ${r.status}` };
    info = (await r.json()) as UpdateInfo;
  } catch (e) { return { state: 'error', error: (e as Error).message }; }
  if (!info.configured) return { state: 'not-configured' };
  if (!info.version) return { state: 'error', error: info.error || 'No release found' };
  const current = app.getVersion();
  if (!isNewer(info.version, current)) return { state: 'up-to-date' };
  if (!opts.manual && prefs().skipUpdateVersion === info.version) return { state: 'skipped' };

  const msi = info.files?.find((f) => /\.msi$/i.test(f.name) && /x64/i.test(f.name)) ?? info.files?.find((f) => /\.msi$/i.test(f.name));
  // The MSIX (Store-style) install can't be upgraded by the MSI; send those users to the release page.
  const canInstall = process.platform === 'win32' && !process.windowsStore && !!msi;
  const notes = summary(info.notes);
  const { response } = await dialog.showMessageBox(win as Electron.BaseWindow, {
    type: 'info',
    title: 'Update available',
    message: `Archive Track Reader ${info.version} is available`,
    detail: `You have ${current}.${notes ? `\n\nWhat's new:\n${notes}` : ''}\n\n${canInstall ? 'The reader closes while the update installs (Windows asks for permission once; choose Yes) and opens again when it has finished. Your reading positions and settings are kept.' : 'Open the release page to download it.'}`,
    buttons: [canInstall ? 'Install now' : 'Open release page', 'Later', 'Skip this version'],
    defaultId: 0, cancelId: 1, noLink: true,
  });
  if (response === 1) return { state: 'later' };
  if (response === 2) { prefs().skipUpdateVersion = info.version; save(); return { state: 'skipped' }; }
  if (!canInstall) { if (info.url) void shell.openExternal(info.url); return { state: 'opened' }; }

  opts.toast(`Downloading ${info.version}…`);
  const file = join(app.getPath('temp'), msi!.name);
  try {
    const r = await fetch(`${base}/api/app-update/download/${encodeURIComponent(msi!.name)}`, { headers });
    // Never hand Windows Installer a damaged file: check size and checksum first.
    await downloadVerified(r, file, { size: msi!.size, sha256: msi!.sha256 });
  } catch (e) {
    const damaged = e instanceof DamagedDownload;
    const { response: open } = await dialog.showMessageBox(win as Electron.BaseWindow, {
      type: 'error', title: 'Update failed',
      message: damaged ? "The update didn't download correctly" : "Couldn't download the update",
      detail: `${(e as Error).message}\n\nNothing was installed and the reader is unchanged. Try again later, or download the installer from the release page.`,
      buttons: info.url ? ['Open release page', 'Close'] : ['Close'], defaultId: 0, cancelId: info.url ? 1 : 0, noLink: true,
    });
    if (info.url && open === 0) void shell.openExternal(info.url);
    return { state: 'error', error: (e as Error).message };
  }
  // A (visible, so the UAC prompt gets the foreground) helper ends every reader process (a running exe can't be replaced, #10), runs the MSI
  // elevated with a progress bar only, then starts the reader again. The MSI's fixed upgrade
  // code replaces the current version in place.
  const paths = updatePaths(app.getPath('temp'), '\\');
  try { unlinkSync(paths.resultPath); } catch { /* none */ }
  const script = installScript({ msiPath: file, pid: process.pid, exePath: process.execPath, ...paths });
  try {
    // A log exists from this moment on, whatever happens to the helper.
    writeFileSync(paths.logPath, `${new Date().toISOString()} reader ${current}: starting update helper for ${info.version}\n`);
    await launchHelper(script, paths);
  } catch (e) {
    const message = (e as Error).message;
    try { appendFileSync(paths.logPath, `${new Date().toISOString()} ${message}\n`); } catch { /* temp not writable */ }
    await dialog.showMessageBox(win as Electron.BaseWindow, { type: 'error', title: 'Update failed', message: "Couldn't start the installer helper", detail: `${message}\n\nNothing was installed and the reader is unchanged. You can run the installer yourself:\n${file}`, buttons: ['Close'], noLink: true });
    return { state: 'error', error: message };
  }
  opts.toast('Closing to install the update… accept the Windows permission prompt; the reader reopens when it is done.');
  // Give the toast a moment to be read, then really exit (app.quit() can leave helper processes behind).
  setTimeout(() => opts.exit(), 1500);
  return { state: 'installing' };
}

/**
 * After an update attempt the helper leaves a one-line result. If it didn't end well, say so and
 * point at the log, since the helper runs hidden and the user otherwise sees nothing.
 */
export function reportPreviousUpdate(win: BaseWindow): void {
  const p = updatePaths(app.getPath('temp'), '\\');
  if (!existsSync(p.resultPath)) return;
  let outcome;
  try { outcome = parseUpdateResult(readFileSync(p.resultPath, 'utf8')); } catch { return; }
  try { unlinkSync(p.resultPath); } catch { /* ignore */ }
  if (!outcome || outcome.kind === 'ok') return;
  void dialog.showMessageBox(win as Electron.BaseWindow, {
    type: 'warning', title: 'Update not installed',
    message: outcome.kind === 'cancelled' ? 'The update was cancelled' : `The update couldn't be installed${outcome.code ? ` (code ${outcome.code})` : ''}`,
    detail: `You're still on version ${app.getVersion()}. You can try again from Settings.\n\nDetails are in:\n${p.logPath}\n${p.msiLogPath}`,
    buttons: ['Show log', 'Close'], defaultId: 1, cancelId: 1, noLink: true,
  }).then((r) => { if (r.response === 0) shell.showItemInFolder(p.logPath); });
}
