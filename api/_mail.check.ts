// npx tsx api/_mail.check.ts : pictures in a mail become parts of it, and the parts nest correctly.
import assert from 'node:assert';
import { inlinePictures, message } from './_gmail';

const A = Buffer.from('a'.repeat(300)).toString('base64'), B = Buffer.from('second').toString('base64');
const html = `<p>₹ hi <img src="data:image/jpeg;base64,${A}"> <img src='data:image/png;base64,${B}'> <img src="data:image/jpeg;base64,${A}"><img src="https://x.in/a.png"></p>`;
const r = inlinePictures(html);
assert.equal(r.pics.length, 2); // the same picture twice travels once
assert.ok(!r.html.includes('data:') && r.html.includes('https://x.in/a.png'));

const raw = (b: object) => Buffer.from(message({ to: 'a@b.in', subject: 's', body: 't', ...b }).raw, 'base64url').toString('utf8');
const mail = raw({ html, attachments: [{ name: 'x.pdf', mime: 'application/pdf', data: B }] });
for (const x of ['mix', 'alt', 'rel']) assert.equal(mail.split(`--abhl-${x}--`).length, 2, x);
assert.ok(mail.indexOf('--abhl-rel--') < mail.indexOf('--abhl-alt--') && mail.indexOf('--abhl-alt--') < mail.indexOf('x.pdf'));
for (const p of r.pics) assert.ok(mail.includes(`Content-ID: <${p.cid}>`) && mail.includes(`cid:${p.cid}`));
assert.ok(mail.includes('₹'));
assert.ok(!raw({ html: '<p>plain</p>' }).includes('abhl-rel')); // no picture = the mail as before
assert.ok(raw({}).includes('text/plain') && !raw({}).includes('multipart'));
console.log('mail ok');
