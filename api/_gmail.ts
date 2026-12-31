// ---------------------------------------------------------------------------
// Gmail plumbing shared by api/gmail.ts (the door the app calls) and
// api/gmail-push.ts (the endpoint Pub/Sub calls). A file starting with `_`
// is not deployed as a route.
// ---------------------------------------------------------------------------

import { readDoc } from './_firestore';

const GMAIL = 'https://gmail.googleapis.com/gmail/v1/users/me';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

// Hard ceilings, so a bad cursor can never turn into a thousand fetches.
export const MAX_MESSAGES = 100;
export const DEFAULT_DAYS = 14;
const CONCURRENCY = 8;
const MAX_BODY_CHARS = 20_000;

export interface MailMeta {
  id: string;
  threadId: string;
  historyId: string;
  at: string; // ISO datetime from Gmail's internalDate
  dir: 'in' | 'out';
  from: string; // bare address, lower-case
  fromName: string;
  to: string[];
  cc: string[];
  subject: string;
  snippet: string;
  attachments: { name: string; size: number }[];
  messageIdHeader: string; // RFC Message-ID, for threading replies
}

// --- access token ----------------------------------------------------------
// Edge isolates live for a while; caching the short-lived access token in
// module scope saves a token round-trip on most calls. Nothing depends on it
// being there — a cold isolate just fetches a new one.
let cached: { token: string; expiresAt: number } | null = null;
export const passUntil = () => cached?.expiresAt ?? 0;

// The refresh token: the one the Control Center's "Reconnect Gmail" saved (ops/gmail), else the first one, in Vercel.
export async function accessToken(): Promise<string> {
  if (cached && cached.expiresAt > Date.now() + 30_000) return cached.token;
  const saved = await readDoc('ops', 'gmail').then((d) => String(d?.refreshToken ?? ''), (e) => { console.error('[gmail] saved connection not readable', e); return ''; });
  let why: unknown;
  for (const t of [saved, process.env.GMAIL_REFRESH_TOKEN ?? '']) if (t) try { return await exchange(t); } catch (e) { why ??= e; }
  throw why ?? new Error('Gmail is not connected. Open Control Center, Mail, Reconnect Gmail.');
}

async function exchange(refreshToken: string): Promise<string> {
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GMAIL_CLIENT_ID ?? '',
      client_secret: process.env.GMAIL_CLIENT_SECRET ?? '',
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || !data.access_token) {
    // invalid_grant = the refresh token was revoked or expired (an app left in
    // "Testing" on the consent screen expires them after 7 days). The fix is
    // to run /api/gmail-setup again — say so, it is the only likely cause.
    throw new Error(
      `Gmail refused the refresh token (${data.error ?? res.status}). ` +
        `Open Control Center, Mail, Reconnect Gmail.`,
    );
  }
  cached = { token: data.access_token, expiresAt: Date.now() + (data.expires_in ?? 3600) * 1000 };
  return cached.token;
}

// Gmail counts the whole firm as ONE user: 6 000 units a minute (since 1 May 2026). A whole mail = 60, its headers = 20,
// a conversation = 120, a list = 5, history = 2, a send = 100. "Too many" is refused before anything happens, so
// waiting and asking again is safe, for a send too.
export const WAITS = [1500, 4000, 8000];
export async function gmail(path: string, token: string, init: RequestInit = {}): Promise<any> {
  for (let n = 0; ; n++) {
    const res = await fetch(`${GMAIL}${path}`, {
      ...init,
      headers: { ...(init.headers ?? {}), authorization: `Bearer ${token}` },
    });
    if (res.status === 404) return { __notFound: true };
    const data: any = await res.json().catch(() => ({}));
    if (res.ok) return data;
    const why = String(data?.error?.message ?? res.status);
    const busy = res.status === 429 || (res.status === 403 && /quota|rate limit/i.test(why));
    if (busy && n < WAITS.length) { await new Promise((ok) => setTimeout(ok, WAITS[n] * (0.8 + Math.random() * 0.4))); continue; }
    if (busy) console.warn(`[gmail] over the minute's limit: ${path.split('?')[0]}`);
    throw new Error(busy ? 'Gmail is busy. Try again in a minute.' : `Gmail ${path.split('?')[0]} failed: ${why}`);
  }
}

