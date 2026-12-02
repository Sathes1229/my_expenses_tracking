import { env, type Env } from '@/lib/env';
import { refreshEveryMs } from './idle';

/** How long a signed-in session may sit unused before it ends: 10 minutes unless .env says otherwise. */
export function sessionIdleMs(source: Env = env): number {
  return source.SESSION_IDLE_MINUTES * 60_000;
}

/**
 * The session's new end when it is used now, or null to leave it as stored. An end further away
 * than the idle limit (a fresh or older long-lived session) is pulled in to the limit.
 */
export function slidExpiry(expiresAt: Date, now = Date.now(), idle = sessionIdleMs()): Date | null {
  const left = expiresAt.getTime() - now;
  return left > idle - refreshEveryMs(idle) && left <= idle ? null : new Date(now + idle);
}
