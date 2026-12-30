// Tests for the security-fixed webhook + download + origin check. Mock D1 in memory.
import { onRequestPost as hook } from '../functions/api/stripe-webhook.js';
import { onRequestGet as download } from '../functions/api/download.js';
import { onRequestPost as createMain } from '../functions/api/create-checkout.js';
import { onRequestPost as createUsb } from '../functions/api/create-usb-checkout.js';
import { onRequestPost as subscribe } from '../functions/api/subscribe.js';
import { onRequestGet as confirmGet, onRequestPost as confirmPost } from '../functions/api/confirm.js';

let pass = 0, fail = 0;
const ok = (name, cond) => { cond ? pass++ : fail++; console.log((cond ? 'PASS' : 'FAIL') + ' ' + name); };

// ---- mock D1 ----
const rows = new Map(); // session_id -> row
const subs = new Map();
function makeStmt(sql) {
  return { bind(...args) { return {
    async first() {
      if (sql.startsWith('SELECT email, status, token_expires FROM subscribers')) return [...subs.values()].find(r => r.token === args[0]) || null;
      if (sql.startsWith('SELECT download_count')) {
        const [token] = args;
        for (const r of rows.values()) if (r.download_token === token && r.kind === 'itggd_library')
          return { download_count: r.download_count, token_expires: r.token_expires };
        return null;
      }
      return null;
    },
    async run() {
      if (sql.startsWith('INSERT OR IGNORE INTO orders')) {
        const [session_id, kind, test, email, name, address_json, order_ref, download_token, token_expires] = args;
        if (rows.has(session_id)) return { meta: { changes: 0 } };
        rows.set(session_id, { session_id, kind, test, email, name, address_json, order_ref, download_token, token_expires, download_count: 0, status: 'queued' });
        return { meta: { changes: 1 } };
      }
      if (sql.startsWith('UPDATE orders SET download_count=download_count+1 WHERE download_token=? AND download_count<10')) {
        const [token] = args;
        for (const r of rows.values()) if (r.download_token === token && r.download_count < 10) { r.download_count++; return { meta: { changes: 1 } }; }
        return { meta: { changes: 0 } };
      }
      if (sql.startsWith('INSERT OR IGNORE INTO subscribers')) { const [email, source, test] = args; if (!subs.has(email)) subs.set(email, { email, source, test, status: 'pending' }); return { meta: { changes: 1 } }; }
      if (sql.startsWith('UPDATE subscribers SET token=?')) { const [token, exp, email, cutoff] = args; const r = subs.get(email); if (!r || r.status !== 'pending' || !(r.token_expires == null || r.token_expires < cutoff)) return { meta: { changes: 0 } }; r.token = token; r.token_expires = exp; return { meta: { changes: 1 } }; }
      if (sql.startsWith('UPDATE subscribers SET token_expires=NULL')) { subs.get(args[0]).token_expires = null; return { meta: { changes: 1 } }; }
      if (sql.startsWith("UPDATE subscribers SET status='confirmed'")) { const r = [...subs.values()].find(x => x.token === args[0] && x.status === 'pending'); if (r) r.status = 'confirmed'; return { meta: { changes: r ? 1 : 0 } }; }
      if (sql.startsWith('UPDATE orders SET status=')) { const [status, sid] = args; rows.get(sid).status = status; return { meta: { changes: 1 } }; }
      throw new Error('unexpected SQL: ' + sql);
    }
  }; } };
}
const DB = { prepare: makeStmt };

// ---- mock outbound fetch (Resend) ----
let mails = [];
globalThis.fetch = async (url, opts) => { mails.push({ url, body: String(opts?.body || '') }); return { ok: true, json: async () => ({ url: 'https://checkout.stripe.com/test' }), text: async () => '[SUCCESS]' }; };

// ---- signed event helper ----
const secret = 'whsec_test';
async function sign(evtObj, tsOffset = 0, sigSecret = secret) {
  const evt = JSON.stringify(evtObj);
  const t = Math.floor(Date.now() / 1000) + tsOffset;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(sigSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(t + '.' + evt)))].map(b => b.toString(16).padStart(2, '0')).join('');
  return { evt, header: `t=${t},v1=${sig}`, sig };
}
const mk = (evt, header) => new Request('https://x/hook', { method: 'POST', body: evt, headers: { 'stripe-signature': header } });
const env = { STRIPE_WEBHOOK_SECRET: secret, DB, RESEND_API_KEY: 're_x', MAIL_FROM: 'a@b.test', TEST_SINK: 'delivered@resend.dev', SITE_URL: 'https://site.test' };