// One whole mail, kept in this server's memory for 10 minutes and shared by everyone: ten people opening the same
// mail, or a search finding it again, is one fetch. A mail never changes; its labels and file ids do, hence only 10.
const held = new Map<string, { at: number; msg: Promise<any> }>();
const HOLD_MS = 10 * 60_000, HOLD_MAX = 300;
function hold(id: string, msg: Promise<any>): Promise<any> {
  held.delete(id); held.set(id, { at: Date.now(), msg });
  if (held.size > HOLD_MAX) held.delete(held.keys().next().value as string);
  msg.then((m) => { if (m.__notFound) held.delete(id); }, () => held.delete(id));
  return msg;
}
export function whole(id: string, token: string): Promise<any> {
  const hit = held.get(id);
  return hit && Date.now() - hit.at < HOLD_MS ? hit.msg : hold(id, gmail(`/messages/${encodeURIComponent(id)}?format=full`, token));
}

// --- reading -----------------------------------------------------------------

// "Ram Kumar <ram@x.com>" → { name: 'Ram Kumar', email: 'ram@x.com' }
function parseAddress(raw: string): { name: string; email: string } {
  const m = /^\s*"?([^"<]*)"?\s*<([^>]+)>\s*$/.exec(raw);
  if (m) return { name: m[1].trim(), email: m[2].trim().toLowerCase() };
  return { name: '', email: raw.trim().toLowerCase() };
}

function splitAddresses(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => parseAddress(s).email)
    .filter(Boolean);
}

// The MIME parts tree, flattened (root first) so every reader is a .find/.filter.
const parts = (p: any, out: any[] = []): any[] => {
  if (p) { out.push(p); for (const c of p.parts ?? []) parts(c, out); }
  return out;
};
const cidOf = (p: any): string | undefined =>
  (p.headers ?? []).find((h: any) => h.name.toLowerCase() === 'content-id')?.value?.replace(/[<>]/g, '');

// A real attachment is any part that carries a filename. Inline images in
// signatures come along too — they are small and honest, and filtering by
// mime would drop a client's photo of a challan.
const attachmentsOf = (payload: any) =>
  parts(payload).filter((p) => p.filename).map((p) => ({ name: String(p.filename), size: Number(p.body?.size ?? 0) }));

function toMeta(msg: any, keepAway = false): MailMeta | null {
  const labels: string[] = msg.labelIds ?? [];
  // Drafts, spam and bin are not "mail that came". Chats never were.
  // (A conversation opened from the app's Bin or Spam folder still shows its mail.)
  if (labels.some((l) => l === 'DRAFT' || (l === 'SPAM' && !keepAway) || (l === 'TRASH' && !keepAway) || l === 'CHAT')) return null;
  const headers: { name: string; value: string }[] = msg.payload?.headers ?? [];
  const h = (name: string) =>
    headers.find((x) => x.name.toLowerCase() === name.toLowerCase())?.value ?? '';
  const from = parseAddress(h('From'));
  return {
    id: String(msg.id),
    threadId: String(msg.threadId),
    historyId: String(msg.historyId ?? ''),
    at: new Date(Number(msg.internalDate ?? Date.now())).toISOString(),
    dir: labels.includes('SENT') ? 'out' : 'in',
    from: from.email,
    fromName: from.name,
    to: splitAddresses(h('To')),
    cc: splitAddresses(h('Cc')),
    subject: h('Subject') || '(no subject)',
    snippet: String(msg.snippet ?? ''),
    attachments: attachmentsOf(msg.payload),
    messageIdHeader: h('Message-ID'),
  };
}

