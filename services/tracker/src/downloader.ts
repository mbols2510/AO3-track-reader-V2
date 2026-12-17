import type { FastifyBaseLogger } from 'fastify';
import { isIP } from 'node:net';
import type { WorkMeta, Priority } from '@ao3track/core';
import { htmlToEpub, type FetchedImage } from './epub/build.ts';
import { bookPath, removeOld, writeBook, type Category } from './library.ts';
import type { Gateway } from './gateway.ts';
import type { MetaCache } from './cache.ts';
import type { Config } from './config.ts';

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/** Authors can put any image URL in a work; don't let that reach into the server's own network. */
export function isPublicHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || !h.includes('.') && !isIP(h)) return false;
  if (isIP(h) === 4) {
    const [a, b] = h.split('.').map(Number) as [number, number];
    return !(a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127));
  }
  if (isIP(h) === 6) return !/^(::1?|fe[89ab]|f[cd])/i.test(h);
  return true;
}

export async function fetchImage(url: string, fetchImpl: typeof fetch = fetch): Promise<FetchedImage | null> {
  const u = new URL(url);
  if (!/^https?:$/.test(u.protocol) || !isPublicHost(u.hostname)) return null;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(15_000), headers: { 'User-Agent': 'Ao3Track/2.0 (self-hosted personal reading tracker)' }, redirect: 'follow' });
  if (!res.ok) return null;
  const type = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  if (!type.startsWith('image/')) return null;
  const len = Number(res.headers.get('content-length') ?? 0);
  if (len > MAX_IMAGE_BYTES) return null;
  const data = new Uint8Array(await res.arrayBuffer());
  return data.length > MAX_IMAGE_BYTES ? null : { data, type };
}

/**
 * Downloads a work's HTML from AO3 (queued behind every other AO3 request), converts it to an
 * EPUB with a generated cover and saves it into the category's library folder.
 */
export class Downloader {
  private chain: Promise<unknown> = Promise.resolve();
  private active = new Map<string, Promise<string>>();
  lastError: string | null = null;
  lastSaved: { workid: number; path: string; at: number } | null = null;
  total = 0;

  constructor(private gw: Gateway, private cache: MetaCache, private config: Config, private log: FastifyBaseLogger, private imageFetch: typeof fetch = fetch) {}

  enabled(category: Category) { return !!this.config.libraryDirs[category]; }

  /** One book at a time: conversion is CPU-heavy and AO3 is rate-limited anyway. Errors are recorded, not thrown (watcher use). */
  download(workid: number, category: Category, meta: WorkMeta, sig: string, priority: Priority = 'idle'): Promise<string | null> {
    if (this.active.has(`${workid}:${category}`)) return Promise.resolve(null);
    return this.save(workid, category, meta, sig, priority).catch((e) => {
      this.lastError = `${meta.title}: ${(e as Error).message}`;
      this.log.warn({ err: e, workid }, 'download failed');
      return null;
    });
  }

  /** Same, but throws on failure and joins a download of the same book that is already running (person-initiated saves). */
  save(workid: number, category: Category, meta: WorkMeta, sig: string, priority: Priority = 'high'): Promise<string> {
    const key = `${workid}:${category}`;
    const running = this.active.get(key);
    if (running) return running;
    const run = this.chain.then(() => this.run(workid, category, meta, sig, priority)).finally(() => this.active.delete(key));
    this.active.set(key, run);
    this.chain = run.catch(() => {});
    return run;
  }

  private async run(workid: number, category: Category, meta: WorkMeta, sig: string, priority: Priority): Promise<string> {
    const root = this.config.libraryDirs[category];
    if (!root) throw new Error(`No library folder is set for "${category}" (LIBRARY_DIR_${category.toUpperCase()})`);
    const html = await this.gw.downloadHtml(workid, priority);
    const book = await htmlToEpub(html, { workId: workid, series: meta.series[0] ? { title: meta.series[0].title, part: meta.series[0].part } : null, fetchImage: (u) => fetchImage(u, this.imageFetch).catch(() => null) });
    const path = bookPath(root, { workid, title: book.title || meta.title, series: book.series });
    await writeBook(path, book.epub);
    const prev = this.cache.getDownloaded(workid, category);
    if (prev) await removeOld(root, prev.path, path).catch(() => {});
    this.cache.setDownloaded(workid, category, sig, path);
    this.lastSaved = { workid, path, at: Date.now() };
    this.total++;
    this.log.info({ workid, path }, 'saved book');
    return path;
  }
}
