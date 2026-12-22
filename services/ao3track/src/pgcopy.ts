/**
 * Moving rows between the two database kinds. Backups are always SQLite files, so the same
 * zip restores into either one; the same copy brings an existing install over to PostgreSQL.
 */
import { existsSync } from 'node:fs';
import { openDb, tx } from '../../tracksync/src/db.ts';
import { MetaCache } from '../../tracker/src/cache.ts';
import type { Db } from '../../tracksync/src/sql.ts';

// Parents before children (foreign keys).
export const SYNC_TABLES = ['meta', 'users', 'tokens', 'works', 'deleted_works', 'reading_list', 'list_filters', 'work_prefs', 'user_ntfy', 'series_seen', 'error_reports'];
export const TRACKER_TABLES = ['works', 'series', 'kv', 'watch_notified', 'watch_downloaded'];
const SERIAL = ['users', 'tokens', 'reading_list', 'list_filters', 'error_reports'];

const MAX = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * SQLite lets any value sit in an INTEGER column (old data has absurd numbers, the apps clamp them when reading);
 * PostgreSQL doesn't. Read them all as bigint and hold integer columns to what JavaScript can carry.
 */
function readAll(src: Db, table: string): Record<string, unknown>[] {
  const select = src.prepare(`SELECT * FROM ${table}`);
  if (src.dialect === 'postgres') return select.all() as Record<string, unknown>[];
  select.setReadBigInts(true);
  const ints = (src.prepare(`PRAGMA table_info(${table})`).all() as { name: string; type: string }[]).filter((c) => c.type === 'INTEGER').map((c) => c.name);
  return (select.all() as Record<string, unknown>[]).map((row) => {
    const out = { ...row };
    for (const [k, v] of Object.entries(out)) if (typeof v === 'bigint') out[k] = Number(v > MAX ? MAX : v < -MAX ? -MAX : v);
    for (const k of ints) if (out[k] !== null && !Number.isSafeInteger(out[k])) {
      const n = Math.trunc(Number(out[k]));
      out[k] = Number.isNaN(n) ? 0 : Math.max(Number(-MAX), Math.min(Number(MAX), n));
    }
    return out;
  });
}

/** Replaces the contents of `tables` in `dst` with those of `src`, all or nothing. */
export function copyTables(src: Db, dst: Db, tables: string[]): number {
  let rows = 0;
  tx(dst, () => {
    for (const t of [...tables].reverse()) dst.prepare(`DELETE FROM ${t}`).run();
    for (const t of tables) {
      const all = readAll(src, t);
      if (!all.length) continue;
      const cols = Object.keys(all[0]!);
      const one = `(${cols.map(() => '?').join(',')})`;
      for (let i = 0; i < all.length; i += 200) {
        const chunk = all.slice(i, i + 200);
        dst.prepare(`INSERT INTO ${t} (${cols.join(',')}) VALUES ${chunk.map(() => one).join(',')}`).run(...chunk.flatMap((r) => cols.map((c) => r[c] as never)));
      }
      rows += all.length;
    }
    // Copied ids were given explicitly: move PostgreSQL's counters past them.
    if (dst.dialect === 'postgres') for (const t of tables.filter((n) => SERIAL.includes(n))) {
      dst.prepare(`SELECT setval(pg_get_serial_sequence('${t}', 'id'), COALESCE(MAX(id), 0) + 1, false) FROM ${t}`).get();
    }
  });
  return rows;
}

/**
 * PostgreSQL only. Fills it from the SQLite files when it has no accounts yet (first start after switching).
 * After a restore, `restored` names the files just put in place; only those are loaded, replacing what is there
 * (the others are stale copies from before the switch).
 */
export function importSqliteFiles(url: string, paths: { syncDb: string; trackerDb: string }, restored: string[] | null = null): number {
  const sync = openDb(paths.syncDb, url);
  try {
    if (!restored && Number((sync.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number }).n) > 0) return 0;
    const wanted = (file: string, path: string) => (restored ? restored.includes(file) : true) && existsSync(path);
    let rows = 0;
    // Tracker first: the accounts are what marks the first import as done.
    if (wanted('tracker.db', paths.trackerDb)) {
      const from = new MetaCache(paths.trackerDb, ''), to = new MetaCache(paths.trackerDb, url);
      try { rows += copyTables(from.db, to.db, TRACKER_TABLES); } finally { from.close(); to.close(); }
    }
    if (wanted('tracksync.db', paths.syncDb)) {
      const from = openDb(paths.syncDb, '');
      try { rows += copyTables(from, sync, SYNC_TABLES); } finally { from.close(); }
    }
    return rows;
  } finally {
    sync.close();
  }
}

/** Writes a PostgreSQL store out as a SQLite file (for backups). */
export function exportToSqlite(src: Db, dest: string, kind: 'sync' | 'tracker') {
  if (kind === 'sync') {
    const db = openDb(dest, '');
    try { copyTables(src, db, SYNC_TABLES); db.exec('PRAGMA journal_mode = DELETE'); } finally { db.close(); }
  } else {
    const cache = new MetaCache(dest, '');
    try { copyTables(src, cache.db, TRACKER_TABLES); cache.db.exec('PRAGMA journal_mode = DELETE'); } finally { cache.close(); }
  }
}