// Fetch N messages a few at a time. The whole document (body included) comes
// down to this function and only the metadata goes out — see the header note.
// Any real failure (quota, 5xx) fails the WHOLE call: skipping the mail and
// handing back a newer cursor would lose it for good, because the next sync
// starts after it. Failing keeps the old cursor, so the next run retries.
// The queue is dropped on the first failure — no point spending more quota.
export async function fetchMessages(ids: string[], token: string, spam = false, get = (id: string) => whole(id, token)): Promise<MailMeta[]> {
  const out: MailMeta[] = [];
  const queue = [...ids];
  let failed: Error | null = null;
  const worker = async () => {
    while (queue.length && !failed) {
      const id = queue.shift()!;
      try {
        const msg = await get(id);
        if (msg.__notFound) continue; // deleted between listing and fetching
        const meta = toMeta(msg, spam);
        if (meta) out.push(meta);
      } catch (err) {
        failed = failed ?? (err as Error);
      }
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  if (failed) throw failed;
  return out.sort((a, b) => (a.at < b.at ? 1 : -1));
}

// Gmail's own search (the same syntax as its search box: "from:x has:attachment
// TDS notice"). Gmail already indexes every mail, so nothing is stored by us.
// `known` = ids the app already holds: listed (ids) but not fetched again. One shared Gmail
// account = ONE user's per-minute quota for the whole firm, so a re-fetch is never free.
// `pageToken` = the last answer's `nextPageToken`: the next page. '' there = no more.
// The office store (Timesheet backend/mail.mjs `search`) must ask Gmail in the same words: a page may come from either.
export async function search(q: string, token: string, max = 30, known: string[] = [], spam = false, pageToken = ''): Promise<{ messages: MailMeta[]; ids: string[]; nextPageToken: string }> {
  const text = q.trim().slice(0, 500);
  if (!text) return { messages: [], ids: [], nextPageToken: '' };
  const away = spam || /(?<!-)\bin:(spam|trash|anywhere)\b/i.test(text); // asked for by name: then they are not left out
  const n = Math.min(30, Math.max(1, Math.floor(max) || 30)); // 60 units per mail fetched
  const params = new URLSearchParams({ maxResults: String(n), q: spam ? `${text} in:spam` : away ? `${text} -in:draft` : `${text} -in:spam -in:trash -in:draft`, ...(away ? { includeSpamTrash: 'true' } : {}), ...(pageToken ? { pageToken } : {}) });
  const list = await gmail(`/messages?${params}`, token);
  const ids: string[] = (list.messages ?? []).map((m: any) => String(m.id));
  const have = new Set(known);
  // The To box looking for a person needs names only: headers (20 units), not whole mails (60).
  const people = /^from:"([^"]*)" OR to:"\1" OR cc:"\1"$/.test(text);
  const names = (id: string) => gmail(`/messages/${id}?format=metadata`, token);
  return { messages: await fetchMessages(ids.filter((id) => !have.has(id)), token, away, people ? names : undefined), ids, nextPageToken: String(list.nextPageToken ?? '') };
}

// Message ids added since Gmail's change cursor, plus the cursor to hold next.
// null when Gmail has forgotten the cursor (they expire after about a week).
export async function historySince(historyId: string, token: string): Promise<{ ids: string[]; newest: string } | null> {
  const ids = new Set<string>();
  let newest = historyId;
  let pageToken = '';
  for (let page = 0; page < 10; page++) {
    const q = new URLSearchParams({ startHistoryId: historyId, historyTypes: 'messageAdded', maxResults: '500' });
    if (pageToken) q.set('pageToken', pageToken);
    const data = await gmail(`/history?${q}`, token);
    if (data.__notFound) return null;
    if (data.historyId) newest = String(data.historyId);
    for (const h of data.history ?? []) for (const a of h.messagesAdded ?? []) if (a.message?.id) ids.add(a.message.id);
    pageToken = data.nextPageToken ?? '';
    if (!pageToken) break;
  }
  return { ids: [...ids], newest };
}

// `known` = ids the app already holds (another manager's device synced them first): not re-fetched.
export async function sync(historyId: string, days: number, token: string, known: string[] = []) {
  // --- incremental: what changed since the cursor ------------------------
  const since = historyId ? await historySince(historyId, token) : null;
  if (since) {
    const have = new Set(known);
    const messages = await fetchMessages(since.ids.filter((id) => !have.has(id)).slice(0, MAX_MESSAGES), token);
    return { historyId: since.newest, messages, full: false };
  }

  // --- full: the newest mail of the last N days --------------------------
  const q = new URLSearchParams({
    maxResults: String(MAX_MESSAGES),
    q: `newer_than:${days}d -in:spam -in:trash -in:draft`,
  });
  const [list, profile] = await Promise.all([
    gmail(`/messages?${q}`, token),
    gmail('/profile', token),
  ]);
  const ids: string[] = (list.messages ?? []).map((m: any) => String(m.id));
  const have = new Set(known); // a lost cursor must not re-fetch what the app holds: 100 mails = the whole minute's 6 000
  const messages = await fetchMessages(ids.filter((id) => !have.has(id)), token);
  return { historyId: String(profile.historyId ?? ''), messages, full: true };
}

