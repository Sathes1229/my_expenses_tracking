import { describe, expect, it, vi } from 'vitest';
import { getTableName, isTable, sql } from 'drizzle-orm';
import * as schema from '@/db/schema';
import { db, runMigrations } from '@/db/client';
import { transaction } from '@/db/transaction';
import { resetDb } from './helpers/db';

const expectedTables = [
  'invites', 'login_attempts', 'budgets', 'budget_allocations', 'transactions',
  'transaction_items', 'receipt_uploads', 'notifications', 'notification_reads',
  'debts', 'debt_payments', 'chat_messages', 'ai_usage', 'settings',
  'user', 'session', 'account', 'verification',
];

async function rows<T>(query: ReturnType<typeof sql>): Promise<T[]> {
  return (await db.execute(query)).rows as T[];
}

const ownerRow = (id: string) => ({ id, name: id, email: `${id}@users.invalid`, role: 'owner' as const });

describe('database', () => {
  it('creates every table and tolerates running migrations twice', async () => {
    await runMigrations();
    await runMigrations();
    const tables = await rows<{ table_name: string }>(
      sql`select table_name from information_schema.tables where table_schema = 'public'`,
    );
    const names = tables.map((r) => r.table_name);
    for (const t of expectedTables) expect(names).toContain(t);
  });

  it('declares a schema table for each expected table', () => {
    const declared = Object.values(schema).filter(isTable).map(getTableName).sort();
    expect(declared).toEqual([...expectedTables].sort());
  });

  it('resetDb empties tables', async () => {
    await db.insert(schema.settings).values({ key: 'k', value: '"v"' });
    await resetDb();
    expect(await db.select().from(schema.settings)).toEqual([]);
  });

  it('returns milliseconds, counts and sums as numbers, not strings', async () => {
    await resetDb();
    const occurredAt = 1_763_452_800_000;
    const base = { merchant: 'Shop', occurredAt, paymentMethod: 'cash', createdBy: 'u1' };
    await db.insert(schema.transactions).values([
      { ...base, totalSen: 1500 },
      { ...base, totalSen: 200 },
    ]);
    const [row] = await db
      .select({
        n: sql<number>`count(*)`,
        total: sql<number>`sum(${schema.transactions.totalSen})`,
        latest: sql<number>`max(${schema.transactions.occurredAt})`,
      })
      .from(schema.transactions);
    expect(row).toEqual({ n: 2, total: 1700, latest: occurredAt });
    const [stored] = await db.select({ occurredAt: schema.transactions.occurredAt }).from(schema.transactions).limit(1);
    expect(stored.occurredAt).toBe(occurredAt);
  });

  it('refuses a second owner', async () => {
    await resetDb();
    await db.insert(schema.user).values(ownerRow('first'));
    await expect(db.insert(schema.user).values(ownerRow('second'))).rejects.toThrow();
  });

  it('sorts text by code point, as SQLite did', async () => {
    const [row] = await rows<{ upperFirst: boolean }>(sql`select 'B' < 'a' as "upperFirst"`);
    expect(row.upperFirst).toBe(true);
  });
});

describe('transaction', () => {
  it('holds the app write lock while it runs', async () => {
    const held = await transaction(async (tx) => {
      const result = await tx.execute(sql`select count(*) as n from pg_locks where locktype = 'advisory' and granted`);
      return (result.rows[0] as { n: number }).n;
    });
    expect(held).toBe(1);
  });

  it('runs overlapping transactions one after the other', async () => {
    await resetDb();
    // Each one inserts only if the table is empty; run side by side, exactly one may win.
    const claim = (value: string) =>
      transaction(async (tx) => {
        const existing = await tx.select().from(schema.settings);
        if (existing.length === 0) await tx.insert(schema.settings).values({ key: 'claim', value });
      });
    await Promise.all([claim('"a"'), claim('"b"')]);
    expect(await db.select().from(schema.settings)).toHaveLength(1);
  });

  it('rolls back everything when the callback throws', async () => {
    await resetDb();
    await expect(
      transaction(async (tx) => {
        await tx.insert(schema.settings).values({ key: 'k', value: '1' });
        throw new Error('stop');
      }),
    ).rejects.toThrow('stop');
    expect(await db.select().from(schema.settings)).toEqual([]);
  });
});

describe('opening the database', () => {
  it('connects on first use only, and names DATABASE_URL when it is missing', async () => {
    const previous = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    vi.resetModules();
    try {
      const real = await vi.importActual<typeof import('@/db/client')>('@/db/client');
      expect(() => real.db.select()).toThrow(/DATABASE_URL/);
    } finally {
      if (previous !== undefined) process.env.DATABASE_URL = previous;
    }
  });
});
