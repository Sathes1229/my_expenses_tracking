import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it } from 'vitest';
import { asc, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import * as schema from '@/db/schema';
import { copySqliteToPostgres, ImportMismatchError, type Queryable } from '../scripts/sqlite-to-postgres';
import { resetDb } from './helpers/db';

// The three SQLite migrations of the last SQLite release (git 0381bf8), concatenated.
const sqliteSchema = readFileSync(join(__dirname, 'fixtures', 'sqlite-schema.sql'), 'utf8');

const T = 1_763_452_800_123; // 2025-11-18, with milliseconds

/** A SQLite database as the old app left it: every table has rows. */
function oldDatabase(): DatabaseSync {
  const sqlite = new DatabaseSync(join(mkdtempSync(join(tmpdir(), 'sqlite-import-')), 'app.db'));
  sqlite.exec(sqliteSchema);
  sqlite.exec(`
    insert into user (id, name, email, email_verified, created_at, updated_at, username, role, must_change_password, removed_at, locale) values
      ('u1', 'Sathes', 'u1@users.invalid', 0, ${T}, ${T + 1}, 'sathes', 'owner', 0, null, 'ms'),
      ('u2', 'Siti', 'u2@users.invalid', 1, ${T}, ${T}, 'siti', 'member', 1, ${T + 5000}, null);
    insert into session (id, expires_at, token, created_at, updated_at, ip_address, user_agent, user_id) values
      ('s1', ${T + 86_400_000}, 'token-1', ${T}, ${T}, '1.2.3.4', 'Firefox', 'u1');
    insert into account (id, account_id, provider_id, user_id, password, created_at, updated_at) values
      ('a1', 'u1', 'credential', 'u1', 'scrypt-hash', ${T}, ${T});
    insert into verification (id, identifier, value, expires_at, created_at, updated_at) values
      ('v1', 'id', 'value', ${T + 1000}, ${T}, ${T});
    insert into invites (id, token_hash, role, created_by, created_at, expires_at, used_at, used_by, revoked_at) values
      ('i1', 'hash-1', 'member', 'u1', ${T}, ${T + 604_800_000}, ${T + 10}, 'u2', null);
    insert into login_attempts (id, key, at, success) values
      ('l1', 'user:sathes', ${T}, 1), ('l2', 'ip:1.2.3.4', ${T}, 0);
    insert into budgets (id, name, threshold_pct, archived_at, created_at) values
      ('b1', 'Groceries', 80, null, ${T}), ('b2', 'Old', 90, ${T + 1}, ${T});
    insert into budget_allocations (budget_id, from_month, allocation_sen) values
      ('b1', '2026-11', 150000), ('b2', '2026-10', 5000);
    insert into transactions (id, merchant, occurred_at, receipt_number, total_sen, payment_method, budget_id, note, created_by, created_at, updated_at) values
      ('t1', 'Tesco', ${T}, 'R-1', 12345, 'card', 'b1', 'weekly', 'u1', ${T}, ${T}),
      ('t2', 'Mamak', ${T}, null, 850, 'cash', null, null, 'u2', ${T}, ${T});
    insert into transaction_items (id, transaction_id, position, name, quantity, unit_price_sen, line_total_sen) values
      ('ti1', 't1', 0, 'Rice', 1.5, 4000, 6000), ('ti2', 't1', 1, 'Milk', 2, 3172, 6345);
    insert into receipt_uploads (id, path, uploaded_by, created_at, transaction_id) values
      ('r1', 'receipts/r1.jpg', 'u1', ${T}, 't1'), ('r2', 'receipts/r2.jpg', 'u2', ${T}, null);
    insert into notifications (id, budget_id, month, level, created_at) values ('n1', 'b1', '2026-11', 'threshold', ${T});
    insert into notification_reads (notification_id, user_id, read_at) values ('n1', 'u1', ${T + 2});
    insert into debts (id, person_name, amount_sen, lent_on, due_on, note, created_at) values
      ('d1', 'Ali', 50000, '2026-11-01', '2026-12-01', 'car', ${T});
    insert into debt_payments (id, debt_id, amount_sen, paid_on) values ('p1', 'd1', 1000, '2026-11-05');
    -- Same millisecond, ids in reverse alphabetical order: only rowid says which came first.
    insert into chat_messages (id, user_id, role, content, created_at) values
      ('c-z', 'u1', 'user', 'question', ${T}), ('c-a', 'u1', 'assistant', 'answer', ${T});
    insert into ai_usage (id, user_id, day, model, input_tokens, output_tokens, cost_micro_usd, created_at) values
      ('ai1', 'u1', '2026-11-18', 'claude-haiku-5-5', 100, 50, 1234, ${T});
    insert into settings (key, value) values ('ai.chatModel', '"claude-haiku-5-5"');
  `);
  return sqlite;
}

// PGlite in tests (see tests/setup.ts): one connection, like the pg.Client the script uses.
const target = () => (db as unknown as { $client: Queryable }).$client;

async function countAll(): Promise<number> {
  const counts = await Promise.all(
    ['user', 'transactions', 'transaction_items', 'settings'].map(async (t) => {
      const result = await db.execute(sql.raw(`select count(*) as n from "${t}"`));
      return (result.rows[0] as { n: number }).n;
    }),
  );
  return counts.reduce((a, b) => a + b, 0);
}

beforeEach(async () => {
  await resetDb();
});

describe('copySqliteToPostgres', () => {
  it('copies every table, with equal row counts and money totals', async () => {
    const report = await copySqliteToPostgres(oldDatabase(), target());
    expect(report.ok).toBe(true);
    expect(report.tables).toHaveLength(18);
    for (const table of report.tables) {
      expect(table.ok, table.name).toBe(true);
      expect(table.postgresRows, table.name).toBe(table.sqliteRows);
    }
    const byName = Object.fromEntries(report.tables.map((t) => [t.name, t]));
    expect(byName.transactions.sqliteRows).toBe(2);
    expect(byName.transactions.totals).toEqual({ total_sen: [13195, 13195] });
    expect(byName.transaction_items.totals).toEqual({ unit_price_sen: [7172, 7172], line_total_sen: [12345, 12345] });
    expect(byName.ai_usage.totals).toEqual({ cost_micro_usd: [1234, 1234] });
  });

  it('copies parents before children, so foreign keys hold', async () => {
    const report = await copySqliteToPostgres(oldDatabase(), target());
    const order = report.tables.map((t) => t.name);
    expect(order.indexOf('user')).toBeLessThan(order.indexOf('session'));
    expect(order.indexOf('budgets')).toBeLessThan(order.indexOf('transactions'));
    expect(order.indexOf('transactions')).toBeLessThan(order.indexOf('transaction_items'));
    expect(order.indexOf('notifications')).toBeLessThan(order.indexOf('notification_reads'));
  });

  it('turns 0/1 into booleans and milliseconds into dates, and keeps fractions', async () => {
    await copySqliteToPostgres(oldDatabase(), target());
    const people = await db.select().from(schema.user).orderBy(asc(schema.user.id));
    expect(people[0]).toMatchObject({ emailVerified: false, mustChangePassword: false, removedAt: null, locale: 'ms' });
    expect(people[0].createdAt).toEqual(new Date(T));
    expect(people[0].updatedAt).toEqual(new Date(T + 1));
    expect(people[1]).toMatchObject({ emailVerified: true, mustChangePassword: true, removedAt: new Date(T + 5000) });
    const attempts = await db.select().from(schema.loginAttempts).orderBy(asc(schema.loginAttempts.id));
    expect(attempts.map((a) => a.success)).toEqual([true, false]);
    const [rice] = await db.select().from(schema.transactionItems).orderBy(asc(schema.transactionItems.position));
    expect(rice.quantity).toBe(1.5);
    const [tesco] = await db.select().from(schema.transactions).orderBy(asc(schema.transactions.id));
    expect(tesco.occurredAt).toBe(T);
  });

  it('numbers chat messages in the order SQLite stored them', async () => {
    await copySqliteToPostgres(oldDatabase(), target());
    const chat = await db.select().from(schema.chatMessages).orderBy(asc(schema.chatMessages.seq));
    expect(chat.map((m) => m.content)).toEqual(['question', 'answer']);
  });

  it('checks everything in a dry run, then rolls back and leaves PostgreSQL empty', async () => {
    const report = await copySqliteToPostgres(oldDatabase(), target(), { dryRun: true });
    expect(report.ok).toBe(true);
    expect(report.tables.find((t) => t.name === 'transactions')?.postgresRows).toBe(2);
    expect(await countAll()).toBe(0);
  });

  it('refuses a database that already has rows, and changes nothing', async () => {
    await db.insert(schema.settings).values({ key: 'existing', value: '1' });
    await expect(copySqliteToPostgres(oldDatabase(), target())).rejects.toThrow(/already has rows in: settings/);
    expect(await countAll()).toBe(1);
  });

  it('rolls everything back when a row breaks a foreign key', async () => {
    const sqlite = oldDatabase();
    sqlite.exec(`
      pragma foreign_keys = off;
      insert into transaction_items (id, transaction_id, position, name, quantity, unit_price_sen, line_total_sen)
        values ('orphan', 'no-such-transaction', 0, 'Lost', 1, 100, 100);
    `);
    await expect(copySqliteToPostgres(sqlite, target())).rejects.toThrow(/transaction_items/);
    expect(await countAll()).toBe(0);
  });

  it('stops when SQLite has a column PostgreSQL has no place for', async () => {
    const sqlite = oldDatabase();
    sqlite.exec('alter table debts add column colour text');
    await expect(copySqliteToPostgres(sqlite, target())).rejects.toThrow(/debts\.colour/);
    expect(await countAll()).toBe(0);
  });

  it('reports a mismatch and rolls back when a value does not survive the copy', async () => {
    const sqlite = oldDatabase();
    // A yes/no column holding 2: it arrives as true, which reads back as 1, so the copy no longer matches.
    sqlite.exec(`update login_attempts set success = 2 where id = 'l1'`);
    const error = await copySqliteToPostgres(sqlite, target()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ImportMismatchError);
    const report = (error as ImportMismatchError).report;
    expect(report.ok).toBe(false);
    expect(report.tables.find((t) => t.name === 'login_attempts')?.ok).toBe(false);
    expect(report.tables.find((t) => t.name === 'transactions')?.ok).toBe(true);
    expect(await countAll()).toBe(0);
  });
});
