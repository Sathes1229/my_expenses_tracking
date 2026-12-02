'use client';

import { useEffect } from 'react';
import { signOutAfterIdle } from '@/app/sign-out';
import { refreshEveryMs } from '@/lib/auth/idle';

// Shared by every open tab, so activity in one keeps the others signed in.
const LAST_ACTIVITY_KEY = 'my-expenses:last-activity';
const ACTIVITY_EVENTS = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'scroll'] as const;

function readShared(): number {
  try {
    return Number(localStorage.getItem(LAST_ACTIVITY_KEY)) || 0;
  } catch {
    return 0;
  }
}

function writeShared(at: number): void {
  try {
    localStorage.setItem(LAST_ACTIVITY_KEY, String(at));
  } catch {
    // Private windows can refuse storage; this tab then counts only its own activity.
  }
}

/**
 * Signs the person out after `idleMs` with no pointer, key, scroll or touch in any tab, and keeps the
 * server session going while they are active on a page that sends no requests. A laptop that slept
 * past the limit is signed out by the first check after it wakes.
 */
export function IdleSignOut({ idleMs }: { idleMs: number }) {
  useEffect(() => {
    // The server moves the session's end no more often than this, so pinging more often adds nothing.
    const pingEvery = refreshEveryMs(idleMs);
    let lastHere = Date.now();
    let lastShared = lastHere;
    let lastPing = lastHere;
    let leaving = false;
    writeShared(lastHere);

    const leave = () => {
      if (leaving) return;
      leaving = true;
      void signOutAfterIdle();
    };
    const timedOut = () => Date.now() - Math.max(lastHere, readShared()) >= idleMs;
    const check = () => {
      if (timedOut()) leave();
    };
    const onActivity = () => {
      // Checked before counting: after sleep, the first touch must not reset an expired session.
      if (timedOut()) return leave();
      const now = Date.now();
      lastHere = now;
      // pointermove fires constantly; storing once a second is enough to share it.
      if (now - lastShared >= 1000) {
        lastShared = now;
        writeShared(now);
      }
      if (now - lastPing < pingEvery) return;
      lastPing = now;
      fetch('/api/session', { method: 'POST' })
        .then((res) => {
          if (res.status === 401) leave();
        })
        .catch(() => {
          // Offline for a moment: the next activity tries again, and the server keeps the real limit.
          lastPing = 0;
        });
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') onActivity();
    };

    for (const event of ACTIVITY_EVENTS) window.addEventListener(event, onActivity, { passive: true, capture: true });
    document.addEventListener('visibilitychange', onVisible);
    const timer = window.setInterval(check, pingEvery);
    return () => {
      for (const event of ACTIVITY_EVENTS) window.removeEventListener(event, onActivity, { capture: true });
      document.removeEventListener('visibilitychange', onVisible);
      window.clearInterval(timer);
    };
  }, [idleMs]);

  return null;
}
