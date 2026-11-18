import { getTableName, isTable, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import * as schema from '@/db/schema';

/** Empties every app table in one statement; cascade makes the order irrelevant. */
export async function resetDb(): Promise<void> {
  const names = Object.values(schema).filter(isTable).map((t) => `"${getTableName(t)}"`);
  await db.execute(sql.raw(`truncate table ${names.join(', ')} restart identity cascade`));
}