const libEvt = sid => ({ type: 'checkout.session.completed', data: { object: { id: sid, livemode: false, payment_status: 'paid', metadata: { kind: 'itggd_library' }, customer_details: { email: 'buyer@test.dev' } } } });

// 1. valid library event -> ok, row, token, mail to sink
let s = await sign(libEvt('cs_a'));
let r = await hook({ request: mk(s.evt, s.header), env });
ok('valid event -> 200', r.status === 200);
const rowA = rows.get('cs_a');
ok('row inserted with 64-hex token + 7d expiry', !!rowA && /^[a-f0-9]{64}$/.test(rowA.download_token) && rowA.token_expires > Date.now()/1000 + 6*86400);
ok('mail went to test sink, not buyer', mails.length === 1 && mails[0].body.includes('delivered@resend.dev') && !mails[0].body.includes('buyer@test.dev'));
ok('delivery mail carries the token link', mails[0].body.includes('/api/download?token=' + rowA.download_token));
ok('status emailed', rowA.status === 'emailed');

// 2. replay -> duplicate, no second mail
r = await hook({ request: mk(s.evt, s.header), env });
ok('replay -> duplicate, no new mail', (await r.text()) === 'duplicate' && mails.length === 1);

// 3. bad signature -> 400
r = await hook({ request: mk(s.evt, 't=1,v1=deadbeef'), env });
ok('bad sig -> 400', r.status === 400);

// 4. wrong secret -> 400
let bad = await sign(libEvt('cs_b'), 0, 'whsec_wrong');
r = await hook({ request: mk(bad.evt, bad.header), env });
ok('wrong secret -> 400, no row', r.status === 400 && !rows.has('cs_b'));

// 5. old timestamp -> 400
let old = await sign(libEvt('cs_c'), -600);
r = await hook({ request: mk(old.evt, old.header), env });
ok('stale timestamp -> 400', r.status === 400);

// 6. tampered payload (valid header, changed body) -> 400
r = await hook({ request: mk(s.evt.replace('cs_a', 'cs_z'), s.header), env });
ok('tampered body -> 400', r.status === 400);

// 7. unpaid session -> ignored, no fulfillment
let un = await sign({ type: 'checkout.session.completed', data: { object: { id: 'cs_unpaid', livemode: false, payment_status: 'unpaid', metadata: { kind: 'itggd_library' }, customer_details: { email: 'x@y.dev' } } } });
r = await hook({ request: mk(un.evt, un.header), env });
ok('unpaid -> ignored, no row', (await r.text()) === 'ignored' && !rows.has('cs_unpaid'));

// 8. header with two v1 values (rotation) -> accepted when one matches
const hdr2 = `t=${Math.floor(Date.now()/1000)},v1=deadbeef,v1=${s.sig}`;
r = await hook({ request: mk(s.evt, hdr2), env });
ok('multi-v1 rotation header -> duplicate (verified)', (await r.text()) === 'duplicate');

// 9. missing signature header -> 400 (no crash)
r = await hook({ request: new Request('https://x/hook', { method: 'POST', body: s.evt }), env });
ok('missing header -> 400', r.status === 400);

// ---- download.js ----
const dEnv = { DB }; // no LIBRARY_BUCKET -> test shim path needs ASSETS; give one
dEnv.ASSETS = { fetch: async () => new Response('test-file') };
const dl = t => download({ request: new Request('https://x/api/download?token=' + t), env: dEnv });
ok('download: bad format -> 400', (await dl('abc')).status === 400);
ok('download: unknown -> 404', (await dl('a'.repeat(64))).status === 404);
let d = await dl(rowA.download_token);
ok('download: valid -> 200', d.status === 200);
for (let i = 0; i < 9; i++) await dl(rowA.download_token);
ok('download: 11th -> 429', (await dl(rowA.download_token)).status === 429);
rowA.token_expires = Math.floor(Date.now()/1000) - 10;
ok('download: expired -> 410', (await dl(rowA.download_token)).status === 410);

