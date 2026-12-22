/** What the stores need from a database: node:sqlite's shape, which PgDatabase mimics. */
export interface Statement {
  get(...params: any[]): any;
  all(...params: any[]): any[];
  run(...params: any[]): { changes: number | bigint };
  setReadBigInts(on: boolean): void;
}
export interface Db {
  prepare(sql: string): Statement;
  exec(sql: string): void;
  close(): void;
  readonly dialect?: 'postgres';
}
