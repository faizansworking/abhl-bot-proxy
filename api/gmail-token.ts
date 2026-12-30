// Lends the office server a one-hour Google pass for the firm's mailbox, so ONE fetcher (Timesheet backend/mail.mjs) reads
// Gmail for everyone. The lasting key stays here. Called server to server only: MAIL_KEY (32+ characters, same value on both), no CORS.
import { accessToken, passUntil } from './_gmail';

export const config = { runtime: 'edge' };
const no = { 'content-type': 'application/json', 'cache-control': 'no-store' };

const same = async (a: string, b: string) => { // equal time whatever differs
  const h = async (s: string) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  const [x, y] = await Promise.all([h(a), h(b)]);
  return x.reduce((n, v, i) => n | (v ^ y[i]), 0) === 0;
};

export default async function handler(req: Request): Promise<Response> {
  const key = process.env.MAIL_KEY ?? '';
  if (req.method !== 'POST' || key.length < 32 || !(await same(req.headers.get('x-mail-key') ?? '', key))) return new Response('{"error":"Forbidden"}', { status: 403, headers: no });
  try {
    return new Response(JSON.stringify({ token: await accessToken(), expiresAt: passUntil() }), { headers: no });
  } catch (err) {
    return new Response(JSON.stringify({ error: (err as Error).message }), { status: 502, headers: no });
  }
}
