/**
 * PostgreSQL behind the same synchronous prepare/get/all/run calls as node:sqlite, so the stores don't change.
 * `pg` runs in a worker thread; the caller sleeps until the answer is in. That blocks the event loop for one
 * round trip per query, which is fine for a household server next to its database and not for much more.
 */
import { Worker, MessageChannel, receiveMessageOnPort, type MessagePort } from 'node:worker_threads';
import type { Db, Statement } from './sql.ts';

const TIMEOUT_MS = 30_000;

type Reply = { rows: Record<string, unknown>[]; changes: number } | { error: string };

/** The SQLite schema as PostgreSQL spells it. Queries themselves are written to run on both. */
export function toPgDdl(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, '')
    .replace(/PRAGMA [^;]*;/g, '')
    .replace(/INTEGER PRIMARY KEY AUTOINCREMENT/g, 'BIGSERIAL PRIMARY KEY')
    .replace(/TEXT([^,\n]*?) COLLATE NOCASE/g, 'public.CITEXT$1')
    .replace(/\bINTEGER\b/g, 'BIGINT')
    .replace(/\bBLOB\b/g, 'BYTEA')
    .replace(/\s*WITHOUT ROWID/g, '');
}

const numbered = (sql: string) => { let n = 0; return sql.replace(/\?/g, () => `$${++n}`); };

export class PgDatabase implements Db {
  readonly dialect = 'postgres';
  private worker: Worker;
  private port: MessagePort;
  private signal = new Int32Array(new SharedArrayBuffer(4));

  /** `schema` keeps the two services' tables apart (both have a `works`). */
  constructor(url: string, schema: string) {
    if (!/^[a-z0-9_]+$/.test(schema)) throw new Error(`bad schema name: ${schema}`);
    const { port1, port2 } = new MessageChannel();
    this.port = port1;
    const file = import.meta.url.endsWith('.ts') ? './pgworker.ts' : './pgworker.js';
    this.worker = new Worker(new URL(file, import.meta.url), { workerData: { url, schema, port: port2, signal: this.signal }, transferList: [port2] });
    this.worker.unref();
    this.port.unref();
    this.query('SELECT 1', []);   // fail at start-up, not at the first request
  }

  private query(sql: string, params: unknown[]) {
    Atomics.store(this.signal, 0, 0);
    this.port.postMessage({ sql, params });
    if (Atomics.wait(this.signal, 0, 0, TIMEOUT_MS) === 'timed-out') {
      void this.worker.terminate();
      throw new Error('PostgreSQL did not answer in 30 seconds');
    }
    const reply = receiveMessageOnPort(this.port)!.message as Reply;
    if ('error' in reply) throw new Error(`PostgreSQL: ${reply.error}`);
    return reply;
  }

  prepare(sql: string): Statement {
    const text = numbered(sql);
    return {
      get: (...p: unknown[]) => this.query(text, p).rows[0],
      all: (...p: unknown[]) => this.query(text, p).rows,
      run: (...p: unknown[]) => ({ changes: this.query(text, p).changes }),
      setReadBigInts: () => {},   // int8 already arrives as a number
    };
  }

  exec(sql: string) {
    const s = sql.trim();
    if (s === 'BEGIN IMMEDIATE') this.query('BEGIN', []);
    else this.query(toPgDdl(s), []);
  }

  close() {
    try { this.query('', []); } finally { void this.worker.terminate(); }
  }
}