// --- sending -----------------------------------------------------------------

// Base64url of a UTF-8 string, which is what messages.send wants.
function b64url(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// RFC 2047 so a subject like "Documents — ₹ TDS" survives the wire.
const encodeHeader = (s: string) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${btoa(unescape(encodeURIComponent(s)))}?=`);

export async function send(body: any, token: string) {
  const res = await gmail('/messages/send', token, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(message(body)),
  });
  return { id: String(res.id), threadId: String(res.threadId) };
}

// Undo send / Send later (app: mail/outbox.ts): the mail is saved as a Gmail
// draft first, then sent by id after 30 s or at the chosen time. Needs gmail.compose.
export async function draftCreate(body: any, token: string) {
  const res = await gmail('/drafts', token, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ message: message(body) }),
  });
  return { id: String(res.id), messageId: String(res.message?.id ?? '') };
}
export async function draftSend(id: string, token: string) {
  const res = await gmail('/drafts/send', token, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id }),
  });
  if (res.__notFound) throw new Error('That mail was already sent or cancelled');
  return { id: String(res.id), threadId: String(res.threadId) };
}

// Pictures written into the mail arrive as data: links, which Gmail and Outlook refuse to show. Each one
// becomes a part of the mail itself and the text points at it (cid:), the way Gmail sends its own.
export function inlinePictures(html: string): { html: string; pics: { cid: string; mime: string; data: string }[] } {
  const pics: { cid: string; mime: string; data: string }[] = [];
  const out = html.replace(/\bsrc=(["'])data:(image\/(?:png|jpe?g|gif|webp));base64,([A-Za-z0-9+/=]+)\1/gi, (_m, q: string, mime: string, data: string) => {
    let pic = pics.find((x) => x.data === data);
    if (!pic) pics.push(pic = { cid: `pic${pics.length + 1}.${data.length}@abhl`, mime: mime.toLowerCase(), data });
    return `src=${q}cid:${pic.cid}${q}`;
  });
  return { html: out, pics };
}

// The raw MIME message (+ thread) that messages.send and drafts.create both take.
export function message(body: any): { raw: string; threadId?: string } {
  const to = String(body.to ?? '').trim();
  const cc = String(body.cc ?? '').trim();
  const subject = String(body.subject ?? '').trim();
  const text = String(body.body ?? '');
  if (!to) throw new Error('`to` is required');
  if (!subject) throw new Error('`subject` is required');
  if (text.length > MAX_BODY_CHARS) throw new Error(`Body too long (limit ${MAX_BODY_CHARS} characters)`);

  const { html, pics } = inlinePictures(body.html ? String(body.html) : '');
  // a reply/forward carries the quoted original, so the HTML cap is well above the text one
  if (html.length > 400_000) throw new Error('HTML too long');
  const files: { name: string; mime?: string; data: string }[] = Array.isArray(body.attachments) ? body.attachments : [];
  const bcc = String(body.bcc ?? '').trim();

  // The readable part: text only, or text + HTML (clients pick the richer one).
  const lines = (s: string) => s.replace(/(.{76})/g, '$1\r\n');
  const htmlPart = ['Content-Type: text/html; charset="UTF-8"', 'Content-Transfer-Encoding: 8bit', '', html];
  const shown = pics.length
    ? ['Content-Type: multipart/related; boundary="abhl-rel"', '', '--abhl-rel', ...htmlPart,
        ...pics.flatMap((x, i) => ['--abhl-rel', `Content-Type: ${x.mime}`, `Content-ID: <${x.cid}>`,
          `Content-Disposition: inline; filename="picture${i + 1}.${x.mime.split('/')[1].replace('jpeg', 'jpg')}"`,
          'Content-Transfer-Encoding: base64', '', lines(x.data)]),
        '--abhl-rel--']
    : htmlPart;
  const alt = html
    ? ['Content-Type: multipart/alternative; boundary="abhl-alt"', '',
        '--abhl-alt', 'Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: 8bit', '', text,
        '--abhl-alt', ...shown,
        '--abhl-alt--']
    : ['Content-Type: text/plain; charset="UTF-8"', 'Content-Transfer-Encoding: 8bit', '', text];
  // With files the whole thing is wrapped in multipart/mixed.
  const content = files.length
    ? ['Content-Type: multipart/mixed; boundary="abhl-mix"', '', '--abhl-mix', ...alt,
        ...files.flatMap((f) => ['--abhl-mix',
          `Content-Type: ${f.mime || 'application/octet-stream'}; name="${encodeHeader(f.name)}"`,
          `Content-Disposition: attachment; filename="${encodeHeader(f.name)}"`,
          'Content-Transfer-Encoding: base64', '', lines(String(f.data))]),
        '--abhl-mix--']
    : alt;

  const headers = [
    `To: ${to}`,
    cc ? `Cc: ${cc}` : '',
    bcc ? `Bcc: ${bcc}` : '',
    `Subject: ${encodeHeader(subject)}`,
    body.inReplyTo ? `In-Reply-To: ${body.inReplyTo}` : '',
    body.inReplyTo ? `References: ${body.inReplyTo}` : '',
    'MIME-Version: 1.0',
  ].filter(Boolean);
  const raw = [...headers, ...content].join('\r\n');

  const payload: { raw: string; threadId?: string } = { raw: b64url(raw) };
  if (body.threadId) payload.threadId = String(body.threadId);
  return payload;
}

// --- a whole conversation, Gmail-style (app: MailThread) ------------------------
// By thread id, or by any one message's id (a shared mail card only knows that).
// Metadata only, like sync; bodies come one by one through read().
export async function thread(q: { threadId?: string; id?: string }, token: string): Promise<{ threadId: string; messages: MailMeta[] }> {
  let threadId = String(q.threadId ?? '');
  if (!threadId && q.id) {
    const m = await gmail(`/messages/${encodeURIComponent(String(q.id))}?format=minimal`, token);
    if (m.__notFound) throw new Error('That mail is no longer in Gmail');
    threadId = String(m.threadId);
  }
  if (!threadId) throw new Error('`threadId` or `id` is required');
  const t = await gmail(`/threads/${encodeURIComponent(threadId)}?format=full`, token);
  for (const m of t.messages ?? []) hold(String(m.id), Promise.resolve(m)); // it brought every mail whole: opening them is free
  if (t.__notFound) throw new Error('That conversation is no longer in Gmail');
  const messages = (t.messages ?? []).map((m: any) => toMeta(m, true)).filter(Boolean) as MailMeta[];
  return { threadId, messages: messages.sort((a, b) => (a.at < b.at ? -1 : 1)) };
}

// --- archive / trash / report a conversation for everyone (needs gmail.modify) -----------
export async function modify(threadId: string, what: string, token: string) {
  const path = `/threads/${encodeURIComponent(threadId)}`;
  const req = what === 'trash' ? [`${path}/trash`, {}]
    : what === 'untrash' ? [`${path}/untrash`, {}]
      : what === 'archive' ? [`${path}/modify`, { removeLabelIds: ['INBOX'] }]
        : what === 'unarchive' ? [`${path}/modify`, { addLabelIds: ['INBOX'] }]
          : what === 'spam' ? [`${path}/modify`, { addLabelIds: ['SPAM'], removeLabelIds: ['INBOX'] }]
            : what === 'unspam' ? [`${path}/modify`, { addLabelIds: ['INBOX'], removeLabelIds: ['SPAM'] }]
              : null;
  if (!req) throw new Error('`what` must be archive, unarchive, trash, untrash, spam or unspam');
  const res = await fetch(`${GMAIL}${req[0]}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(req[1]),
  });
  if (res.status === 403) throw new Error('Reconnect Gmail once (/api/gmail-setup) to let the app archive and trash');
  if (!res.ok && res.status !== 404) throw new Error(`Gmail ${what} failed: ${res.status}`);
  return { ok: true };
}


