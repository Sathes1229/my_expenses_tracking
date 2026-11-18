import { and, desc, eq, gt, sql, type SQL } from 'drizzle-orm';
import { db } from '@/db/client';
import { transaction, type Tx } from '@/db/transaction';
import { aiUsage, user } from '@/db/schema';
import { assertOwner, type Viewer } from '@/lib/auth/viewer';
import { dayKey } from '@/lib/time';
import { costMicroUsd } from './models';
import { dailyBudgetMicroUsd, readSetting, writeSetting } from './settings';

// The daily AI budget caps the assistant only (receipt reading is never counted). "Today" is the
// Malaysian calendar day, so the count starts again at midnight in Kuala Lumpur.

/** Milliseconds; usage created at or before it no longer counts toward today. */
const RESET_KEY = 'ai.usageResetAt';

/** Rows that count toward today's budget: today's day key, and created after the owner's last reset. */
async function countedToday(q: Tx | typeof db): Promise<SQL> {
  const resetAt = await readSetting(RESET_KEY, q);
  const today = eq(aiUsage.day, dayKey(new Date()));
  return typeof resetAt === 'number' ? and(today, gt(aiUsage.createdAt, resetAt))! : today;
}

async function budgetStatus(q: Tx | typeof db) {
  const budgetMicroUsd = await dailyBudgetMicroUsd(q);
  const [row] = await q
    .select({ used: sql<number>`coalesce(sum(${aiUsage.costMicroUsd}), 0)` })
    .from(aiUsage)
    .where(await countedToday(q));
  const usedMicroUsd = row?.used ?? 0;
  return { budgetMicroUsd, usedMicroUsd, available: usedMicroUsd < budgetMicroUsd };
}

/**
 * Today's spending against the owner's daily amount, answers still running included (each holds
 * its estimate, see reserveChatUsage). A request that starts while `available` is true may finish
 * even if it goes past the budget, by at most one answer, since each answer is capped in length.
 */
export async function getAiBudgetStatus(): Promise<{ budgetMicroUsd: number; usedMicroUsd: number; available: boolean }> {
  return budgetStatus(db);
}

function usageRow(userId: string, modelId: string, inputTokens: number, outputTokens: number) {
  const now = new Date();
  return {
    userId,
    day: dayKey(now),
    model: modelId,
    inputTokens,
    outputTokens,
    costMicroUsd: costMicroUsd(modelId, inputTokens, outputTokens),
    createdAt: now.getTime(),
  };
}

/** One assistant answer's tokens as the provider reported them, priced from the model list. */
export async function recordChatUsage(userId: string, modelId: string, inputTokens: number, outputTokens: number): Promise<void> {
  await db.insert(aiUsage).values(usageRow(userId, modelId, inputTokens, outputTokens));
}

/**
 * Holds an answer's estimated tokens against today's budget before the provider is asked, and
 * returns the row's id; null when the budget is used up. The check and the insert are one
 * transaction under the app's write lock (the reads go through it too), so questions sent at the
 * same moment cannot all pass on the same remaining amount. Settle or release the row when the answer ends.
 */
export async function reserveChatUsage(userId: string, modelId: string, inputTokens: number, outputTokens: number): Promise<string | null> {
  return transaction(async (tx) => {
    if (!(await budgetStatus(tx)).available) return null;
    const [row] = await tx
      .insert(aiUsage)
      .values(usageRow(userId, modelId, inputTokens, outputTokens))
      .returning({ id: aiUsage.id });
    return row.id;
  });
}

/** Replaces a reservation's estimate with the tokens the provider reported. It keeps its day and time. */
export async function settleChatUsage(id: string, modelId: string, inputTokens: number, outputTokens: number): Promise<void> {
  await db
    .update(aiUsage)
    .set({ inputTokens, outputTokens, costMicroUsd: costMicroUsd(modelId, inputTokens, outputTokens) })
    .where(eq(aiUsage.id, id));
}

/** Lets a reservation go when the provider billed nothing for it. */
export async function releaseChatUsage(id: string): Promise<void> {
  await db.delete(aiUsage).where(eq(aiUsage.id, id));
}

/** Lets everyone use the assistant again today. The rows stay; they simply stop counting. */
export async function resetTodayUsage(owner: Viewer): Promise<void> {
  assertOwner(owner);
  await writeSetting(RESET_KEY, Date.now());
}

/** What each person has used of today's budget (the same rows as the total), largest first. */
export async function usageByPersonToday(owner: Viewer): Promise<{ name: string; usedMicroUsd: number }[]> {
  assertOwner(owner);
  const used = sql<number>`sum(${aiUsage.costMicroUsd})`;
  // PostgreSQL wants every selected column grouped; user.name follows from the user id anyway.
  return db
    .select({ name: sql<string>`coalesce(${user.name}, 'Unknown')`, usedMicroUsd: used })
    .from(aiUsage)
    .leftJoin(user, eq(user.id, aiUsage.userId))
    .where(await countedToday(db))
    .groupBy(aiUsage.userId, user.name)
    .orderBy(desc(used), user.name);
}
