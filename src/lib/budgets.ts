import { and, asc, desc, eq, gte, isNull, lt, lte, sql } from 'drizzle-orm';
import { db } from '@/db/client';
import { transaction, type Tx } from '@/db/transaction';
import { budgetAllocations, budgets, transactions } from '@/db/schema';
import { assertOwner, type Viewer } from '@/lib/auth/viewer';
import { ForbiddenError, ValidationError } from '@/lib/errors';
import { budgetState, type BudgetState } from './budget-state';
import { monthKey, monthRange } from './time';

export { budgetState, type BudgetState };

/** One budget for one month, with its amounts. Owners and members only; guests get names (listBudgetNames). */
export type BudgetSummary = {
  id: string;
  name: string;
  remainingSen: number;
  state: BudgetState;
  allocationSen: number;
  spentSen: number;
  thresholdPct: number;
};

const NAME_MAX = 60;
const DEFAULT_THRESHOLD = 80;

async function checkName(tx: Tx, raw: string, exceptId?: string): Promise<string> {
  const name = raw.trim().replace(/\s+/g, ' ');
  if (!name) throw new ValidationError('name', 'budgetNameMissing');
  if (name.length > NAME_MAX) throw new ValidationError('name', 'tooLong', { max: NAME_MAX });
  const clash = (
    await tx
      .select({ id: budgets.id })
      .from(budgets)
      .where(and(isNull(budgets.archivedAt), sql`lower(${budgets.name}) = lower(${name})`))
  ).some((row) => row.id !== exceptId);
  if (clash) throw new ValidationError('name', 'budgetNameTaken');
  return name;
}

function checkAllocation(sen: number): number {
  if (!Number.isSafeInteger(sen) || sen < 0) {
    throw new ValidationError('allocation', 'budgetAmountNegative');
  }
  return sen;
}

function checkThreshold(pct: number): number {
  if (!Number.isInteger(pct) || pct < 1 || pct > 100) {
    throw new ValidationError('threshold', 'thresholdRange');
  }
  return pct;
}

async function activeBudget(tx: Tx, id: string) {
  const [row] = await tx.select().from(budgets).where(eq(budgets.id, id));
  if (!row || row.archivedAt !== null) throw new ValidationError('budget', 'budgetGone');
  return row;
}

/** From this month on, the budget has this allocation. Earlier months keep theirs. */
async function setAllocation(tx: Tx, budgetId: string, allocationSen: number): Promise<void> {
  await tx
    .insert(budgetAllocations)
    .values({ budgetId, fromMonth: monthKey(new Date()), allocationSen })
    .onConflictDoUpdate({
      target: [budgetAllocations.budgetId, budgetAllocations.fromMonth],
      set: { allocationSen },
    });
}

export type NewBudget = { name: string; allocationSen: number; thresholdPct?: number };

/** Checks and inserts one budget inside the caller's transaction, so several can be all or nothing. */
export async function insertBudget(tx: Tx, input: NewBudget): Promise<{ id: string }> {
  const name = await checkName(tx, input.name);
  const allocationSen = checkAllocation(input.allocationSen);
  const thresholdPct = checkThreshold(input.thresholdPct ?? DEFAULT_THRESHOLD);
  const [{ id }] = await tx.insert(budgets).values({ name, thresholdPct }).returning({ id: budgets.id });
  await setAllocation(tx, id, allocationSen);
  return { id };
}

export async function createBudget(owner: Viewer, input: NewBudget): Promise<{ id: string }> {
  assertOwner(owner);
  return transaction((tx) => insertBudget(tx, input));
}

/** Whether the household has ever had a budget, archived ones included. */
export async function hasAnyBudget(): Promise<boolean> {
  return (await db.select({ id: budgets.id }).from(budgets).limit(1)).length > 0;
}

export async function updateBudget(
  owner: Viewer,
  id: string,
  changes: { name?: string; allocationSen?: number; thresholdPct?: number },
): Promise<void> {
  assertOwner(owner);
  await transaction(async (tx) => {
    await activeBudget(tx, id);
    const patch: { name?: string; thresholdPct?: number } = {};
    if (changes.name !== undefined) patch.name = await checkName(tx, changes.name, id);
    if (changes.thresholdPct !== undefined) patch.thresholdPct = checkThreshold(changes.thresholdPct);
    const allocationSen = changes.allocationSen === undefined ? undefined : checkAllocation(changes.allocationSen);
    if (Object.keys(patch).length > 0) await tx.update(budgets).set(patch).where(eq(budgets.id, id));
    if (allocationSen !== undefined) await setAllocation(tx, id, allocationSen);
  });
}

/** A soft delete: past transactions keep pointing at the budget, but it leaves pickers and the current month. */
export async function archiveBudget(owner: Viewer, id: string): Promise<void> {
  assertOwner(owner);
  await transaction(async (tx) => {
    await activeBudget(tx, id);
    await tx.update(budgets).set({ archivedAt: Date.now() }).where(eq(budgets.id, id));
  });
}

/** The allocation in force for a month: the latest change made in that month or before it. */
export async function allocationFor(budgetId: string, month: string): Promise<number> {
  const [row] = await db
    .select({ allocationSen: budgetAllocations.allocationSen })
    .from(budgetAllocations)
    .where(and(eq(budgetAllocations.budgetId, budgetId), lte(budgetAllocations.fromMonth, month)))
    .orderBy(desc(budgetAllocations.fromMonth))
    .limit(1);
  return row?.allocationSen ?? 0;
}

/** Total spent in a month. `null` is Uncategorised. */
export async function spentFor(budgetId: string | null, month: string): Promise<number> {
  const { start, end } = monthRange(month);
  const [row] = await db
    .select({ total: sql<number>`coalesce(sum(${transactions.totalSen}), 0)` })
    .from(transactions)
    .where(
      and(
        budgetId === null ? isNull(transactions.budgetId) : eq(transactions.budgetId, budgetId),
        gte(transactions.occurredAt, start.getTime()),
        lt(transactions.occurredAt, end.getTime()),
      ),
    );
  return row?.total ?? 0;
}

function activeBudgets() {
  return db
    .select({ id: budgets.id, name: budgets.name, thresholdPct: budgets.thresholdPct })
    .from(budgets)
    .where(isNull(budgets.archivedAt))
    .orderBy(asc(budgets.createdAt), asc(budgets.name));
}

/** Active budgets for a month, with their amounts. Guests see budget names only (listBudgetNames). */
export async function listBudgetSummaries(viewer: Viewer, month: string): Promise<BudgetSummary[]> {
  if (viewer.role === 'guest') throw new ForbiddenError();
  return Promise.all(
    (await activeBudgets()).map(async (b): Promise<BudgetSummary> => {
      const [allocationSen, spentSen] = await Promise.all([allocationFor(b.id, month), spentFor(b.id, month)]);
      return {
        id: b.id,
        name: b.name,
        remainingSen: allocationSen - spentSen,
        state: budgetState(spentSen, allocationSen, b.thresholdPct),
        allocationSen,
        spentSen,
        thresholdPct: b.thresholdPct,
      };
    }),
  );
}

/** Active budgets for a picker, and all a guest sees of budgets. The viewer is only taken to keep the call shape of the other reads. */
// eslint-disable-next-line @typescript-eslint/no-unused-vars
export async function listBudgetNames(_viewer: Viewer): Promise<{ id: string; name: string }[]> {
  return (await activeBudgets()).map(({ id, name }) => ({ id, name }));
}
