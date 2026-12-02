import type { Metadata } from 'next';
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { connection } from 'next/server';
import { Suspense } from 'react';
import { AuthFrame } from '@/components/auth-frame';
import { fmt } from '@/i18n/format';
import { getMessages } from '@/i18n/server';
import { hasAnyUser } from '@/lib/auth/accounts';
import { getViewer } from '@/lib/auth/viewer';
import { env } from '@/lib/env';
import { LoginForm } from './login-form';

export async function generateMetadata(): Promise<Metadata> {
  return { title: (await getMessages()).auth.login.pageTitle };
}

// The copy follows the visitor's language, read from the request, so the page waits for it.
export const instant = false;

export default async function LoginPage({ searchParams }: PageProps<'/login'>) {
  const { auth: t, common } = await getMessages();
  return (
    <AuthFrame title={common.signIn}>
      <Suspense fallback={null}>
        <SendElsewhere />
      </Suspense>
      <Suspense fallback={null}>
        <IdleNotice searchParams={searchParams} />
      </Suspense>
      <LoginForm />
      <p className="mt-8 text-sm text-muted">{t.login.forgotPassword}</p>
      <Link href="/reset-owner" className="inline-flex min-h-11 items-center text-sm">
        {t.resetOwner.title}
      </Link>
      <p className="mt-12 text-sm text-muted">Developed by Sathes</p>
    </AuthFrame>
  );
}

/** Says why the person is here after the idle limit signed them out (components/idle-sign-out.tsx). */
async function IdleNotice({ searchParams }: Pick<PageProps<'/login'>, 'searchParams'>) {
  if ((await searchParams).reason !== 'idle') return null;
  const { auth: t } = await getMessages();
  return (
    <p role="status" className="mb-6 rounded-control border border-line bg-surface px-3 py-2.5 text-sm text-ink">
      {fmt(t.login.idleSignedOut, { minutes: env.SESSION_IDLE_MINUTES })}
    </p>
  );
}

/** A fresh install goes to setup; someone already signed in goes home. Renders nothing. */
async function SendElsewhere() {
  await connection();
  if (!(await hasAnyUser())) redirect('/setup');
  if (await getViewer()) redirect('/');
  return null;
}
