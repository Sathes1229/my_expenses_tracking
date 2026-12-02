/**
 * How often an active session is moved on: by the server on a request, and by the page's
 * keep-alive. Once a minute, or a quarter of a shorter limit, so it always lands before the end.
 * Kept free of server imports, since the page uses it too.
 */
export function refreshEveryMs(idleMs: number): number {
  return Math.min(60_000, Math.floor(idleMs / 4));
}
