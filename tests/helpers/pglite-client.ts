import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import type { Db } from '@/db/client';
import { numberParsers } from '@/db/number-parsers';
import * as schema from '@/db/schema';

// Stands in for src/db/client.ts in tests (see tests/setup.ts): the same exports, backed by an
// in-memory PostgreSQL inside this worker. Typed as the live driver's database, whose API it shares.
const pglite = drizzle({ client: new PGlite({ parsers: numberParsers }), schema });

export const db = pglite as unknown as Db;

export async function runMigrations(): Promise<void> {
  await migrate(pglite, { migrationsFolder: './drizzle' });
}