// Ask Gmail to publish "something changed" to our Pub/Sub topic. Lasts 7 days,
// so the app re-calls this daily (see useMailSync). Returns Gmail's current
// history cursor, which the push handler starts from.
export async function watch(token: string): Promise<{ historyId: string; expiration: string }> {
  const topicName = process.env.GMAIL_PUSH_TOPIC;
  if (!topicName) throw new Error('GMAIL_PUSH_TOPIC is not set');
  const res = await gmail('/watch', token, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ topicName }),
  });
  return { historyId: String(res.historyId ?? ''), expiration: String(res.expiration ?? '') };
}


// --- reading one mail's body, on demand -----------------------------------------
// Nothing here is stored: the app shows it in a sandboxed frame and forgets it.
const dec = (d: string) => {
  const b = atob(d.replace(/-/g, '+').replace(/_/g, '/'));
  return new TextDecoder().decode(Uint8Array.from(b, (c) => c.charCodeAt(0)));
};
const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export async function read(id: string, token: string): Promise<{ html: string; attachments: { name: string; mime: string; size: number; attachmentId: string }[] }> {
  const msg = await whole(id, token);
  if (msg.__notFound) throw new Error('That mail is no longer in Gmail');
  const all = parts(msg.payload);
  const findPart = (mime: string) => all.find((p) => p.mimeType === mime && p.body?.data);
  const h = findPart('text/html');
  const t = findPart('text/plain');
  const rawHtml = h ? dec(h.body.data) : '';
  let html = h
    ? rawHtml
    : `<div style="white-space:pre-wrap;font-family:Arial,sans-serif;font-size:14px">${esc(t ? dec(t.body.data) : String(msg.snippet ?? ''))}</div>`;
  const isInlineImage = (p: any) => cidOf(p) && p.body?.attachmentId && String(p.mimeType).startsWith('image/');
  // Pictures embedded in the mail (cid:) only exist inside Gmail — inline them
  // as data: URIs so the signature logo shows. Capped, so one mail can't balloon.
  for (const part of all.filter(isInlineImage).slice(0, 8)) {
    const cid = cidOf(part);
    if (!html.includes(`cid:${cid}`) || Number(part.body.size) > 400_000) continue;
    const a = await gmail(`/messages/${encodeURIComponent(id)}/attachments/${part.body.attachmentId}`, token);
    if (a.data) html = html.split(`cid:${cid}`).join(`data:${part.mimeType};base64,${a.data.replace(/-/g, '+').replace(/_/g, '/')}`);
  }
  // Real attachments; pictures already drawn inside the mail (cid) are skipped.
  const attachments = all
    .filter((p) => p.filename && p.body?.attachmentId && !(isInlineImage(p) && rawHtml.includes(`cid:${cidOf(p)}`)))
    .map((p) => ({ name: String(p.filename), mime: String(p.mimeType ?? ''), size: Number(p.body.size ?? 0), attachmentId: String(p.body.attachmentId) }));
  return { html, attachments };
}

