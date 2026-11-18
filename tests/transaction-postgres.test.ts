import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { settings } from '@/db/schema';

// PGlite runs one transaction at a time on its own, so only a real server with several
// connections shows whether transaction() keeps them apart. Runs when TEST_DATABASE_URL points at
// an empty database, for example one created in the Docker db:
//   docker compose exec db createdb -U myexpenses locktest
//   TEST_DATABASE_URL=postgres://myexpenses:<password>@127.0.0.1:5432/locktest npx vitest run tests/transaction-postgres.test.ts
const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('transaction() on a real PostgreSQL server', () => {
  let end: (() => Promise<void>) | undefined;
  afterAll(async () => end?.());

  it('makes an overlapping transaction wait for the first, so it sees the first one’s write', async () => {
    vi.doUnmock('@/db/client');
    vi.resetModules();
    process.env.DATABASE_URL = url;
    const { db, runMigrations } = await import('@/db/client');
    const { transaction } = await import('@/db/transaction');
    end = () => (db as unknown as { $client: { end(): Promise<void> } }).$client.end();
    await runMigrations();
    await db.delete(settings).where(eq(settings.key, 'lock-test'));

    let inserted!: () => void;
    const firstHasInserted = new Promise<void>((resolve) => (inserted = resolve));
    const first = transaction(async (tx) => {
      await tx.insert(settings).values({ key: 'lock-test', value: '"first"' });
      inserted();
      // Still uncommitted: a second transaction running now would not see the row.
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    await firstHasInserted;
    const seen = await transaction(async (tx) =>
      (await tx.select().from(settings).where(eq(settings.key, 'lock-test'))).length,
    );
    await first;

    expect(seen).toBe(1);
    await db.delete(settings).where(eq(settings.key, 'lock-test'));
  });
});
