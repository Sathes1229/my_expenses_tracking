import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  doublePrecision,
  index,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

// IDs are text UUIDs; timestamps in app tables are bigint milliseconds, read as JS numbers; money is
// integer sen.
// Columns in app tables that point at users (createdBy, usedBy, uploadedBy, userId) are plain
// text with no foreign key. People are never deleted: removal sets user.removedAt.

const id = () =>
  text('id')
    .primaryKey()
    .$defaultFn(() => crypto.randomUUID());

/** Milliseconds since 1970. They do not fit in a 32-bit integer, hence bigint. */
const ms = (name: string) => bigint(name, { mode: 'number' });

const createdAt = () =>
  ms('created_at')
    .notNull()
    .$defaultFn(() => Date.now());

export const invites = pgTable('invites', {
  id: id(),
  tokenHash: text('token_hash').notNull().unique(),
  role: text('role').notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: createdAt(),
  expiresAt: ms('expires_at').notNull(),
  usedAt: ms('used_at'),
  usedBy: text('used_by'),
  revokedAt: ms('revoked_at'),
});

export const loginAttempts = pgTable(
  'login_attempts',
  {
    id: id(),
    key: text('key').notNull(),
    at: ms('at').notNull(),
    success: boolean('success').notNull(),
  },
  (t) => [index('login_attempts_key_at_idx').on(t.key, t.at)],
);

export const budgets = pgTable('budgets', {
  id: id(),
  name: text('name').notNull(),
  thresholdPct: integer('threshold_pct').notNull(),
  archivedAt: ms('archived_at'),
  createdAt: createdAt(),
});

export const budgetAllocations = pgTable(
  'budget_allocations',
  {
    budgetId: text('budget_id')
      .notNull()
      .references(() => budgets.id, { onDelete: 'cascade' }),
    fromMonth: text('from_month').notNull(),
    allocationSen: integer('allocation_sen').notNull(),
  },
  (t) => [primaryKey({ columns: [t.budgetId, t.fromMonth] })],
);

