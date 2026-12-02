'use server';

import { headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { getAuth } from '@/lib/auth/auth';

/** Ends this browser's session; nextCookies clears the cookie. */
export async function signOut(): Promise<void> {
  await getAuth().api.signOut({ headers: await headers() });
  redirect('/login');
}

/** Called by the page after the idle limit; the login page then says why. */
export async function signOutAfterIdle(): Promise<void> {
  try {
    await getAuth().api.signOut({ headers: await headers() });
  } catch {
    // The server may have ended the session already; the person still goes to the login page.
  }
  redirect('/login?reason=idle');
}
