import { sql } from 'drizzle-orm';
import { db } from './client';

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Runs fn in a transaction that first takes the app's single advisory lock, so transactions run one
 * at a time, as they did on SQLite. The app's checks rely on that: the sign-in limit (count the
 * failures, then record the attempt), the AI daily budget (check, then reserve), debt payments
 * (check what is left, then record). The lock is released when the transaction ends, either way.
 */
export function transaction<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(4172017)`);
    return fn(tx);
  });
}
