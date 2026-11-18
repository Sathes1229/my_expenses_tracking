import { createHash, timingSafeEqual } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { db } from '@/db/client';
import { transaction, type Tx } from '@/db/transaction';
import { account, session, settings, user } from '@/db/schema';
import { env } from '@/lib/env';
import { ValidationError } from '@/lib/errors';
import { passwordError } from './accounts';
import { getAuth } from './auth';

/** settings key holding the SHA-256 (hex, JSON string) of the last token that was used. */
const USED_TOKEN_KEY = 'ownerReset.usedTokenHash';

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest();

export type OwnerResetResult = 'ok' | 'invalid' | 'used' | 'disabled';

/**
 * Lets the owner set a new password with OWNER_RESET_TOKEN from .env. Each token works once;
 * on success every owner session ends. A too-short password throws before the token is spent.
 */
export async function resetOwnerPassword(token: string, newPassword: string): Promise<OwnerResetResult> {
  const expected = env.OWNER_RESET_TOKEN;
  if (!expected) return 'disabled';

  // Digests have equal length, so timingSafeEqual can compare them without leaking the token.
  const given = sha256(token);
  if (!timingSafeEqual(given, sha256(expected))) return 'invalid';
  const usedValue = JSON.stringify(given.toString('hex'));
  const isUsed = async (q: Tx | typeof db) =>
    (await q.select({ value: settings.value }).from(settings).where(eq(settings.key, USED_TOKEN_KEY)))[0]?.value ===
    usedValue;
  if (await isUsed(db)) return 'used';

  const problem = passwordError(newPassword);
  if (problem) throw new ValidationError('password', problem);

  const [owner] = await db.select({ id: user.id }).from(user).where(eq(user.role, 'owner'));
  if (!owner) throw new Error('There is no owner account to reset.');
  const passwordHash = await (await getAuth().$context).password.hash(newPassword);

  // One transaction under the app's write lock, so two requests with the same token cannot both succeed.
  // Sessions live only in the database (no secondary storage), so deleting the rows signs the owner out.
  return transaction(async (tx): Promise<OwnerResetResult> => {
    if (await isUsed(tx)) return 'used';
    await tx
      .update(account)
      .set({ password: passwordHash })
      .where(and(eq(account.userId, owner.id), eq(account.providerId, 'credential')));
    await tx.update(user).set({ mustChangePassword: false }).where(eq(user.id, owner.id));
    await tx
      .insert(settings)
      .values({ key: USED_TOKEN_KEY, value: usedValue })
      .onConflictDoUpdate({ target: settings.key, set: { value: usedValue } });
    await tx.delete(session).where(eq(session.userId, owner.id));
    return 'ok';
  });
}
