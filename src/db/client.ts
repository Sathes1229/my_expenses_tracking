import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { env } from '@/lib/env';
import { numberParsers } from './number-parsers';
import * as schema from './schema';

export type Db = NodePgDatabase<typeof schema>;

function open(): Db {
  if (!env.DATABASE_URL) {
    throw new Error('DATABASE_URL is not set. Put the PostgreSQL address in .env (see .env.example) and restart the app.');
  }
  // Drizzle falls back to pg's global parsers for these types, so they are set globally.
  for (const [oid, parse] of Object.entries(numberParsers)) pg.types.setTypeParser(Number(oid), parse);
  const pool = new pg.Pool({ connectionString: env.DATABASE_URL });
  // An idle connection that drops (PostgreSQL restarting) must not crash the app; the next query reconnects.
  pool.on('error', (error) => console.error(`PostgreSQL connection lost: ${error.message}`));
  return drizzle({ client: pool, schema });
}

let instance: Db | undefined;

/**
 * Connected on first use rather than at import, so `next build` (which imports this module) needs no
 * database. Methods run with the proxy as `this` and read their fields through it.
 */
export const db: Db = new Proxy({} as Db, {
  get(_target, property) {
    instance ??= open();
    return Reflect.get(instance, property);
  },
});

/** Brings the tables up to date. Safe to run on every start: applied migrations are skipped. */
export async function runMigrations(): Promise<void> {
  await migrate(db, { migrationsFolder: './drizzle' });
}