// One attachment's bytes, as standard base64 (the browser turns it into a download).
export async function attachment(id: string, attachmentId: string, token: string): Promise<{ data: string }> {
  const a = await gmail(`/messages/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attachmentId)}`, token);
  if (a.__notFound || !a.data) throw new Error('Attachment not found');
  return { data: String(a.data).replace(/-/g, '+').replace(/_/g, '/') };
}


// --- the shared Gmail's drafts (the app's Drafts tab shows them beside its own) ---
// Listing needs only gmail.readonly; deleting one needs gmail.compose (added to the
// setup scopes 16 Nov 2026 — until the connection is redone, Delete says so).
export interface GmailDraft { id: string; messageId: string; threadId: string; to: string; cc: string; subject: string; snippet: string; at: string; files: string[] }
// `known` = message ids the app already shows: an edited draft gets a new message id, so a
// known one is unchanged and comes back as { id, messageId, keep: true } (no fetch, no quota).
export async function drafts(token: string, max = 50, known: string[] = []): Promise<(GmailDraft | { id: string; messageId: string; keep: true })[]> {
  const list = await gmail(`/drafts?maxResults=${Math.min(100, max)}`, token);
  const have = new Set(known);
  const out: (GmailDraft | { id: string; messageId: string; keep: true })[] = [];
  for (const d of list.drafts ?? []) {
    if (d.message?.id && have.has(String(d.message.id))) { out.push({ id: String(d.id), messageId: String(d.message.id), keep: true }); continue; }
    const m = await whole(String(d.message?.id ?? ''), token); // the draft's mail: an edit gives it a new id
    if (m.__notFound) continue;
    const h = (n: string) => String((m.payload?.headers ?? []).find((x: any) => x.name.toLowerCase() === n)?.value ?? '');
    out.push({
      id: String(d.id), messageId: String(m.id), threadId: String(m.threadId ?? ''),
      to: h('to'), cc: h('cc'), subject: h('subject'), snippet: String(m.snippet ?? ''),
      at: new Date(Number(m.internalDate ?? Date.now())).toISOString(),
      files: parts(m.payload).filter((p) => p.filename && p.body?.attachmentId).map((p) => String(p.filename)),
    });
  }
  return out;
}
export async function deleteDraft(id: string, token: string) {
  const res = await fetch(`${GMAIL}/drafts/${encodeURIComponent(id)}`, { method: 'DELETE', headers: { authorization: `Bearer ${token}` } });
  if (res.status === 403) throw new Error('Reconnect Gmail once (/api/gmail-setup) to let the app delete Gmail drafts');
  if (!res.ok && res.status !== 404) throw new Error(`Gmail draft delete failed: ${res.status}`);
  return { ok: true };
}

