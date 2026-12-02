import { eq } from 'drizzle-orm';
import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { cache } from 'react';
import { db } from '@/db/client';
import { session, user } from '@/db/schema';
import { isLocale, type Locale } from '@/i18n/locale';
import { ForbiddenError } from '@/lib/errors';
import { getAuth } from './auth';
import { slidExpiry } from './session-timeout';

export type Role = 'owner' | 'member' | 'guest';
export type Viewer = { id: string; role: Role; displayName: string };
export type SessionState = {
  viewer: Viewer;
  mustChangePassword: boolean;
  sessionId: string;
  /** The language picked in Profile; null until the person picks one. */
  locale: Locale | null;
};

/**
 * The session a request's cookie belongs to; null when signed out or removed. Route handlers use it
 * to refuse someone on a temporary password, whom pages send to /change-password first.
 */
export async function stateFromHeaders(requestHeaders: Headers): Promise<SessionState | null> {
  const found = await getAuth().api.getSession({
    headers: requestHeaders,
    query: { disableCookieCache: true },
  });
  if (!found) return null;
  // Role, name and removal come from the user row on every call, so changes apply on the next request.
  const [row] = await db
    .select({
      id: user.id,
      name: user.name,
      role: user.role,
      mustChangePassword: user.mustChangePassword,
      removedAt: user.removedAt,
      locale: user.locale,
    })
    .from(user)
    .where(eq(user.id, found.user.id));
  if (!row || row.removedAt) return null;
  // Any signed-in request is activity: the session now ends SESSION_IDLE_MINUTES from here.
  const newEnd = slidExpiry(new Date(found.session.expiresAt));
  if (newEnd) await db.update(session).set({ expiresAt: newEnd }).where(eq(session.id, found.session.id));
  return {
    viewer: { id: row.id, role: row.role, displayName: row.name },
    mustChangePassword: row.mustChangePassword,
    sessionId: found.session.id,
    locale: isLocale(row.locale) ? row.locale : null,
  };
}

/**
 * The person a request's session cookie belongs to; null when signed out or removed. It does not
 * look at a temporary password, so route handlers use stateFromHeaders instead.
 */
export async function viewerFromHeaders(requestHeaders: Headers): Promise<Viewer | null> {
  return (await stateFromHeaders(requestHeaders))?.viewer ?? null;
}

/** Once per render: the layout and the page both ask. Server actions run it on every call. */
export const getSessionState = cache(
  async (): Promise<SessionState | null> => stateFromHeaders(await headers()),
);

export async function getViewer(): Promise<Viewer | null> {
  return (await getSessionState())?.viewer ?? null;
}

/** Sends anyone signed out to /login, and anyone on a temporary password to /change-password. */
export async function requireViewer(): Promise<Viewer> {
  const state = await getSessionState();
  if (!state) redirect('/login');
  if (state.mustChangePassword) redirect('/change-password');
  return state.viewer;
}

export async function requireOwner(): Promise<Viewer> {
  const viewer = await requireViewer();
  assertOwner(viewer);
  return viewer;
}

/** For lib functions that only the owner may call; pages and actions use requireOwner. */
export function assertOwner(viewer: Viewer): void {
  if (viewer.role !== 'owner') throw new ForbiddenError();
}
