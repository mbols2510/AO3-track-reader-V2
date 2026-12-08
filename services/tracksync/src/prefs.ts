import type { Db } from './db.ts';
import { Stmts, tx } from './db.ts';
import type { NtfyTarget } from '@ao3track/core';

export type Category = 'regular' | 'adult';
export interface WorkPref { notify: boolean; download: Category | null }
export interface WatchTarget {
  workid: number;
  users: { userid: number; notify: boolean; download: Category | null; ntfy: NtfyTarget | null }[];
}

const isCategory = (v: unknown): v is Category => v === 'regular' || v === 'adult';

/** Per-work "notify / auto-download" switches and each user's ntfy settings. */
export class PrefsStore {
  private s: Stmts;
  constructor(private readonly db: Db) { this.s = new Stmts(db); }

  all(userid: number): Record<string, WorkPref> {
    const rows = this.s.get('SELECT workid, notify, download FROM work_prefs WHERE userid = ?').all(userid) as { workid: number; notify: number; download: Category | null }[];
    return Object.fromEntries(rows.map((r) => [String(r.workid), { notify: !!r.notify, download: r.download }]));
  }

  /** Partial update: only the fields given change. A row with both switches off is removed. */
  set(userid: number, ids: number[], patch: { notify?: boolean; download?: Category | null }): number {
    let n = 0;
    tx(this.db, () => {
      for (const id of ids) {
        if (!Number.isInteger(id) || id <= 0) continue;
        const cur = this.s.get('SELECT notify, download FROM work_prefs WHERE userid = ? AND workid = ?').get(userid, id) as { notify: number; download: Category | null } | undefined;
        const notify = patch.notify !== undefined ? (patch.notify ? 1 : 0) : (cur?.notify ?? 0);
        const download = patch.download !== undefined ? patch.download : (cur?.download ?? null);
        if (!notify && !download) this.s.get('DELETE FROM work_prefs WHERE userid = ? AND workid = ?').run(userid, id);
        else this.s.get('INSERT OR REPLACE INTO work_prefs (userid, workid, notify, download) VALUES (?, ?, ?, ?)').run(userid, id, notify, download);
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
    this.s.get('INSERT OR REPLACE INTO user_ntfy (userid, url, topic, token) VALUES (?, ?, ?, ?)').run(userid, v.url, v.topic, token);
  }

  clearNtfy(userid: number) { this.s.get('DELETE FROM user_ntfy WHERE userid = ?').run(userid); }

  /** Everything the tracker needs: each watched work with who wants what. */
  watchTargets(): WatchTarget[] {
    const rows = this.s.get(`
      SELECT p.workid, p.userid, p.notify, p.download, n.url, n.topic, n.token
      FROM work_prefs p LEFT JOIN user_ntfy n ON n.userid = p.userid
      WHERE p.notify = 1 OR p.download IS NOT NULL ORDER BY p.workid`).all() as { workid: number; userid: number; notify: number; download: Category | null; url: string | null; topic: string | null; token: string | null }[];
    const out = new Map<number, WatchTarget>();
    for (const r of rows) {
      const t = out.get(r.workid) ?? { workid: r.workid, users: [] };
      t.users.push({ userid: r.userid, notify: !!r.notify, download: r.download, ntfy: r.url && r.topic ? { url: r.url, topic: r.topic, token: r.token } : null });
      out.set(r.workid, t);
    }
    return [...out.values()];
  }
}