// --- address book for the app's compose To box ---------------------------------
// Google Contacts + "Other contacts" (everyone Gmail auto-saved from mail) + the
// From/To/Cc of the newest mails. The People API needs contacts.readonly and
// contacts.other.readonly (setup scopes, 20 Nov 2026); until Gmail is reconnected
// those two fail quietly and only the mail scan answers.
export interface Person { name: string; email: string; photo?: string }
const PEOPLE = 'https://people.googleapis.com/v1';
async function peoplePages(path: string, key: string, token: string): Promise<Person[]> {
  const out: Person[] = [];
  let pageToken = '';
  for (let i = 0; i < 5; i++) { // ponytail: 5 000 per list; raise if the firm ever has more
    const res = await fetch(`${PEOPLE}${path}&pageSize=1000${pageToken ? `&pageToken=${pageToken}` : ''}`, { headers: { authorization: `Bearer ${token}` } });
    if (!res.ok) break; // no scope yet (403) — the mail scan still answers
    const data: any = await res.json();
    for (const p of data[key] ?? []) {
      const name = String(p.names?.[0]?.displayName ?? '');
      // Google draws a letter for people with no picture (default: true) — the app draws its own initials.
      const photo = (p.photos ?? []).find((x: any) => x.url && !x.default)?.url as string | undefined;
      for (const e of p.emailAddresses ?? []) if (e.value) out.push({ name, email: String(e.value).toLowerCase(), ...(photo ? { photo } : {}) });
    }
    pageToken = data.nextPageToken ?? '';
    if (!pageToken) break;
  }
  return out;
}
// Asked by every device once a day: one answer serves the firm for 6 hours.
let book: { at: number; people: Promise<Person[]> } | null = null;
export function contacts(token: string): Promise<Person[]> {
  if (book && Date.now() - book.at < 6 * 3600_000) return book.people;
  const mine = book = { at: Date.now(), people: readContacts(token) };
  mine.people.then((l) => { if (!l.length && book === mine) book = null; }, () => { if (book === mine) book = null; });
  return mine.people;
}
// ponytail: the 100 newest mails are scanned (2 000 units) only when Google Contacts gave nothing; the app adds its own mails' people.
async function readContacts(token: string, scan = 100): Promise<Person[]> {
  const fromMail = async () => {
    const list = await gmail(`/messages?maxResults=${scan}&q=${encodeURIComponent('-in:spam -in:trash -in:chats')}`, token);
    const ids: string[] = (list.messages ?? []).map((m: any) => String(m.id));
    const out: Person[] = [];
    const worker = async () => {
      while (ids.length) {
        const m = await gmail(`/messages/${ids.shift()}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Cc`, token).catch(() => null);
        for (const h of m?.payload?.headers ?? []) {
          for (const raw of String(h.value ?? '').split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)) {
            const a = parseAddress(raw);
            if (a.email.includes('@')) out.push({ name: a.name.replace(/^"|"$/g, ''), email: a.email });
          }
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    return out;
  };
  const lists = await Promise.all([
    peoplePages('/people/me/connections?personFields=names,emailAddresses,photos', 'connections', token),
    peoplePages('/otherContacts?readMask=names,emailAddresses,photos', 'otherContacts', token),
  ]);
  if (!lists.some((l) => l.length)) lists.push(await fromMail().catch(() => [] as Person[]));
  // One row per address; a saved contact's name wins over a mail header's.
  const by = new Map<string, Person>();
  for (const p of lists.flat()) {
    const o = by.get(p.email);
    if (!o) by.set(p.email, p);
    else by.set(p.email, { ...o, name: o.name || p.name, ...(o.photo || p.photo ? { photo: o.photo || p.photo } : {}) });
  }
  return [...by.values()];
}
