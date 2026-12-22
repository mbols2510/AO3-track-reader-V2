// Runs inside the worker thread of PgDatabase: one connection, one query at a time.
import { workerData, type MessagePort } from 'node:worker_threads';
import pg from 'pg';

const { url, schema, port, signal } = workerData as { url: string; schema: string; port: MessagePort; signal: Int32Array };
pg.types.setTypeParser(20, Number);      // int8: ids, counts and millisecond timestamps
pg.types.setTypeParser(1700, Number);    // numeric

let client: pg.Client | null = null;
let inTx = false, lostInTx = false;

function drop(c: pg.Client) {
  if (client !== c) return;
  client = null;
  if (inTx) lostInTx = true;
  c.end().catch(() => {});
}

// Three short tries (the server may still be starting), well inside the caller's 30 seconds.
async function connect() {
  for (let attempt = 1; ; attempt++) {
    const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 4000, query_timeout: 25_000 });
    c.on('error', () => drop(c));
    c.on('end', () => drop(c));
    try {
      await c.connect();
      await c.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
      await c.query('CREATE EXTENSION IF NOT EXISTS citext SCHEMA public').catch(() => {});
      await c.query(`SET search_path TO ${schema}, public`);
      client = c;
      return;
    } catch (e) {
      c.end().catch(() => {});
      if (attempt >= 3) throw e;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}

port.on('message', async ({ sql, params }: { sql: string; params: unknown[] }) => {
  let reply: unknown;
  try {
    if (!sql) { await client?.end(); client = null; reply = { rows: [], changes: 0 }; }
    else {
      // After a lost connection nothing may run outside the transaction that just vanished.
      if (lostInTx && sql !== 'ROLLBACK') throw new Error('connection lost during a transaction');
      if (sql === 'ROLLBACK' && lostInTx) { lostInTx = inTx = false; reply = { rows: [], changes: 0 }; }
      else {
        if (!client) await connect();
        const r = await client!.query(sql, params.map((p) => (p instanceof Uint8Array ? Buffer.from(p) : p)));
        const first = /^\s*(\w+)/.exec(sql)?.[1]?.toUpperCase();
        if (first === 'BEGIN') inTx = true;
        if (first === 'COMMIT' || first === 'ROLLBACK') inTx = false;
        const result = Array.isArray(r) ? r[r.length - 1] : r;
        reply = { rows: (result?.rows ?? []).map((row: Record<string, unknown>) => ({ ...row })), changes: result?.rowCount ?? 0 };
      }
    }
  } catch (e) {
    // A query that never got an answer leaves the connection unusable.
    if (client && /timeout/i.test((e as Error).message)) drop(client);
    reply = { error: (e as Error).message };
  }
  port.postMessage(reply);
  Atomics.store(signal, 0, 1);
  Atomics.notify(signal, 0);
});
