// ---------------------------------------------------------------------------
// Connect (or reconnect) the firm's central Gmail
// ---------------------------------------------------------------------------
// Opened by the app: Control Center > Mail > Reconnect Gmail. Sign in AS THE
// CENTRAL ACCOUNT, allow every permission, done: the new connection is saved in
// Firestore `ops/gmail` (server only) and api/_gmail.ts uses it at once. No
// Vercel step, no redeploy.
//
// This page is safe to leave public: a connection is saved ONLY when Google says
// the visitor signed in as the firm's own mailbox. Anyone else is turned away and
// nothing of theirs is kept or shown. The token is never shown or logged.
// ---------------------------------------------------------------------------

import { mergeDoc } from './_firestore';

const ACCOUNT = (process.env.GMAIL_ACCOUNT || 'cainfo.abhl@gmail.com').toLowerCase();

export const config = { runtime: 'edge' };

const SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/gmail.compose', // delete Gmail drafts; undo send / send later go through a draft
  'https://www.googleapis.com/auth/gmail.modify', // archive / trash a conversation for everyone (24 Nov 2026)
  'https://www.googleapis.com/auth/contacts.readonly', // compose To suggestions: saved contacts
  'https://www.googleapis.com/auth/contacts.other.readonly', // ...and everyone Gmail auto-saved from mail
].join(' ');

const page = (title: string, body: string, status = 200) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><title>${title}</title>
<body style="font:15px/1.5 system-ui;max-width:640px;margin:48px auto;padding:0 16px;color:#111">
<h2 style="margin:0 0 12px">${title}</h2>${body}</body>`,
    { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } },
  );

export default async function handler(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const clientId = process.env.GMAIL_CLIENT_ID;
  const clientSecret = process.env.GMAIL_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return page(
      'Gmail setup — not ready',
      `<p>Set <code>GMAIL_CLIENT_ID</code> and <code>GMAIL_CLIENT_SECRET</code> in Vercel first
       (Settings → Environment Variables), redeploy, then open this page again.
       See README → Gmail for where those come from.</p>`,
      500,
    );
  }
  // Google sends the user back to exactly this URL, so it must be listed as an
  // authorised redirect URI on the OAuth client. Same path, https, no query.
  const redirectUri = `${url.origin}/api/gmail-setup`;

  const code = url.searchParams.get('code');
  const err = url.searchParams.get('error');
  if (err) return page('Gmail setup — refused', `<p>Google said: <b>${err}</b>. Open the page again to retry.</p>`, 400);

  // Step 1: no code yet → send them to Google's consent screen.
  if (!code) {
    const q = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: SCOPES,
      // offline + consent are what make Google hand over a REFRESH token
      // (without `prompt=consent` a second run gets no refresh token at all).
      login_hint: ACCOUNT,
      access_type: 'offline',
      prompt: 'consent',
    });
    return Response.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${q}`, 302);
  }

  // Step 2: back from Google with a code → exchange it once.
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || !data.refresh_token) {
    return page(
      'Gmail setup — no refresh token',
      `<p>Google answered <b>${data.error ?? res.status}</b>${data.error_description ? `: ${data.error_description}` : ''}.</p>
       <p>If there was no error, Google skipped the refresh token because this account already approved the app once.
       Remove the app at <a href="https://myaccount.google.com/permissions">myaccount.google.com/permissions</a> and open this page again.</p>`,
      400,
    );
  }

  // Only the firm's own mailbox, with everything ticked, may replace the connection.
  const prof: any = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
    headers: { authorization: `Bearer ${data.access_token}` },
  }).then((r) => (r.ok ? r.json() : null)).catch(() => null);
  const again = '<p><a href="/api/gmail-setup">Try again</a></p>';
  const granted = String(data.scope ?? '').split(' ');
  if (SCOPES.split(' ').some((s) => !granted.includes(s))) return page('Not connected', `<p>Some permissions were not ticked. Tick all of them.</p>${again}`, 400);
  if (String(prof?.emailAddress ?? '').toLowerCase() !== ACCOUNT) return page('Not connected', `<p>That is not the firm's Gmail. Nothing was changed.</p>${again}`, 403);
  try {
    await mergeDoc('ops', 'gmail', { refreshToken: String(data.refresh_token), at: new Date().toISOString() });
  } catch (e) {
    console.error('[gmail-setup] could not save', e);
    return page('Not connected', `<p>Google agreed, but saving it failed. Nothing was changed.</p>${again}`, 502);
  }
  console.log('[gmail-setup] reconnected');
  return page('Gmail is connected', '<p>You can close this page. Mail syncs again within a minute.</p>');
}
