// npx tsx api/_quota.check.ts : what a busy morning costs in Gmail units (made-up Gmail, Google's prices of 1 May 2026).
import assert from 'node:assert';
import { contacts, drafts, read, search, sync, thread, WAITS } from './_gmail';

let asked = new URLSearchParams(), units = 0, refuse = 0, tried = 0;
const mail = (id: string) => ({ id, threadId: 't' + id, historyId: '9', internalDate: '1', labelIds: ['INBOX'], snippet: 's',
  payload: { mimeType: 'text/html', headers: [{ name: 'From', value: 'A <a@b.in>' }, { name: 'To', value: 'c@d.in' }], body: { data: Buffer.from('<p>hi</p>').toString('base64url') } } });
const ids = Array.from({ length: 100 }, (_, i) => String(i));
globalThis.fetch = (async (u: string) => {
  const url = new URL(u), p = url.pathname.replace('/gmail/v1/users/me', ''), full = url.searchParams.get('format') === 'full';
  const out = (b: object, cost = 0, status = 200) => { units += cost; return new Response(JSON.stringify(b), { status }); };
  tried++;
  if (refuse > 0) { refuse--; return out({ error: { message: 'Quota exceeded for quota metric' } }, 0, 429); }
  if (url.host.startsWith('people')) return out({ otherContacts: [{ names: [{ displayName: 'A' }], emailAddresses: [{ value: 'a@b.in' }] }] });
  if (p === '/messages') {
    asked = url.searchParams; const from = Number(asked.get('pageToken') ?? 0), to = from + Number(asked.get('maxResults'));
    return out({ messages: ids.slice(from, to).map((id) => ({ id })), ...(to < ids.length ? { nextPageToken: String(to) } : {}) }, 5);
  }
  if (p === '/drafts') return out({ drafts: ids.slice(0, 50).map((id) => ({ id: 'd' + id, message: { id: 'm' + id } })) }, 5);
  if (p === '/profile') return out({ historyId: '9' }, 1);
  if (p.startsWith('/threads/')) return out({ messages: [mail('x1'), mail('x2')] }, full ? 120 : 40);
  if (p.startsWith('/messages/')) return out(mail(p.split('/')[2]), full ? 60 : 20);
  return out({}, 0, 404);
}) as typeof fetch;
WAITS.fill(5);
const cost = async (what: string, f: () => Promise<unknown>, most: number) => { units = 0; await f(); console.log(`${what}: ${units}`); assert.ok(units <= most, `${what} cost ${units}, at most ${most}`); };

void (async () => {
const ten = (f: () => Promise<unknown>) => () => Promise.all(Array.from({ length: 10 }, f));
await cost('10 people open the same mail', ten(async () => { await thread({ threadId: 't' }, 'k'); await read('x1', 'k'); await read('x2', 'k'); }), 1200);
await cost('10 people fetch the address book', ten(() => contacts('k')), 0);
await cost('10 people open Drafts (50)', ten(() => drafts('k')), 3050);
await cost('10 people run the same search', ten(() => search('gst', 'k', 30)), 1850);
// The app asks for 20 at a time. Page 2 starts where page 1 ended, costs the same, and the last page says there is no more.
let p1!: Awaited<ReturnType<typeof search>>, p2 = p1;
await cost('one search, first 20', async () => { p1 = await search('page', 'z', 20, [], false, '50'); }, 1205);
await cost('its next 20', async () => { p2 = await search('page', 'z', 20, [], false, p1.nextPageToken); }, 1205);
assert.deepEqual([p1.ids[0], p2.ids[0], p2.ids.length, p2.nextPageToken], ['50', '70', 20, '90']);
await cost('the same page again', () => search('page', 'z', 20, [], false, '50'), 5);
await cost('a page the app holds', () => search('page', 'z', 20, ids), 5);
assert.equal((await search('page', 'z', 20, ids, false, '90')).nextPageToken, '');
assert.match(asked.get('q')!, /-in:trash/); await search('x in:trash', 'z', 1, ids); assert.ok(!/-in:trash/.test(asked.get('q')!) && asked.get('includeSpamTrash')); // its folder named = looked in
await cost('typing a name in To', () => search('from:"ram" OR to:"ram" OR cc:"ram"', 'k', 10), 205);
await cost('lost cursor, all held', () => sync('', 14, 'k', ids), 6);
refuse = 2; tried = 0;
assert.equal((await search('late', 'k', 1)).ids.length, 1); assert.equal(tried, 3); // refused twice, then answered
refuse = 99; await assert.rejects(() => search('never', 'k', 1), /busy/); refuse = 0;
assert.equal((await search('late', 'k', 1)).messages.length, 1); // a failure is not remembered
console.log('quota ok');
})();
