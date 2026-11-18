import { and, desc, eq, gte, isNull, notInArray, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { transaction } from '@/db/transaction';
import { budgets, notificationReads, notifications } from '@/db/schema';
import { fmt } from '@/i18n/format';
import type { Locale } from '@/i18n/locale';
import { messages } from '@/i18n/messages';
import type { Viewer } from '@/lib/auth/viewer';
import { allocationFor, budgetState, spentFor } from './budgets';
import { monthLabel } from './time';

const WINDOW_MS = 60 * 24 * 60 * 60 * 1000;

export type NotificationItem = { id: string; text: string; createdAt: Date; read: boolean };

/**
 * Matches a budget's alerts for the month to its spending: one per warning level reached, none for
 * a level an edit or delete took it back below. The unique index on (budget, month, level) makes
 * repeats and races harmless. Archived budgets, Uncategorised (`null`) and zero allocations are skipped.
 */
export async function evaluateBudgetAlerts(budgetId: string | null, month: string): Promise<void> {
  if (budgetId === null) return;
  const [budget] = await db
    .select({ thresholdPct: budgets.thresholdPct, archivedAt: budgets.archivedAt })
    .from(budgets)
    .where(eq(budgets.id, budgetId));
  if (!budget || budget.archivedAt !== null) return;
  const allocationSen = await allocationFor(budgetId, month);
  if (allocationSen === 0) return;
  const state = budgetState(await spentFor(budgetId, month), allocationSen, budget.thresholdPct);
  const reached: ('threshold' | 'over')[] = state === 'over' ? ['threshold', 'over'] : state === 'tight' ? ['threshold'] : [];
  const thisBudgetMonth = and(eq(notifications.budgetId, budgetId), eq(notifications.month, month));
  // Removed and added together, so a reader never sees the month with the old level gone and the new one missing.
  await transaction(async (tx) => {
    await tx
      .delete(notifications)
      .where(reached.length > 0 ? and(thisBudgetMonth, notInArray(notifications.level, reached)) : thisBudgetMonth);
    if (reached.length === 0) return;
    await tx
      .insert(notifications)
      .values(reached.map((level) => ({ budgetId, month, level })))
      .onConflictDoNothing();
  });
}

const since = () => Date.now() - WINDOW_MS;

function textFor(level: string, name: string, month: string, locale: Locale): string {
  const t = messages[locale].notifications;
  return fmt(level === 'over' ? t.over : t.warning, { budget: name, month: monthLabel(month, locale) });
}

/**
 * The last 60 days, newest first, with no amounts, worded in `locale`. Guests get none: an alert
 * tells a budget's state.
 */
export async function listNotifications(viewer: Viewer, locale: Locale = 'en'): Promise<NotificationItem[]> {
  if (viewer.role === 'guest') return [];
  const rows = await db
    .select({
      id: notifications.id,
      level: notifications.level,
      month: notifications.month,
      name: budgets.name,
      createdAt: notifications.createdAt,
      readAt: notificationReads.readAt,
    })
    .from(notifications)
    .innerJoin(budgets, eq(budgets.id, notifications.budgetId))
    .leftJoin(
      notificationReads,
      and(eq(notificationReads.notificationId, notifications.id), eq(notificationReads.userId, viewer.id)),
    )
    .where(gte(notifications.createdAt, since()))
    .orderBy(desc(notifications.createdAt), desc(notifications.id));
  return rows.map((r) => ({
      id: r.id,
      text: textFor(r.level, r.name, r.month, locale),
      createdAt: new Date(r.createdAt),
      read: r.readAt !== null,
    }));
}

export async function unreadCount(viewer: Viewer): Promise<number> {
  if (viewer.role === 'guest') return 0;
  const [row] = await db
    .select({ n: sql<number>`count(*)` })
    .from(notifications)
    .leftJoin(
      notificationReads,
      and(eq(notificationReads.notificationId, notifications.id), eq(notificationReads.userId, viewer.id)),
    )
    .where(and(gte(notifications.createdAt, since()), isNull(notificationReads.readAt)));
  return row?.n ?? 0;
}

export async function markAllRead(viewer: Viewer): Promise<void> {
  if (viewer.role === 'guest') return;
  const unread = await db
    .select({ id: notifications.id })
    .from(notifications)
    .leftJoin(
      notificationReads,
      and(eq(notificationReads.notificationId, notifications.id), eq(notificationReads.userId, viewer.id)),
    )
    .where(isNull(notificationReads.readAt));
  if (unread.length === 0) return;
  await db
    .insert(notificationReads)
    .values(unread.map((n) => ({ notificationId: n.id, userId: viewer.id, readAt: Date.now() })))
    .onConflictDoNothing();
}