export const transactions = pgTable(
  'transactions',
  {
    id: id(),
    merchant: text('merchant').notNull(),
    occurredAt: ms('occurred_at').notNull(),
    receiptNumber: text('receipt_number'),
    totalSen: integer('total_sen').notNull(),
    paymentMethod: text('payment_method').notNull(),
    // null means Uncategorised
    budgetId: text('budget_id').references(() => budgets.id, { onDelete: 'set null' }),
    note: text('note'),
    createdBy: text('created_by').notNull(),
    createdAt: createdAt(),
    updatedAt: ms('updated_at')
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (t) => [
    index('transactions_occurred_at_idx').on(t.occurredAt),
    index('transactions_budget_id_idx').on(t.budgetId),
  ],
);

export const transactionItems = pgTable(
  'transaction_items',
  {
    id: id(),
    transactionId: text('transaction_id')
      .notNull()
      .references(() => transactions.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    name: text('name').notNull(),
    quantity: doublePrecision('quantity').notNull(),
    unitPriceSen: integer('unit_price_sen').notNull(),
    lineTotalSen: integer('line_total_sen').notNull(),
  },
  (t) => [index('transaction_items_transaction_id_idx').on(t.transactionId)],
);

export const receiptUploads = pgTable('receipt_uploads', {
  id: id(),
  path: text('path').notNull(),
  uploadedBy: text('uploaded_by').notNull(),
  createdAt: createdAt(),
  // null until the receipt is saved as a transaction
  transactionId: text('transaction_id').references(() => transactions.id, {
    onDelete: 'set null',
  }),
});

export const notifications = pgTable(
  'notifications',
  {
    id: id(),
    budgetId: text('budget_id')
      .notNull()
      .references(() => budgets.id, { onDelete: 'cascade' }),
    month: text('month').notNull(),
    level: text('level', { enum: ['threshold', 'over'] }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex('notifications_budget_month_level_uq').on(t.budgetId, t.month, t.level)],
);

export const notificationReads = pgTable(
  'notification_reads',
  {
    notificationId: text('notification_id')
      .notNull()
      .references(() => notifications.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    readAt: ms('read_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.notificationId, t.userId] })],
);

export const debts = pgTable('debts', {
  id: id(),
  personName: text('person_name').notNull(),
  amountSen: integer('amount_sen').notNull(),
  lentOn: text('lent_on').notNull(),
  dueOn: text('due_on'),
  note: text('note'),
  createdAt: createdAt(),
});

export const debtPayments = pgTable(
  'debt_payments',
  {
    id: id(),
    debtId: text('debt_id')
      .notNull()
      .references(() => debts.id, { onDelete: 'cascade' }),
    amountSen: integer('amount_sen').notNull(),
    paidOn: text('paid_on').notNull(),
  },
  (t) => [index('debt_payments_debt_id_idx').on(t.debtId)],
);

export const chatMessages = pgTable(
  'chat_messages',
  {
    id: id(),
    // Insert order: breaks a tie between a question and its answer saved in the same millisecond.
    seq: bigint('seq', { mode: 'number' }).generatedAlwaysAsIdentity(),
    userId: text('user_id').notNull(),
    role: text('role', { enum: ['user', 'assistant'] }).notNull(),
    content: text('content').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('chat_messages_user_created_idx').on(t.userId, t.createdAt)],
);

export const aiUsage = pgTable(
  'ai_usage',
  {
    id: id(),
    userId: text('user_id').notNull(),
    day: text('day').notNull(),
    model: text('model').notNull(),
    inputTokens: integer('input_tokens').notNull(),
    outputTokens: integer('output_tokens').notNull(),
    costMicroUsd: integer('cost_micro_usd').notNull(),
    createdAt: createdAt(),
  },
  (t) => [index('ai_usage_user_day_idx').on(t.userId, t.day)],
);

export const settings = pgTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(), // JSON text
});

// Better Auth tables, as its Drizzle schema generator emits them for PostgreSQL (better-auth 1.7),
// plus the app's own user columns. Better Auth reads and writes these dates as Date values.

const authDate = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });

export const user = pgTable(
  'user',
  {
    id: text('id').primaryKey(),
    // The display name people see.
    name: text('name').notNull(),
    // An internal placeholder (`<uuid>@users.invalid`): Better Auth requires one. Never shown.
    email: text('email').notNull().unique(),
    emailVerified: boolean('email_verified').default(false).notNull(),
    image: text('image'),
    createdAt: authDate('created_at').defaultNow().notNull(),
    updatedAt: authDate('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
    // Stored lower-cased.
    username: text('username').unique(),
    role: text('role', { enum: ['owner', 'member', 'guest'] }).notNull(),
    mustChangePassword: boolean('must_change_password').default(false).notNull(),
    // Set when the owner removes the person; their past transactions stay.
    removedAt: authDate('removed_at'),
    // 'en' or 'ms' once the person picks a language in Profile; null follows the browser.
    locale: text('locale', { enum: ['en', 'ms'] }),
  },
  // The database itself refuses a second owner, so two setup submissions cannot both win.
  (t) => [uniqueIndex('user_single_owner_uq').on(t.role).where(sql`role = 'owner'`)],
);

export const session = pgTable(
  'session',
  {
    id: text('id').primaryKey(),
    expiresAt: authDate('expires_at').notNull(),
    token: text('token').notNull().unique(),
    createdAt: authDate('created_at').defaultNow().notNull(),
    updatedAt: authDate('updated_at')
      .$onUpdate(() => new Date())
      .notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
  },
  (t) => [index('session_userId_idx').on(t.userId)],
);

export const account = pgTable(
  'account',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: authDate('access_token_expires_at'),
    refreshTokenExpiresAt: authDate('refresh_token_expires_at'),
    scope: text('scope'),
    // Scrypt hash written by Better Auth; null for non-password accounts.
    password: text('password'),
    createdAt: authDate('created_at').defaultNow().notNull(),
    updatedAt: authDate('updated_at')
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index('account_userId_idx').on(t.userId)],
);

export const verification = pgTable(
  'verification',
  {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: authDate('expires_at').notNull(),
    createdAt: authDate('created_at').defaultNow().notNull(),
    updatedAt: authDate('updated_at')
      .defaultNow()
      .$onUpdate(() => new Date())
      .notNull(),
  },
  (t) => [index('verification_identifier_idx').on(t.identifier)],
);