// ---- origin check on checkout endpoints ----
const cEnv = { STRIPE_SECRET_KEY: 'sk_test_x', SITE_URL: 'https://site.test' };
const post = (origin) => new Request('https://site.test/api/create-checkout', { method: 'POST', headers: origin ? { origin } : {} });
ok('same-origin POST allowed', (await createMain({ request: post('https://site.test'), env: cEnv })).status === 303);
ok('cross-origin POST refused 403', (await createMain({ request: post('https://evil.example'), env: cEnv })).status === 403);
ok('no-origin POST allowed (privacy tools)', (await createMain({ request: post(null), env: cEnv })).status === 303);
const fd = new FormData(); fd.set('order', 'cs_a');
const usbReq = o => new Request('https://site.test/api/create-usb-checkout', { method: 'POST', body: fd, headers: o ? { origin: o } : {} });
ok('usb same-origin allowed', (await createUsb({ request: usbReq('https://site.test'), env: cEnv })).status === 303);
ok('usb cross-origin refused 403', (await createUsb({ request: usbReq('https://evil.example'), env: cEnv })).status === 403);
ok('live key still refused', (await createMain({ request: post('https://site.test'), env: { ...cEnv, STRIPE_SECRET_KEY: 'sk_live_x' } })).status === 503);

// ---- subscribe (free checklist opt-in) ----
const sEnv = { DB, SITE_URL: 'https://site.test', STRIPE_SECRET_KEY: 'sk_test_x', RESEND_API_KEY: 're_x', MAIL_FROM: 'a@b.test', TEST_SINK: 'delivered@resend.dev' };
const subReq = (fields, origin) => { const f = new FormData(); for (const [k, v] of Object.entries(fields)) f.set(k, v); return new Request('https://site.test/api/subscribe', { method: 'POST', body: f, headers: origin ? { origin } : {} }); };
mails = [];
let sr = await subscribe({ request: subReq({ email: ' Buyer@Test.dev ' }, 'https://site.test'), env: sEnv });
ok('subscribe: valid -> 303 to /subscribed.html', sr.status === 303 && sr.headers.get('location').endsWith('/subscribed.html'));
ok('subscribe: stored lowercase, test flag', subs.has('buyer@test.dev') && subs.get('buyer@test.dev').test === 1);
ok('subscribe: mail goes to sink only', mails.length === 1 && mails[0].body.includes('delivered@resend.dev') && !mails[0].body.includes('buyer@test.dev'));
ok('subscribe: invalid email -> 400', (await subscribe({ request: subReq({ email: 'nope' }), env: sEnv })).status === 400);
ok('subscribe: honeypot -> fake success, nothing stored', (await subscribe({ request: subReq({ email: 'bot@x.dev', website: 'spam' }), env: sEnv })).status === 303 && !subs.has('bot@x.dev'));
ok('subscribe: cross-origin -> 403', (await subscribe({ request: subReq({ email: 'x@y.dev' }, 'https://evil.example'), env: sEnv })).status === 403);

// ---- double opt-in confirm ----
const row = subs.get('buyer@test.dev');
ok('optin: pending, confirm link only, no checklist yet', row.status === 'pending' && mails[0].body.includes('/api/confirm?token=' + row.token) && !mails[0].body.includes('first-72-hours.pdf'));
await subscribe({ request: subReq({ email: 'buyer@test.dev' }), env: sEnv });
ok('optin: immediate resubmit sends nothing', mails.length === 1);
const cGet = t => confirmGet({ request: new Request('https://site.test/api/confirm?token=' + t), env: sEnv });
const cPost = t => { const f = new FormData(); f.set('token', t); return confirmPost({ request: new Request('https://site.test/api/confirm', { method: 'POST', body: f }), env: sEnv }); };
ok('confirm: GET shows button and changes nothing', (await (await cGet(row.token)).text()).includes('Confirm my email') && row.status === 'pending' && mails.length === 1);
ok('confirm: bad token -> 400', (await cPost('a'.repeat(64))).status === 400);
let cr = await cPost(row.token);
ok('confirm: POST -> confirmed page, checklist sent to sink', cr.status === 303 && cr.headers.get('location').endsWith('/confirmed.html') && row.status === 'confirmed' && mails.length === 2 && mails[1].body.includes('first-72-hours.pdf') && mails[1].body.includes('delivered@resend.dev'));
await cPost(row.token);
ok('confirm: second tap sends no second mail', mails.length === 2);
row.token_expires = 1;
ok('confirm: expired -> 400', (await cGet(row.token)).status === 400);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
