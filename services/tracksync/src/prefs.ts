import type { Db } from './db.ts';
import { Stmts, tx } from './db.ts';
import { readingListWorkId } from './sync.ts';
import type { NtfyTarget } from '@ao3track/core';

export type Category = 'regular' | 'adult';
export interface WorkPref { notify: boolean; download: Category | null }
export interface WatchTarget {
  workid: number;
  users: { userid: number; notify: boolean; download: Category | null; ntfy: NtfyTarget | null }[];
}

/** Every work in a reading list notifies unless the user switched that work off. */
export const NOTIFY_DEFAULT = true;

const isCategory = (v: unknown): v is Category => v === 'regular' || v === 'adult';

/** Per-work "notify / auto-download" switches and each user's ntfy settings. */
export class PrefsStore {
  private s: Stmts;
  constructor(private readonly db: Db) { this.s = new Stmts(db); }

  /** Work ids in this user's reading list. */
  private listed(userid: number): Set<number> {
    const rows = this.s.get("SELECT path FROM reading_list WHERE userid = ? AND path LIKE '%/works/%'").all(userid) as { path: string }[];
    const out = new Set<number>();
    for (const { path } of rows) { const id = readingListWorkId(path); if (id) out.add(id); }
    return out;
  }

  private defaultNotify(inList: boolean) { return NOTIFY_DEFAULT && inList; }

  /**
   * Effective switches: every reading-list work (notify on unless switched off) plus every explicit row.
   * Opt-outs for works that have left the reading list say nothing any more and are left out.
   */
  all(userid: number): Record<string, WorkPref> {
    const rows = this.s.get('SELECT workid, notify, download FROM work_prefs WHERE userid = ?').all(userid) as { workid: number; notify: number; download: Category | null }[];
    const listed = this.listed(userid);
    const out: Record<string, WorkPref> = {};
    for (const id of listed) out[String(id)] = { notify: this.defaultNotify(true), download: null };
    for (const r of rows) {
      if (!listed.has(r.workid) && !r.notify && !r.download) continue;
      out[String(r.workid)] = { notify: !!r.notify, download: r.download };
    }
    return out;
  }

  /**
   * Partial update: only the fields given change. A row is kept only when it differs from the default
   * (so notify=0 on a reading-list work is an explicit, lasting opt-out) and removed when it equals it.
   */
  set(userid: number, ids: number[], patch: { notify?: boolean; download?: Category | null }): number {
    let n = 0;
    const listed = this.listed(userid);
    tx(this.db, () => {
      for (const id of ids) {
        if (!Number.isInteger(id) || id <= 0) continue;
        const cur = this.s.get('SELECT notify, download FROM work_prefs WHERE userid = ? AND workid = ?').get(userid, id) as { notify: number; download: Category | null } | undefined;
        const dflt = this.defaultNotify(listed.has(id));
        const notify = patch.notify !== undefined ? patch.notify : (cur ? !!cur.notify : dflt);
        const download = patch.download !== undefined ? patch.download : (cur?.download ?? null);
        if (notify === dflt && !download) this.s.get('DELETE FROM work_prefs WHERE userid = ? AND workid = ?').run(userid, id);
        else this.s.get('INSERT INTO work_prefs (userid, workid, notify, download) VALUES (?, ?, ?, ?) ON CONFLICT (userid, workid) DO UPDATE SET notify = excluded.notify, download = excluded.download').run(userid, id, notify ? 1 : 0, download);
        n++;
      }
    });
    return n;
  }

  static parsePatch(body: unknown): { patch: { notify?: boolean; download?: Category | null }; error?: string } {
    const b = (body ?? {}) as { notify?: unknown; download?: unknown };
    const patch: { notify?: boolean; download?: Category | null } = {};
    if (b.notify !== undefined) patch.notify = b.notify === true;
    if (b.download !== undefined) {
      if (b.download === null) patch.download = null;
      else if (isCategory(b.download)) patch.download = b.download;
      else return { patch, error: 'download must be "regular", "adult" or null' };
    }
    return { patch };
  }

  getNtfy(userid: number): { url: string; topic: string; token: string | null } | null {
    return (this.s.get('SELECT url, topic, token FROM user_ntfy WHERE userid = ?').get(userid) as { url: string; topic: string; token: string | null } | undefined) ?? null;
  }

  /** `token`: undefined keeps the stored one, null/'' removes it. */
  setNtfy(userid: number, v: { url: string; topic: string; token?: string | null }) {
    const token = v.token === undefined ? (this.getNtfy(userid)?.token ?? null) : (v.token || null);
    this.s.get('INSERT INTO user_ntfy (userid, url, topic, token) VALUES (?, ?, ?, ?) ON CONFLICT (userid) DO UPDATE SET url = excluded.url, topic = excluded.topic, token = excluded.token').run(userid, v.url, v.topic, token);
  }

  clearNtfy(userid: number) { this.s.get('DELETE FROM user_ntfy WHERE userid = ?').run(userid); }

  /** Everything the tracker needs: each watched work with who wants what (explicit switches plus reading-list defaults). */
  watchTargets(): WatchTarget[] {
    type Row = { userid: number; workid: number; notify: number; download: Category | null };
    const explicit = this.s.get('SELECT userid, workid, notify, download FROM work_prefs').all() as Row[];
    const ntfyRows = this.s.get('SELECT userid, url, topic, token FROM user_ntfy').all() as { userid: number; url: string; topic: string; token: string | null }[];
    const ntfy = new Map(ntfyRows.map((r) => [r.userid, r.url && r.topic ? { url: r.url, topic: r.topic, token: r.token } : null]));
    const out = new Map<number, WatchTarget>();
    const add = (userid: number, workid: number, notify: boolean, download: Category | null) => {
      if (!notify && !download) return;
      const t = out.get(workid) ?? { workid, users: [] };
      t.users.push({ userid, notify, download, ntfy: ntfy.get(userid) ?? null });
      out.set(workid, t);
    };
    const rowOf = new Map(explicit.map((r) => [`${r.userid}:${r.workid}`, r]));
    // Reading-list works (default notify) — with the user's explicit row, if any, deciding instead.
    const lists = this.s.get("SELECT userid, path FROM reading_list WHERE path LIKE '%/works/%'").all() as { userid: number; path: string }[];
    const seen = new Set<string>();
    for (const { userid, path } of lists) {
      const workid = readingListWorkId(path);
      if (!workid || seen.has(`${userid}:${workid}`)) continue;
      seen.add(`${userid}:${workid}`);
      const r = rowOf.get(`${userid}:${workid}`);
      add(userid, workid, r ? !!r.notify : this.defaultNotify(true), r?.download ?? null);
    }
    // Explicit rows for works that are not in the reading list (e.g. "Works tracked" only).
    for (const r of explicit) if (!seen.has(`${r.userid}:${r.workid}`)) add(r.userid, r.workid, !!r.notify, r.download);
    for (const t of out.values()) t.users.sort((a, b) => a.userid - b.userid);
    return [...out.values()].sort((a, b) => a.workid - b.workid);
  }
}
