/**
 * Copies My Expenses data from the old SQLite file into an empty PostgreSQL database, checks it,
 * and commits only when every table matches. Run once, when moving a server off SQLite:
 *
 *   DATABASE_URL=postgres://... node scripts/sqlite-to-postgres.ts /data/app.db [--dry-run]
 *
 * It runs the app's migrations first, refuses a database that already has rows, copies every
 * table in foreign-key order inside one transaction, then compares row counts, money totals and
 * every value. Any difference rolls the whole copy back. The SQLite file is only read: the script
 * works on a copy of it (with its -wal and -shm files), so a read-only mount is fine.
 */
import { copyFileSync, existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';

/** One connection (not a pool): the copy is a single transaction. pg.Client and PGlite both fit. */
export type Queryable = {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
};

export type TableReport = {
  name: string;
  sqliteRows: number;
  postgresRows: number;
  /** Money columns (`*_sen`, `*_micro_usd`): [SQLite sum, PostgreSQL sum]. */
  totals: Record<string, [number, number]>;
  /** Rows whose values differ after the copy (0 when the table matches). */
  differentRows: number;
  ok: boolean;
};

export type ImportReport = { tables: TableReport[]; ok: boolean };

export class ImportMismatchError extends Error {
  readonly report: ImportReport;
  constructor(report: ImportReport) {
    const bad = report.tables.filter((t) => !t.ok).map((t) => t.name);
    super(`The copy does not match in: ${bad.join(', ')}. Nothing was saved in PostgreSQL.`);
    this.name = 'ImportMismatchError';
    this.report = report;
  }
}

type Column = { name: string; type: string; identity: boolean };
type Row = Record<string, unknown>;

const ident = (name: string) => `"${name.replaceAll('"', '""')}"`;
const isMoney = (column: string) => column.endsWith('_sen') || column.endsWith('_micro_usd');
const NUMERIC_TYPES = new Set(['smallint', 'integer', 'bigint', 'numeric', 'real', 'double precision']);

async function postgresColumns(pg: Queryable): Promise<Map<string, Column[]>> {
  const { rows } = await pg.query(
    `select c.table_name, c.column_name, c.data_type, c.is_identity
       from information_schema.columns c
       join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
      where c.table_schema = 'public' and t.table_type = 'BASE TABLE'
      order by c.table_name, c.ordinal_position`,
  );
  const tables = new Map<string, Column[]>();
  for (const r of rows) {
    const list = tables.get(String(r.table_name)) ?? [];
    list.push({ name: String(r.column_name), type: String(r.data_type), identity: r.is_identity === 'YES' });
    tables.set(String(r.table_name), list);
  }
  return tables;
}

/** Parents before children; tables with no foreign keys between them keep alphabetical order. */
async function foreignKeyOrder(pg: Queryable, tables: string[]): Promise<string[]> {
  const { rows } = await pg.query(
    `select child.relname as child, parent.relname as parent
       from pg_constraint c
       join pg_class child on child.oid = c.conrelid
       join pg_class parent on parent.oid = c.confrelid
      where c.contype = 'f' and c.connamespace = 'public'::regnamespace`,
  );
  const parents = new Map(tables.map((t) => [t, new Set<string>()]));
  for (const r of rows) {
    if (r.child !== r.parent) parents.get(String(r.child))?.add(String(r.parent));
  }
  const order: string[] = [];
  const remaining = new Set([...tables].sort());
  while (remaining.size > 0) {
    const ready = [...remaining].filter((t) => [...parents.get(t)!].every((p) => !remaining.has(p)));
    if (ready.length === 0) throw new Error(`Foreign keys form a cycle among: ${[...remaining].join(', ')}`);
    for (const t of ready) {
      order.push(t);
      remaining.delete(t);
    }
  }
  return order;
}

function sqliteTables(sqlite: DatabaseSync): Map<string, string[]> {
  const names = sqlite
    .prepare(`select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name <> '__drizzle_migrations'`)
    .all()
    .map((r) => String(r.name));
  return new Map(
    names.map((name) => [name, sqlite.prepare(`pragma table_info(${ident(name)})`).all().map((c) => String(c.name))]),
  );
}

/** A SQLite value in the shape the PostgreSQL column takes. */
function toPostgres(value: unknown, type: string): unknown {
  if (value === null || value === undefined) return null;
  if (type === 'boolean') return Number(value) !== 0;
  if (type.startsWith('timestamp')) return new Date(Number(value));
  if (typeof value === 'bigint') return value.toString();
  return value;
}

/** A PostgreSQL value back in the shape SQLite stores, so the two sides compare directly. */
function asStored(value: unknown, type: string): unknown {
  if (value === null || value === undefined) return null;
  if (type === 'boolean') return value ? 1 : 0;
  if (value instanceof Date) return value.getTime();
  if (NUMERIC_TYPES.has(type)) return Number(value);
  return value;
}

const rowKey = (row: Row, columns: string[]) => JSON.stringify(columns.map((c) => row[c] ?? null));

async function insertRows(pg: Queryable, table: string, columns: Column[], rows: Row[]): Promise<void> {
  // 18 columns at most, so 500 rows stay far under PostgreSQL's 65535 parameters.
  for (let start = 0; start < rows.length; start += 500) {
    const batch = rows.slice(start, start + 500);
    const params: unknown[] = [];
    const tuples = batch.map((row) => {
      const slots = columns.map((c) => {
        params.push(toPostgres(row[c.name], c.type));
        return `$${params.length}`;
      });
      return `(${slots.join(', ')})`;
    });
    const list = columns.map((c) => ident(c.name)).join(', ');
    await pg.query(`insert into ${ident(table)} (${list}) values ${tuples.join(', ')}`, params);
  }
}

async function checkTable(pg: Queryable, sqlite: DatabaseSync, table: string, columns: Column[]): Promise<TableReport> {
  const names = columns.map((c) => c.name);
  const sqliteRows = sqlite.prepare(`select * from ${ident(table)}`).all() as Row[];
  const { rows: pgRaw } = await pg.query(`select ${names.map(ident).join(', ')} from ${ident(table)}`);
  const pgRows = pgRaw.map((r) => Object.fromEntries(columns.map((c) => [c.name, asStored(r[c.name], c.type)])));

  const totals: Record<string, [number, number]> = {};
  for (const c of columns.filter((c) => isMoney(c.name))) {
    const before = sqlite.prepare(`select coalesce(sum(${ident(c.name)}), 0) as s from ${ident(table)}`).get() as Row;
    const { rows } = await pg.query(`select coalesce(sum(${ident(c.name)}), 0) as s from ${ident(table)}`);
    totals[c.name] = [Number(before.s), Number(rows[0].s)];
  }

  // Every row, value by value: the two sides as sorted lists of rows.
  const left = sqliteRows.map((r) => rowKey(r, names)).sort();
  const right = pgRows.map((r) => rowKey(r, names)).sort();
  const unmatched = new Map<string, number>();
  for (const k of left) unmatched.set(k, (unmatched.get(k) ?? 0) + 1);
  for (const k of right) unmatched.set(k, (unmatched.get(k) ?? 0) - 1);
  const differentRows = [...unmatched.values()].reduce((sum, n) => sum + Math.abs(n), 0) / 2;

  const ok =
    sqliteRows.length === pgRows.length &&
    Object.values(totals).every(([a, b]) => a === b) &&
    differentRows === 0;
  return { name: table, sqliteRows: sqliteRows.length, postgresRows: pgRows.length, totals, differentRows, ok };
}

/**
 * Copies and checks inside one transaction on `pg`, committing only when every table matches.
 * Throws ImportMismatchError (with the report) on a difference, or the database's own error, after
 * rolling back. `pg` must be one connection, with the app's migrations already applied. A dry run
 * does everything but always rolls back, to rehearse the copy while the app keeps running.
 */
export async function copySqliteToPostgres(
  sqlite: DatabaseSync,
  pg: Queryable,
  { dryRun = false }: { dryRun?: boolean } = {},
): Promise<ImportReport> {
  const target = await postgresColumns(pg);
  const source = sqliteTables(sqlite);

  for (const [table, columns] of source) {
    const into = target.get(table);
    if (!into) throw new Error(`PostgreSQL has no table ${table}. Nothing was copied.`);
    for (const column of columns) {
      if (!into.some((c) => c.name === column)) {
        throw new Error(`PostgreSQL has no column ${table}.${column}. Nothing was copied.`);
      }
    }
  }
  for (const table of target.keys()) {
    if (!source.has(table)) throw new Error(`The SQLite file has no table ${table}. Nothing was copied.`);
  }

  const order = await foreignKeyOrder(pg, [...target.keys()]);
  const filled: string[] = [];
  for (const table of order) {
    const { rows } = await pg.query(`select exists (select 1 from ${ident(table)}) as filled`);
    if (rows[0].filled) filled.push(table);
  }
  if (filled.length > 0) {
    throw new Error(`PostgreSQL already has rows in: ${filled.join(', ')}. The import only fills an empty database.`);
  }

  await pg.query('begin');
  try {
    const reports: TableReport[] = [];
    for (const table of order) {
      const sqliteColumns = source.get(table)!;
      // Identity columns (chat_messages.seq) are numbered by PostgreSQL, in the rowid order read here.
      const columns = target.get(table)!.filter((c) => !c.identity && sqliteColumns.includes(c.name));
      const rows = sqlite.prepare(`select * from ${ident(table)} order by rowid`).all() as Row[];
      try {
        await insertRows(pg, table, columns, rows);
      } catch (error) {
        throw new Error(`Copying ${table} failed: ${(error as Error).message}`, { cause: error });
      }
      reports.push(await checkTable(pg, sqlite, table, columns));
    }
    const report = { tables: reports, ok: reports.every((t) => t.ok) };
    if (!report.ok) throw new ImportMismatchError(report);
    await pg.query(dryRun ? 'rollback' : 'commit');
    return report;
  } catch (error) {
    await pg.query('rollback');
    throw error;
  }
}

export function formatReport(report: ImportReport): string {
  const lines = [['table', 'sqlite', 'postgres', 'money totals (sqlite = postgres)', 'result'].join('\t')];
  for (const t of report.tables) {
    const totals = Object.entries(t.totals)
      .map(([column, [a, b]]) => `${column} ${a} = ${b}`)
      .join(', ');
    const result = t.ok ? 'OK' : `MISMATCH${t.differentRows ? ` (${t.differentRows} rows differ)` : ''}`;
    lines.push([t.name, t.sqliteRows, t.postgresRows, totals || '-', result].join('\t'));
  }
  return lines.join('\n');
}

/** Opens a private copy of the SQLite file and its WAL, so recent writes are read and the original is untouched. */
function openCopy(path: string): DatabaseSync {
  const dir = mkdtempSync(join(tmpdir(), 'sqlite-import-'));
  const copy = join(dir, basename(path));
  copyFileSync(path, copy);
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(path + suffix)) copyFileSync(path + suffix, copy + suffix);
  }
  return new DatabaseSync(copy);
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes('--dry-run');
  const path = process.argv.slice(2).find((arg) => arg !== '--dry-run');
  const url = process.env.DATABASE_URL;
  if (!path || !url) {
    console.error('Usage: DATABASE_URL=postgres://... node scripts/sqlite-to-postgres.ts /path/to/app.db [--dry-run]');
    process.exitCode = 2;
    return;
  }
  // Counts and sums arrive as numbers, as in the app (src/db/number-parsers.ts).
  pg.types.setTypeParser(20, Number);
  pg.types.setTypeParser(1700, Number);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await migrate(drizzle({ client }), { migrationsFolder: fileURLToPath(new URL('../drizzle', import.meta.url)) });
    const report = await copySqliteToPostgres(openCopy(path), client, { dryRun });
    console.log(formatReport(report));
    console.log(
      dryRun
        ? `\nDRY RUN OK: ${report.tables.length} tables copied and checked, then rolled back.`
        : `\nOK: ${report.tables.length} tables copied and checked, committed.`,
    );
  } catch (error) {
    if (error instanceof ImportMismatchError) console.log(formatReport(error.report));
    console.error(`\nFAILED: ${(error as Error).message}`);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}

if (import.meta.main) await main();
