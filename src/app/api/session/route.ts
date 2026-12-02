import { stateFromHeaders } from '@/lib/auth/viewer';
import { fromThisApp, refuse } from '@/lib/request-guards';

/**
 * Pinged by the page while the person reads or types (components/idle-sign-out.tsx), so activity
 * that sends no other request still keeps the session going. Reading the session moves its end.
 */
export async function POST(request: Request): Promise<Response> {
  if (!fromThisApp(request)) return refuse(403, 'other_site');
  const state = await stateFromHeaders(request.headers);
  return state ? new Response(null, { status: 204 }) : refuse(401, 'signed_out');
}
