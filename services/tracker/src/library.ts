import { mkdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';

export type Category = 'regular' | 'adult';
export const isCategory = (v: unknown): v is Category => v === 'regular' || v === 'adult';

/** A file or folder name that's safe on Linux, Windows and SMB shares, and short enough for ext4's 255 bytes. */
export function safeName(name: string, fallback: string, maxBytes = 150): string {
  let n = name
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[\s.]+|[\s.]+$/g, '');
  while (Buffer.byteLength(n) > maxBytes) n = n.slice(0, -1);
  n = n.trimEnd();
  return n || fallback;
}

export interface BookPlace { dir: string; file: string }

/**
 * Destination/<series, or the work's own title>/<title>.epub.
 * Works in a series are numbered ("02 - Title.epub") so they sort in reading order.
 */
export function bookPath(root: string, work: { workid: number; title: string; series?: { title: string; part: number | null } | null }): string {
  const title = safeName(work.title, `work-${work.workid}`);
  const folder = work.series ? safeName(work.series.title, `series-${work.workid}`) : title;
  const prefix = work.series && work.series.part != null ? `${String(work.series.part).padStart(2, '0')} - ` : '';
  const full = resolve(root, folder, `${prefix}${title}.epub`);
  if (!full.startsWith(resolve(root) + sep)) throw new Error('Refusing to write outside the library folder');
  return full;
}

/** Write a file atomically (readers such as Kavita never see a half-written book). */
export async function writeBook(path: string, data: Uint8Array): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.part`;
  await writeFile(tmp, data);
  await rename(tmp, path);
}

/** Remove a book an update replaced under another name (e.g. the title changed), and its folder if now empty. */
export async function removeOld(root: string, oldPath: string, newPath: string): Promise<void> {
  if (oldPath === newPath) return;
  const r = resolve(root);
  if (!resolve(oldPath).startsWith(r + sep)) return;
  await rm(oldPath, { force: true });
  await rmdir(dirname(oldPath)).catch(() => {}); // only succeeds when empty
}
