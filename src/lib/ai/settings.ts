import { eq } from 'drizzle-orm';
import { db } from '@/db/client';
import type { Tx } from '@/db/transaction';
import { settings } from '@/db/schema';
import { assertOwner, type Viewer } from '@/lib/auth/viewer';
import { ValidationError } from '@/lib/errors';
import { findModel } from './models';
import { configuredProviders } from './providers';

const CHAT_KEY = 'ai.chatModel';
const RECEIPT_KEY = 'ai.receiptModel';
const BUDGET_KEY = 'ai.dailyBudgetMicroUsd';

export const DEFAULT_DAILY_BUDGET_MICRO_USD = 1_000_000;
const MIN_BUDGET_MICRO_USD = 10_000; // 0.01 USD
const MAX_BUDGET_MICRO_USD = 1_000_000_000; // 1000 USD

// Digits with at most two decimals, an optional "$" or "US$" in front. No floats anywhere.
const USD_AMOUNT = /^(?:us)?\$?\s*(\d+)(?:\.(\d{1,2}))?$/;

/**
 * One stored setting, parsed; undefined when it was never written or is not valid JSON. Pass the
 * transaction to read inside one.
 */
export async function readSetting(key: string, q: Tx | typeof db = db): Promise<unknown> {
  const [row] = await q.select({ value: settings.value }).from(settings).where(eq(settings.key, key));
  if (!row) return undefined;
  try {
    return JSON.parse(row.value);
  } catch {
    return undefined;
  }
}

export async function writeSetting(key: string, value: unknown): Promise<void> {
  const json = JSON.stringify(value);
  await db.insert(settings).values({ key, value: json }).onConflictDoUpdate({ target: settings.key, set: { value: json } });
}

/** A stored model counts only while it is still in the list and its provider still has a key. */
function usableModel(stored: unknown): string | null {
  if (typeof stored !== 'string') return null;
  const model = findModel(stored);
  if (!model || !configuredProviders().includes(model.provider)) return null;
  return model.id;
}

/** The owner's daily amount, or the default while none is set. Pass the transaction to read inside one. */
export async function dailyBudgetMicroUsd(q: Tx | typeof db = db): Promise<number> {
  const budget = await readSetting(BUDGET_KEY, q);
  return typeof budget === 'number' && Number.isSafeInteger(budget) ? budget : DEFAULT_DAILY_BUDGET_MICRO_USD;
}

export async function getAiSettings(): Promise<{
  chatModel: string | null;
  receiptModel: string | null;
  dailyBudgetMicroUsd: number;
}> {
  return {
    chatModel: usableModel(await readSetting(CHAT_KEY)),
    receiptModel: usableModel(await readSetting(RECEIPT_KEY)),
    dailyBudgetMicroUsd: await dailyBudgetMicroUsd(),
  };
}

function checkModel(modelId: string, field: string, needsVision: boolean) {
  const model = findModel(modelId);
  if (!model) throw new ValidationError(field, 'chooseModel');
  if (!configuredProviders().includes(model.provider)) {
    throw new ValidationError(field, 'modelNeedsEnvKey');
  }
  if (needsVision && !model.vision) throw new ValidationError(field, 'modelNoVision');
}

export async function setChatModel(owner: Viewer, modelId: string): Promise<void> {
  assertOwner(owner);
  checkModel(modelId, 'chatModel', false);
  await writeSetting(CHAT_KEY, modelId);
}

export async function setReceiptModel(owner: Viewer, modelId: string): Promise<void> {
  assertOwner(owner);
  checkModel(modelId, 'receiptModel', true);
  await writeSetting(RECEIPT_KEY, modelId);
}

/** "2.50", "$2.5" or "US$2" in US dollars, from 0.01 to 1000. Stored as whole micro-USD. */
export async function setDailyBudget(owner: Viewer, usd: string): Promise<void> {
  assertOwner(owner);
  const match = USD_AMOUNT.exec(usd.trim().toLowerCase());
  const invalid = new ValidationError('dailyBudget', 'dailyBudgetInvalid');
  if (!match) throw invalid;
  const dollars = Number(match[1]);
  if (!Number.isSafeInteger(dollars) || dollars > 1000) throw invalid;
  const cents = Number((match[2] ?? '').padEnd(2, '0'));
  const micro = dollars * 1_000_000 + cents * 10_000;
  if (micro < MIN_BUDGET_MICRO_USD || micro > MAX_BUDGET_MICRO_USD) throw invalid;
  await writeSetting(BUDGET_KEY, micro);
}
