import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '@/db/client';
import { session } from '@/db/schema';
import { POST } from '@/app/api/session/route';
import { createAccount, signIn } from '@/lib/auth/accounts';
import { getAuth } from '@/lib/auth/auth';
import { refreshEveryMs } from '@/lib/auth/idle';
import { sessionIdleMs, slidExpiry } from '@/lib/auth/session-timeout';
import { stateFromHeaders } from '@/lib/auth/viewer';
import { loadEnv } from '@/lib/env';
import { resetDb } from '../helpers/db';
import { sessionHeaders } from '../helpers/session';

const MIN = 60_000;
const envFrom = (vars: Record<string, string>) => loadEnv(vars as NodeJS.ProcessEnv);
let userId: string;

beforeEach(async () => {
  await resetDb();
  userId = (await createAccount({ username: 'siti', displayName: 'Siti', password: 'password1', role: 'member' })).id;
});

const sessionEnds = async () =>
  (await db.select({ expiresAt: session.expiresAt }).from(session).where(eq(session.userId, userId)))[0].expiresAt.getTime();

/** As if the person had been away: the session now ends `ms` from now. */
const endsIn = (ms: number) =>
  db.update(session).set({ expiresAt: new Date(Date.now() + ms) }).where(eq(session.userId, userId));

describe('the idle limit', () => {
  it('is 10 minutes unless SESSION_IDLE_MINUTES says otherwise', () => {
    expect(sessionIdleMs(envFrom({}))).toBe(10 * MIN);
    expect(sessionIdleMs(envFrom({ SESSION_IDLE_MINUTES: '2' }))).toBe(2 * MIN);
  });

  it('refuses a setting that is not a whole number of minutes', () => {
    expect(() => envFrom({ SESSION_IDLE_MINUTES: '0' })).toThrow(/SESSION_IDLE_MINUTES/);
    expect(() => envFrom({ SESSION_IDLE_MINUTES: 'ten' })).toThrow(/SESSION_IDLE_MINUTES/);
  });
});

describe('how often an active session is moved on', () => {
  it('is once a minute for the 10-minute limit, and a quarter of a shorter one', () => {
    expect(refreshEveryMs(10 * MIN)).toBe(MIN);
    expect(refreshEveryMs(MIN)).toBe(15_000);
  });

  it('leaves a 10-minute session alone for its first minute, then moves its end', () => {
    const now = Date.now();
    expect(slidExpiry(new Date(now + 9.5 * MIN), now, 10 * MIN)).toBeNull();
    expect(slidExpiry(new Date(now + 8.9 * MIN), now, 10 * MIN)?.getTime()).toBe(now + 10 * MIN);
  });

  it('still moves a 1-minute session before it runs out', () => {
    const now = Date.now();
    expect(slidExpiry(new Date(now + 50_000), now, MIN)).toBeNull();
    expect(slidExpiry(new Date(now + 40_000), now, MIN)?.getTime()).toBe(now + MIN);
  });
});

describe('signing in', () => {
  it('asks for a cookie that lasts only while the browser is open', async () => {
    const signInUsername = vi.spyOn(getAuth().api, 'signInUsername');
    try {
      await signIn('siti', 'password1', '1.1.1.1');
      expect(signInUsername.mock.calls[0][0]).toMatchObject({ body: { rememberMe: false } });
    } finally {
      signInUsername.mockRestore();
    }
  });

  it('gets a session cookie with no expiry date, so closing the browser ends it', async () => {
    const res = await getAuth().api.signInUsername({
      body: { username: 'siti', password: 'password1', rememberMe: false },
      asResponse: true,
    });
    const cookie = res.headers.getSetCookie().find((c) => c.includes('session_token='));
    expect(cookie).toBeDefined();
    expect(cookie).not.toMatch(/max-age|expires/i);
  });

  it('starts a session that ends 10 minutes later, not after a day', async () => {
    const before = Date.now();
    await signIn('siti', 'password1', '1.1.1.1');
    const ends = await sessionEnds();
    expect(ends).toBeGreaterThanOrEqual(before + 10 * MIN - 1000);
    expect(ends).toBeLessThanOrEqual(Date.now() + 10 * MIN);
  });
});

describe('each signed-in request', () => {
  it('moves the end 10 minutes past now after a quiet spell', async () => {
    const headers = await sessionHeaders('siti', 'password1');
    await endsIn(5 * MIN);
    expect(await stateFromHeaders(headers)).not.toBeNull();
    expect(await sessionEnds()).toBeGreaterThan(Date.now() + 10 * MIN - 2000);
  });

  it('writes at most once a minute', async () => {
    const headers = await sessionHeaders('siti', 'password1');
    await endsIn(10 * MIN - 30_000);
    const before = await sessionEnds();
    await stateFromHeaders(headers);
    expect(await sessionEnds()).toBe(before);
  });

  it('is refused once 10 minutes have passed without activity', async () => {
    const headers = await sessionHeaders('siti', 'password1');
    await endsIn(-1000);
    expect(await stateFromHeaders(headers)).toBeNull();
  });
});

describe('POST /api/session (keep-alive while the person is active on a page)', () => {
  const post = (headers: HeadersInit) => POST(new Request('http://localhost:3100/api/session', { method: 'POST', headers }));

  it('keeps an active session going', async () => {
    const headers = await sessionHeaders('siti', 'password1');
    await endsIn(5 * MIN);
    expect((await post(headers)).status).toBe(204);
    expect(await sessionEnds()).toBeGreaterThan(Date.now() + 9 * MIN);
  });

  it('answers 401 once the session has ended, and without one', async () => {
    const headers = await sessionHeaders('siti', 'password1');
    await endsIn(-1000);
    expect((await post(headers)).status).toBe(401);
    expect((await post({})).status).toBe(401);
  });

  it('refuses a request from another site', async () => {
    const headers = await sessionHeaders('siti', 'password1');
    headers.set('origin', 'https://elsewhere.example');
    expect((await post(headers)).status).toBe(403);
  });
});
