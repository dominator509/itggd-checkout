// Tests for the security-fixed webhook + download + origin check. Mock D1 in memory.
import { onRequestPost as hook } from '../functions/api/stripe-webhook.js';
import { onRequestGet as download } from '../functions/api/download.js';
import { onRequestPost as createMain } from '../functions/api/create-checkout.js';
import { onRequestPost as createUsb } from '../functions/api/create-usb-checkout.js';
import { onRequestPost as subscribe } from '../functions/api/subscribe.js';
import { confirmSuccess, requeue } from '../scripts/operator-reconcile.mjs';
import { sweepStaleClaims } from '../scripts/sweep-claims.mjs';

let pass = 0, fail = 0;
const ok = (name, cond) => { cond ? pass++ : fail++; console.log((cond ? 'PASS' : 'FAIL') + ' ' + name); };

// ---- mock D1 ----
const rows = new Map(); // session_id -> row
const subs = new Map();
const rl = new Map(); // rate_limits key -> { win, hits }
const opsLog = []; // operator_actions audit rows
const mockState = { failGuardedAudit: false, failRefusalAudit: false };
function makeStmt(sql) {
  return { bind(...args) { return {
    async first() {
      if (sql.startsWith('SELECT download_count')) {
        const [hash, token] = args;
        for (const r of rows.values()) if (r.kind === 'itggd_library' && (r.download_token_hash === hash || (r.download_token && r.download_token === token)))
          return { download_count: r.download_count, token_expires: r.token_expires, test: r.test };
        return null;
      }
      if (sql.startsWith('INSERT INTO rate_limits')) {
        const [key, win] = args;
        const cur = rl.get(key);
        const hits = cur && cur.win === win ? cur.hits + 1 : 1;
        rl.set(key, { win, hits });
        return { hits };
      }
      if (sql.startsWith('SELECT status, send_started_at FROM orders')) { const r = rows.get(args[0]); return r ? { status: r.status, send_started_at: r.send_started_at } : null; }
      if (sql.startsWith('SELECT status, download_token, download_token_hash FROM orders')) { const r = rows.get(args[0]); return r ? { status: r.status, download_token: r.download_token, download_token_hash: r.download_token_hash } : null; }
      if (sql.startsWith('SELECT status, kind, send_started_at, download_token, download_token_hash FROM orders')) { const r = rows.get(args[0]); return r ? { status: r.status, kind: r.kind, send_started_at: r.send_started_at, download_token: r.download_token, download_token_hash: r.download_token_hash } : null; }
      if (sql.startsWith('SELECT download_token FROM orders')) { const r = rows.get(args[0]); return r ? { download_token: r.download_token } : null; }
      if (sql.startsWith("SELECT 1 AS x FROM orders WHERE kind='itggd_usb'")) { for (const r of rows.values()) if (r.kind === 'itggd_usb' && r.order_ref === args[0]) return { x: 1 }; return null; }
      return null;
    },
    async run() {
      if (sql.startsWith('INSERT OR IGNORE INTO orders')) {
        const [session_id, kind, test, email, name, address_json, order_ref] = args;
        if (rows.has(session_id)) return { meta: { changes: 0 } };
        rows.set(session_id, { session_id, kind, test, email, name, address_json, order_ref, download_token: null, download_token_hash: null, token_expires: null, download_count: 0, send_started_at: null, status: 'received' });
        return { meta: { changes: 1 } };
      }
      if (sql.startsWith('UPDATE orders SET download_count=download_count+1')) {
        const [hash, token] = args;
        for (const r of rows.values()) if ((r.download_token_hash === hash || (r.download_token && r.download_token === token)) && r.download_count < 10) { r.download_count++; return { meta: { changes: 1 } }; }
        return { meta: { changes: 0 } };
      }
      if (sql.startsWith("UPDATE orders SET status='sending', send_started_at=?, download_token = CASE")) {
        const [now, token, hash, expires, sid] = args;
        const r = rows.get(sid);
        if (r && (r.status === 'received' || r.status === 'queued')) {
          r.status = 'sending'; r.send_started_at = now;
          if (r.download_token == null) { r.download_token = token; r.download_token_hash = hash; r.token_expires = expires; }
          return { meta: { changes: 1 } };
        }
        return { meta: { changes: 0 } };
      }
      if (sql.startsWith("UPDATE orders SET status='reconcile' WHERE session_id=? AND status='sending' AND send_started_at=?")) {
        const [sid, ts] = args;
        const r = rows.get(sid);
        if (r && r.status === 'sending' && r.send_started_at === ts) { r.status = 'reconcile'; return { meta: { changes: 1 } }; }
        return { meta: { changes: 0 } };
      }
      if (sql.startsWith("UPDATE orders SET status='reconcile' WHERE status='sending'")) {
        const [cutoff] = args; let n = 0;
        for (const r of rows.values()) if (r.status === 'sending' && r.test === 1 && (r.send_started_at == null || r.send_started_at < cutoff)) { r.status = 'reconcile'; n++; }
        return { meta: { changes: n } };
      }
      if (sql.startsWith("UPDATE orders SET status='queued' WHERE session_id=? AND status='reconcile' AND kind=?")) {
        const [sid, kind, claimTs, snapToken, snapHash] = args;
        const r = rows.get(sid);
        if (r && r.status === 'reconcile' && r.kind === kind && (r.send_started_at || 0) === claimTs && r.download_token === snapToken && (r.download_token_hash || null) === (snapHash || null)) { r.status = 'queued'; return { meta: { changes: 1 } }; }
        return { meta: { changes: 0 } };
      }
      if (sql.startsWith('UPDATE orders SET status=?, download_token_hash=?')) {
        const [terminal, hash, sid, kind, claimTs, snapToken, snapHash] = args;
        const r = rows.get(sid);
        if (r && r.status === 'reconcile' && r.kind === kind && (r.send_started_at || 0) === claimTs && r.download_token === snapToken && (r.download_token_hash || null) === (snapHash || null)) { r.status = terminal; r.download_token_hash = hash; r.download_token = null; return { meta: { changes: 1 } }; }
        return { meta: { changes: 0 } };
      }
      if (sql.startsWith('INSERT INTO operator_actions') && sql.includes('SELECT')) {
        if (mockState.failGuardedAudit) throw new Error('audit write failed');
        const [session_id, action, receipt, evidence, claim_ts, sid, kind, claimTs, snapToken, snapHash] = args;
        const r = rows.get(sid);
        if (r && r.status === 'reconcile' && r.kind === kind && (r.send_started_at || 0) === claimTs && r.download_token === snapToken && (r.download_token_hash || null) === (snapHash || null)) {
          opsLog.push({ session_id, action, receipt, evidence, claim_ts, result: 'ok' });
          return { meta: { changes: 1 } };
        }
        return { meta: { changes: 0 } };
      }
      if (sql.startsWith('INSERT INTO operator_actions')) {
        if (mockState.failRefusalAudit) throw new Error('audit write failed');
        const [session_id, action, receipt, evidence, claim_ts, result] = args;
        opsLog.push({ session_id, action, receipt, evidence, claim_ts, result });
        return { meta: { changes: 1 } };
      }
      if (sql.startsWith('INSERT OR IGNORE INTO subscribers')) { const [email, source, test] = args; if (subs.has(email)) return { meta: { changes: 0 } }; subs.set(email, { email, source, test, status: 'pending', notes_sent: 0 }); return { meta: { changes: 1 } }; }
      if (sql.startsWith("UPDATE subscribers SET status='pending'")) { const [token, exp, email, cutoff] = args; const r = subs.get(email); if (!r || r.status === 'confirmed' || !(r.token_expires == null || r.token_expires < cutoff)) return { meta: { changes: 0 } }; Object.assign(r, { status: 'pending', token, token_expires: exp }); return { meta: { changes: 1 } }; }
      if (sql.startsWith('UPDATE subscribers SET token_expires=NULL')) { subs.get(args[0]).token_expires = null; return { meta: { changes: 1 } }; }
      if (sql.startsWith('UPDATE orders SET status=')) {
        const [status, , sid, claimTs] = args;
        const r = rows.get(sid);
        if (r && r.status === 'sending' && r.send_started_at === claimTs) {
          r.status = status; if (status === 'emailed') r.download_token = null;
          return { meta: { changes: 1 } };
        }
        return { meta: { changes: 0 } };
      }
      throw new Error('unexpected SQL: ' + sql);
    }
  }; } };
}
const DB = { prepare: makeStmt,
  // D1 batch semantics: sequential execution, all-or-nothing (rollback on any failure).
  async batch(stmts) {
    const rowsSnap = JSON.stringify([...rows]);
    const opsSnap = JSON.stringify(opsLog);
    const out = [];
    try { for (const st of stmts) out.push(await st.run()); }
    catch (e) {
      rows.clear(); for (const [k, v] of JSON.parse(rowsSnap)) rows.set(k, v);
      opsLog.length = 0; opsLog.push(...JSON.parse(opsSnap));
      throw e;
    }
    return out;
  } };

// ---- mock outbound fetch (Resend) ----
let mails = [];
globalThis.fetch = async (url, opts) => { mails.push({ url, body: String(opts?.body || ''), headers: opts?.headers || {} }); return { ok: true, json: async () => ({ url: 'https://checkout.stripe.com/test', payment_status: 'paid', metadata: { kind: 'itggd_library' } }), text: async () => '[SUCCESS]' }; };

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
const tokenA = (mails[0].body.match(/token=([a-f0-9]{64})/) || [])[1];
ok('delivery mail carries the token link', !!tokenA);
ok('row keeps the SHA-256 hash and a 7d expiry', !!rowA && /^[a-f0-9]{64}$/.test(rowA.download_token_hash) && rowA.token_expires > Date.now()/1000 + 6*86400);
const hashOf = async x => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(x)))].map(b => b.toString(16).padStart(2, '0')).join('');
ok('stored hash matches the mailed token', (await hashOf(tokenA)) === rowA.download_token_hash);
ok('plaintext token scrubbed once the mail is out', rowA.download_token === null);
ok('mail went to test sink, not buyer', mails.length === 1 && mails[0].body.includes('delivered@resend.dev') && !mails[0].body.includes('buyer@test.dev'));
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
// (reuse the ORIGINAL timestamp: the signature covers t.payload, so a fresh t would not verify)
const t0 = s.header.match(/t=(\d+)/)[1];
const hdr2 = `t=${t0},v1=deadbeef,v1=${s.sig}`;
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
let d = await dl(tokenA);
ok('download: valid via stored hash -> 200', d.status === 200);
for (let i = 0; i < 9; i++) await dl(tokenA);
ok('download: 11th -> 429', (await dl(tokenA)).status === 429);
rowA.token_expires = Math.floor(Date.now()/1000) - 10;
ok('download: expired -> 410', (await dl(tokenA)).status === 410);

// ---- origin check on checkout endpoints ----
const cEnv = { STRIPE_SECRET_KEY: 'sk_test_x', SITE_URL: 'https://site.test' };
const post = (origin) => new Request('https://site.test/api/create-checkout', { method: 'POST', headers: origin ? { origin } : {} });
ok('same-origin POST allowed', (await createMain({ request: post('https://site.test'), env: cEnv })).status === 303);
ok('cross-origin POST refused 403', (await createMain({ request: post('https://evil.example'), env: cEnv })).status === 403);
ok('no-origin POST allowed (privacy tools)', (await createMain({ request: post(null), env: cEnv })).status === 303);
const fd = new FormData(); fd.set('order', 'cs_test_abcdefghij1234');
const usbReq = o => new Request('https://site.test/api/create-usb-checkout', { method: 'POST', body: fd, headers: o ? { origin: o } : {} });
ok('usb same-origin allowed', (await createUsb({ request: usbReq('https://site.test'), env: cEnv })).status === 303);
ok('usb cross-origin refused 403', (await createUsb({ request: usbReq('https://evil.example'), env: cEnv })).status === 403);
ok('live key still refused', (await createMain({ request: post('https://site.test'), env: { ...cEnv, STRIPE_SECRET_KEY: 'sk_live_x' } })).status === 503);

// ---- subscribe (free checklist opt-in) ----
const sEnv = { DB, SITE_URL: 'https://site.test', STRIPE_SECRET_KEY: 'sk_test_x', RESEND_API_KEY: 're_x', MAIL_FROM: 'a@b.test', TEST_SINK: 'delivered@resend.dev' };
const subReq = (fields, origin) => { const f = new FormData(); for (const [k, v] of Object.entries(fields)) f.set(k, v); return new Request('https://site.test/api/subscribe', { method: 'POST', body: f, headers: origin ? { origin } : {} }); };
mails = [];
let sr = await subscribe({ request: subReq({ email: ' Buyer@Test.dev ' }, 'https://site.test'), env: sEnv });
ok('subscribe: valid -> 303 to /subscribed.html', sr.status === 303 && sr.headers.get('location').endsWith('/check-email.html'));
ok('subscribe: stored lowercase, test flag', subs.has('buyer@test.dev') && subs.get('buyer@test.dev').test === 1);
ok('subscribe: one confirm mail to the signer, not the sink', mails.length === 1 && mails[0].body.includes('buyer@test.dev') && !mails[0].body.includes('delivered@resend.dev'));
ok('subscribe: invalid email -> 400', (await subscribe({ request: subReq({ email: 'nope' }), env: sEnv })).status === 400);
ok('subscribe: honeypot -> fake success, nothing stored', (await subscribe({ request: subReq({ email: 'bot@x.dev', website: 'spam' }), env: sEnv })).status === 303 && !subs.has('bot@x.dev'));
ok('subscribe: cross-origin -> 403', (await subscribe({ request: subReq({ email: 'x@y.dev' }, 'https://evil.example'), env: sEnv })).status === 403);

// ---- retry recovery: mail failure -> 500 + queued, then Stripe retry re-sends and finishes ----
const realFetch = globalThis.fetch;
globalThis.fetch = async () => ({ ok: false, status: 400, text: async () => 'down' });
mails = [];
let sx = await sign(libEvt('cs_retry'));
let rx = await hook({ request: mk(sx.evt, sx.header), env });
ok('unverified rejection (4xx) -> direct reconcile, NOT auto-retried, no mail', (await rx.text()) === 'reconcile' && rows.get('cs_retry').status === 'reconcile' && mails.length === 0);
const tokBefore = rows.get('cs_retry').download_token;
// Operator verifies non-acceptance with the provider and requeues (explicit replay, operator-owned):
rows.get('cs_retry').status = 'queued';
globalThis.fetch = async (url, opts) => { mails.push({ url, body: String(opts?.body || ''), headers: opts?.headers || {} }); return { ok: true, text: async () => 'ok' }; };
rx = await hook({ request: mk(sx.evt, sx.header), env });
ok('operator requeue re-mails the SAME link and finishes', rx.status === 200 && rows.get('cs_retry').status === 'emailed' && mails.length === 1 && mails[0].body.includes(tokBefore));
ok('plaintext scrubbed on confirmed success, hashed link preserved', rows.get('cs_retry').download_token === null && /^[a-f0-9]{64}$/.test(rows.get('cs_retry').download_token_hash));
rx = await hook({ request: mk(sx.evt, sx.header), env });
ok('after recovery, further retries are duplicates', (await rx.text()) === 'duplicate' && mails.length === 1);
globalThis.fetch = realFetch;

// ---- review fixes ----
const mkUsb = (order, e = cEnv) => { const f = new FormData(); if (order !== null) f.set('order', order); return createUsb({ request: new Request('https://site.test/api/create-usb-checkout', { method: 'POST', body: f, headers: { origin: 'https://site.test' } }), env: e }); };
ok('usb: empty order ref refused', (await mkUsb('')).status === 400);
ok('usb: malformed order ref refused', (await mkUsb('anything')).status === 400);
const f2 = globalThis.fetch;
globalThis.fetch = async () => ({ ok: true, json: async () => ({ payment_status: 'unpaid', metadata: { kind: 'itggd_library' } }) });
ok('usb: unpaid base order refused', (await mkUsb('cs_test_abcdefghij1234')).status === 400);
globalThis.fetch = async () => ({ ok: true, json: async () => ({ payment_status: 'paid', metadata: { kind: 'itggd_usb' } }) });
ok('usb: wrong-kind base order refused', (await mkUsb('cs_test_abcdefghij1234')).status === 400);
globalThis.fetch = async () => ({ ok: false, json: async () => ({}) });
ok('usb: unknown session refused', (await mkUsb('cs_test_abcdefghij1234')).status === 400);
globalThis.fetch = f2;
rows.set('cs_usb_prior', { session_id: 'cs_usb_prior', kind: 'itggd_usb', order_ref: 'cs_test_dupdupdup1234', test: 1 });
ok('usb: second add-on on same order refused', (await mkUsb('cs_test_dupdupdup1234', { ...cEnv, DB })).status === 409);
let sent = null; const f3 = globalThis.fetch;
globalThis.fetch = async (u, o) => { sent = String(o?.body || ''); return f3(u, o); };
await createMain({ request: post('https://site.test'), env: cEnv });
ok('checkout is card-only', sent.includes('allowed_payment_method_types%5B0%5D=card'));
globalThis.fetch = f3;
// idempotency: a stable client_ref maps to one Stripe session; usb keys on the base order
let mainHdrs = null; const f4 = globalThis.fetch;
globalThis.fetch = async (u, o) => { mainHdrs = o?.headers || null; return f4(u, o); };
const fdRef = new FormData(); fdRef.set('client_ref', 'abcdef12-3456-7890-abcd-ef1234567890');
await createMain({ request: new Request('https://site.test/api/create-checkout', { method: 'POST', body: fdRef, headers: { origin: 'https://site.test' } }), env: cEnv });
ok('checkout: client_ref becomes the Stripe idempotency key', !!mainHdrs && mainHdrs['Idempotency-Key'] === 'itggd-lib-abcdef12-3456-7890-abcd-ef1234567890');
await createMain({ request: post('https://site.test'), env: cEnv });
ok('checkout: no client_ref -> no idempotency key', !!mainHdrs && !('Idempotency-Key' in mainHdrs));
globalThis.fetch = f4;
let usbHdrs = null; const f5 = globalThis.fetch;
globalThis.fetch = async (u, o) => { if (o?.method === 'POST' && String(u).includes('/v1/checkout/sessions')) usbHdrs = o.headers; return f5(u, o); };
await mkUsb('cs_test_abcdefghij1234');
ok('usb: Stripe idempotency key is stable per base order', !!usbHdrs && usbHdrs['Idempotency-Key'] === 'itggd-usb-cs_test_abcdefghij1234');
globalThis.fetch = f5;
ok('origin: null origin refused', (await createMain({ request: post('null'), env: cEnv })).status === 403);
ok('origin: http downgrade refused', (await createMain({ request: post('http://site.test'), env: cEnv })).status === 403);
// download: storage failure does not spend quota; live order never gets the test file
rows.set('cs_dl', { session_id: 'cs_dl', kind: 'itggd_library', test: 1, download_token: 'b'.repeat(64), token_expires: Math.floor(Date.now()/1000) + 1000, download_count: 0 });
const badBucket = { DB, LIBRARY_BUCKET: { get: async () => null } };
for (let i = 0; i < 12; i++) await download({ request: new Request('https://x/api/download?token=' + 'b'.repeat(64)), env: badBucket });
ok('download: storage outage spends no quota', rows.get('cs_dl').download_count === 0);
rows.get('cs_dl').test = 0;
ok('download: live order without bucket is 503, not the test file', (await download({ request: new Request('https://x/api/download?token=' + 'b'.repeat(64)), env: { DB, ASSETS: { fetch: async () => new Response('t') }, ITGGD_TEST_MODE: '0' } })).status === 503);
// subscribe: repeat submissions send once
mails = [];
await subscribe({ request: subReq({ email: 'rep@test.dev' }, 'https://site.test'), env: sEnv });
await subscribe({ request: subReq({ email: 'rep@test.dev' }, 'https://site.test'), env: sEnv });
ok('subscribe: repeat address mails once', mails.length === 1);
ok('subscribe: overlong email -> 400', (await subscribe({ request: subReq({ email: 'a'.repeat(250) + '@x.dev' }), env: sEnv })).status === 400);
ok('subscribe: non-form body -> 400', (await subscribe({ request: new Request('https://site.test/api/subscribe', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }), env: sEnv })).status === 400);

// ---- rate limiting (D1 fixed window, per IP) ----
const subReqIp = (email, ip) => { const f = new FormData(); f.set('email', email); return new Request('https://site.test/api/subscribe', { method: 'POST', body: f, headers: { origin: 'https://site.test', 'cf-connecting-ip': ip } }); };
let lastSub = 0;
for (let i = 0; i < 10; i++) lastSub = (await subscribe({ request: subReqIp('flood@x.dev', '9.9.9.9'), env: sEnv })).status;
ok('rate limit: first 10 opt-ins from one IP pass', lastSub === 303);
ok('rate limit: 11th opt-in from the same IP -> 429', (await subscribe({ request: subReqIp('flood@x.dev', '9.9.9.9'), env: sEnv })).status === 429);
const postIp = ip => new Request('https://site.test/api/create-checkout', { method: 'POST', headers: { origin: 'https://site.test', 'cf-connecting-ip': ip } });
let lastChk = 0;
for (let i = 0; i < 20; i++) lastChk = (await createMain({ request: postIp('8.8.8.8'), env: { ...cEnv, DB } })).status;
ok('rate limit: first 20 checkouts from one IP pass', lastChk === 303);
ok('rate limit: 21st checkout from the same IP -> 429', (await createMain({ request: postIp('8.8.8.8'), env: { ...cEnv, DB } })).status === 429);
ok('rate limit: no D1 binding never blocks the buyer by default', (await createMain({ request: postIp('7.7.7.7'), env: cEnv })).status === 303);
ok('rate limit: missing D1 binding honors fail-closed mode', (await createMain({ request: postIp('7.7.7.7'), env: { ...cEnv, RATE_LIMIT_FAIL_CLOSED: '1' } })).status === 429);
// limiter failure handling: D1 error fails open by default (observable via console.error), closed on demand
const errs = []; const realErr = console.error; console.error = (...a) => errs.push(a.join(' '));
const DBbad = { prepare: () => ({ bind: () => ({ first: async () => { throw new Error('d1 down'); }, run: async () => { throw new Error('d1 down'); } }) }) };
ok('rate limit: D1 error fails open, buyer unaffected', (await createMain({ request: postIp('6.6.6.6'), env: { ...cEnv, DB: DBbad } })).status === 303);
ok('rate limit: D1 error is logged (observable)', errs.length >= 1);
ok('rate limit: RATE_LIMIT_FAIL_CLOSED=1 fails closed', (await createMain({ request: postIp('6.6.6.6'), env: { ...cEnv, DB: DBbad, RATE_LIMIT_FAIL_CLOSED: '1' } })).status === 429);
console.error = realErr;

// ---- mode isolation: fail-closed test mode, event/mode mismatch refused ----
// subscribe: opt-in mail goes to the signer whatever the payment mode; the row stays flagged test
const sEnvNoKey = { DB, SITE_URL: 'https://site.test', RESEND_API_KEY: 're_x', MAIL_FROM: 'a@b.test', TEST_SINK: 'delivered@resend.dev' };
mails = [];
await subscribe({ request: subReq({ email: 'nokey@x.dev' }, 'https://site.test'), env: sEnvNoKey });
ok('mode: missing Stripe key: confirm mail to signer, row flagged test', mails.length === 1 && mails[0].body.includes('nokey@x.dev') && subs.get('nokey@x.dev').test === 1);
mails = [];
await subscribe({ request: subReq({ email: 'livekey@x.dev' }, 'https://site.test'), env: { ...sEnvNoKey, STRIPE_SECRET_KEY: 'sk_live_x' } });
ok('mode: live-looking key without explicit flag: row still flagged test', mails.length === 1 && subs.get('livekey@x.dev').test === 1);
mails = [];
await subscribe({ request: subReq({ email: 'explicit@x.dev' }, 'https://site.test'), env: { ...sEnv, ITGGD_TEST_MODE: '0' } });
ok('mode: explicit live flag mails the typed address', mails.length === 1 && mails[0].body.includes('explicit@x.dev') && !mails[0].body.includes('delivered@resend.dev'));
// webhook: event livemode must match the deployment mode or nothing happens
const liveLibEvt = sid => ({ type: 'checkout.session.completed', data: { object: { id: sid, livemode: true, payment_status: 'paid', metadata: { kind: 'itggd_library' }, customer_details: { email: 'real@buyer.dev' } } } });
const liveEnv = { ...env, ITGGD_TEST_MODE: '0' };
mails = [];
let mis = await sign(liveLibEvt('cs_mis1'));
r = await hook({ request: mk(mis.evt, mis.header), env });
ok('mode: live event on test deployment ignored, no row, no mail', (await r.text()).startsWith('ignored') && !rows.has('cs_mis1') && mails.length === 0);
mis = await sign(libEvt('cs_mis2'));
r = await hook({ request: mk(mis.evt, mis.header), env: liveEnv });
ok('mode: test event on live deployment ignored, no row, no mail', (await r.text()).startsWith('ignored') && !rows.has('cs_mis2') && mails.length === 0);
// live deployment: buyer mail, TrepStar prod
mails = [];
let lv = await sign(liveLibEvt('cs_live_lib'));
r = await hook({ request: mk(lv.evt, lv.header), env: liveEnv });
ok('mode: live library order fulfilled, flagged live', r.status === 200 && rows.get('cs_live_lib') && rows.get('cs_live_lib').test === 0);
ok('mode: live deployment mails the buyer, never the sink', mails.some(m => String(m.url).includes('resend') && m.body.includes('real@buyer.dev')) && !mails.some(m => m.body.includes('delivered@resend.dev')));
const usbEvt = (sid, live, ref) => ({ type: 'checkout.session.completed', data: { object: { id: sid, livemode: live, payment_status: 'paid', metadata: { kind: 'itggd_usb', order_ref: ref }, customer_details: { email: 'real@buyer.dev' }, collected_information: { shipping_details: { name: 'R B', address: { line1: '1 St', city: 'Spokane', state: 'WA', postal_code: '99201', country: 'US' } } } } } });
mails = [];
let tu = await sign(usbEvt('cs_test_usb', false, 'cs_a'));
r = await hook({ request: mk(tu.evt, tu.header), env: { ...env, TREPSTAR_API_KEY: 'tk', TREPSTAR_PRODUCT_ID: '123' } });
ok('mode: test USB -> TrepStar mode=test, sink mail only', rows.get('cs_test_usb').status === 'fulfilled' && mails.some(m => String(m.url).includes('trepstar') && m.body.includes('mode=test')) && !mails.some(m => String(m.url).includes('resend') && m.body.includes('buyer@')));
mails = [];
let lu = await sign(usbEvt('cs_live_usb', true, 'cs_live_lib'));
r = await hook({ request: mk(lu.evt, lu.header), env: { ...liveEnv, TREPSTAR_API_KEY: 'tk', TREPSTAR_PRODUCT_ID: '123' } });
ok('mode: live USB -> TrepStar mode=prod, buyer mail', rows.get('cs_live_usb').status === 'fulfilled' && mails.some(m => String(m.url).includes('trepstar') && m.body.includes('mode=prod')) && mails.some(m => String(m.url).includes('resend') && m.body.includes('real@buyer.dev')));

// ---- sandbox orders never served from R2; live orders are ----
rows.set('cs_iso', { session_id: 'cs_iso', kind: 'itggd_library', test: 1, download_token: 'c'.repeat(64), token_expires: Math.floor(Date.now() / 1000) + 1000, download_count: 0, status: 'emailed' });
const isoEnv = { DB, LIBRARY_BUCKET: { get: async () => ({ body: 'REAL-ZIP-BYTES', size: 13 }) }, ASSETS: { fetch: async () => new Response('test-file') } };
const isoR = await download({ request: new Request('https://x/api/download?token=' + 'c'.repeat(64)), env: isoEnv });
ok('sandbox order never served from R2 even when the bucket is bound', isoR.status === 200 && (await isoR.text()) === 'test-file');
rows.set('cs_live_dl', { session_id: 'cs_live_dl', kind: 'itggd_library', test: 0, download_token: 'd'.repeat(64), token_expires: Math.floor(Date.now() / 1000) + 1000, download_count: 0, status: 'emailed' });
const liveR = await download({ request: new Request('https://x/api/download?token=' + 'd'.repeat(64)), env: { ...isoEnv, ITGGD_TEST_MODE: '0' } });
ok('live order served from R2 on a live deployment', liveR.status === 200 && (await liveR.text()) === 'REAL-ZIP-BYTES');
ok('live order link refused on a sandbox deployment (mode agreement)', (await download({ request: new Request('https://x/api/download?token=' + 'd'.repeat(64)), env: isoEnv })).status === 409);
ok('sandbox order refused on a live deployment (mode agreement)', (await download({ request: new Request('https://x/api/download?token=' + 'c'.repeat(64)), env: { ...isoEnv, ITGGD_TEST_MODE: '0' } })).status === 409);

// ---- replay semantics: fresh claims untouched, stale claims age into reconciliation only ----
const nowS = Math.floor(Date.now() / 1000);
rows.set('cs_stale', { session_id: 'cs_stale', kind: 'itggd_library', test: 1, email: 's@t.dev', download_token: 'f'.repeat(64), token_expires: nowS + 1000, download_count: 0, status: 'sending', send_started_at: nowS - 1000 });
mails = [];
let st = await sign(libEvt('cs_stale'));
r = await hook({ request: mk(st.evt, st.header), env });
ok('stale claim ages into reconciliation only, never auto-resend', r.status === 500 && rows.get('cs_stale').status === 'reconcile' && mails.length === 0);
r = await hook({ request: mk(st.evt, st.header), env });
ok('reconcile row on further retries -> 200 reconcile, no side effects', (await r.text()) === 'reconcile' && mails.length === 0);

// Two overlapping invocations: the replay must leave the fresh active claim untouched so the
// ORIGINAL finishes and scrubs. Mocked with a gated provider call.
let releaseMail;
const mailGate = new Promise(res => { releaseMail = res; });
const fGate = globalThis.fetch;
globalThis.fetch = async (u, o) => { if (String(u).includes('resend')) { await mailGate; mails.push({ url: String(u), body: String(o?.body || '') }); return { ok: true, text: async () => 'ok' }; } return fGate(u, o); };
mails = [];
let ov = await sign(libEvt('cs_overlap'));
const pA = hook({ request: mk(ov.evt, ov.header), env });           // original: claims, waits on the provider
for (let i = 0; i < 5; i++) await new Promise(res => setImmediate(res)); // let A reach the provider call
const midStatus = rows.get('cs_overlap').status;
const midTs = rows.get('cs_overlap').send_started_at;
const rB = await hook({ request: mk(ov.evt, ov.header), env });      // replay while A is in flight
ok('replay during a fresh active claim -> duplicate, claim untouched', (await rB.text()) === 'duplicate' && rows.get('cs_overlap').status === 'sending' && rows.get('cs_overlap').send_started_at === midTs && midStatus === 'sending');
releaseMail();
const rA = await pA;
ok('original finishes: confirmed success -> emailed, plaintext scrubbed, hash kept', rA.status === 200 && rows.get('cs_overlap').status === 'emailed' && rows.get('cs_overlap').download_token === null && /^[a-f0-9]{64}$/.test(rows.get('cs_overlap').download_token_hash));
ok('exactly one mail across the overlap', mails.length === 1);
globalThis.fetch = fGate;
// uncertain provider outcome (exception after possible acceptance): hold, then reconcile on retry
const fUnc = globalThis.fetch;
globalThis.fetch = async (u) => { if (String(u).includes('resend')) throw new Error('network'); return fUnc(u); };
mails = [];
let unc = await sign(libEvt('cs_unc'));
r = await hook({ request: mk(unc.evt, unc.header), env });
ok('uncertain send (exception) -> direct reconcile, nothing acknowledged, no resend', (await r.text()) === 'reconcile' && rows.get('cs_unc').status === 'reconcile' && mails.length === 0);
globalThis.fetch = fUnc;
// a 5xx answer is ambiguous too: direct reconcile, never auto-retry
const f5xx = globalThis.fetch;
globalThis.fetch = async (u) => { if (String(u).includes('resend')) return { ok: false, status: 502, text: async () => 'bad gateway' }; return f5xx(u); };
let unc5 = await sign(libEvt('cs_unc5'));
r = await hook({ request: mk(unc5.evt, unc5.header), env });
ok('ambiguous send (5xx) -> direct reconcile, not retried automatically', (await r.text()) === 'reconcile' && rows.get('cs_unc5').status === 'reconcile');
globalThis.fetch = f5xx;
// TrepStar: only [SUCCESS] fulfills; anything ambiguous (incl. generic 'duplicate' text, which is
// NOT proof of a prior submission) holds for manual reconciliation instead of auto-retrying.
const fDup = globalThis.fetch;
globalThis.fetch = async (u, o) => { if (String(u).includes('trepstar')) return { ok: true, text: async () => '[FAILURE] duplicate invoice' }; return fDup(u, o); };
mails = [];
let du = await sign(usbEvt('cs_usb_dup', false, 'cs_a'));
r = await hook({ request: mk(du.evt, du.header), env: { ...env, TREPSTAR_API_KEY: 'tk', TREPSTAR_PRODUCT_ID: '123' } });
ok('trepstar generic duplicate text is NOT proof -> reconcile, held', (await r.text()) === 'reconcile' && rows.get('cs_usb_dup').status === 'reconcile');
globalThis.fetch = fDup;
const fFail = globalThis.fetch;
globalThis.fetch = async (u, o) => { if (String(u).includes('trepstar')) return { ok: true, text: async () => '[FAILURE] out of stock' }; return fFail(u, o); };
let fu = await sign(usbEvt('cs_usb_fail', false, 'cs_a'));
r = await hook({ request: mk(fu.evt, fu.header), env: { ...env, TREPSTAR_API_KEY: 'tk', TREPSTAR_PRODUCT_ID: '123' } });
ok('trepstar failure -> reconcile (held, observable), not auto-retried, not acknowledged done', (await r.text()) === 'reconcile' && rows.get('cs_usb_fail').status === 'reconcile');
globalThis.fetch = fFail;
const fThrow = globalThis.fetch;
globalThis.fetch = async (u, o) => { if (String(u).includes('trepstar')) throw new Error('network down'); return fThrow(u, o); };
let ft = await sign(usbEvt('cs_usb_throw', false, 'cs_a'));
r = await hook({ request: mk(ft.evt, ft.header), env: { ...env, TREPSTAR_API_KEY: 'tk', TREPSTAR_PRODUCT_ID: '123' } });
ok('trepstar no-answer -> reconcile (uncertain), held', (await r.text()) === 'reconcile' && rows.get('cs_usb_throw').status === 'reconcile');
globalThis.fetch = fThrow;
const fUnread = globalThis.fetch;
globalThis.fetch = async (u, o) => { if (String(u).includes('trepstar')) return { ok: true, text: async () => { throw new Error('garbled'); } }; return fUnread(u, o); };
let fx = await sign(usbEvt('cs_usb_unread', false, 'cs_a'));
r = await hook({ request: mk(fx.evt, fx.header), env: { ...env, TREPSTAR_API_KEY: 'tk', TREPSTAR_PRODUCT_ID: '123' } });
ok('trepstar unreadable reply -> reconcile (same failure handling), held', (await r.text()) === 'reconcile' && rows.get('cs_usb_unread').status === 'reconcile');
globalThis.fetch = fUnread;

// ---- reissue: scrubbed plaintext, non-terminal state -> fresh token, fresh 7d expiry, quota carries over ----
rows.set('cs_reissue', { session_id: 'cs_reissue', kind: 'itggd_library', test: 1, email: 'r@t.dev', download_token: null, download_token_hash: '0'.repeat(64), token_expires: 1000, download_count: 3, status: 'received' });
mails = [];
let ri = await sign(libEvt('cs_reissue'));
r = await hook({ request: mk(ri.evt, ri.header), env });
const newTok = (mails[0].body.match(/token=([a-f0-9]{64})/) || [])[1];
const rowRi = rows.get('cs_reissue');
ok('reissue: fresh token mailed and hashed, plaintext scrubbed after send', r.status === 200 && !!newTok && rowRi.status === 'emailed' && rowRi.download_token === null && rowRi.download_token_hash === (await hashOf(newTok)));
ok('reissue: fresh 7-day expiry, prior quota carries over', rowRi.token_expires > nowS + 6 * 86400 && rowRi.download_count === 3);

// ---- operator recovery (scripts/operator-reconcile.mjs): bound to receipt + claim version ----
const CTS = 4321;
const opRow = (sid, kind, extra = {}) => rows.set(sid, { session_id: sid, kind, test: 1, email: 'o@t.dev', download_token: null, download_token_hash: null, token_expires: nowS + 1000, download_count: 0, status: 'reconcile', send_started_at: CTS, ...extra });
opRow('cs_op1', 'itggd_library', { download_token: '9'.repeat(64) });
let op = await confirmSuccess({ DB }, 'cs_op1', { claimTs: CTS, receipt: 'Resend email id re_1' });
ok('operator confirmed-success: backfills hash, scrubs plaintext, terminal status', op.ok && op.status === 'emailed' && rows.get('cs_op1').status === 'emailed' && rows.get('cs_op1').download_token === null && rows.get('cs_op1').download_token_hash === (await hashOf('9'.repeat(64))));
opRow('cs_op2', 'itggd_library', { download_token: '8'.repeat(64), download_token_hash: await hashOf('8'.repeat(64)) });
op = await confirmSuccess({ DB }, 'cs_op2', { claimTs: CTS, receipt: 'Resend email id re_2' });
ok('operator confirmed-success: matching hash validates and scrubs', op.ok && rows.get('cs_op2').download_token === null && rows.get('cs_op2').download_token_hash === (await hashOf('8'.repeat(64))));
opRow('cs_op3', 'itggd_library', { download_token: '7'.repeat(64), download_token_hash: '0'.repeat(64) });
op = await confirmSuccess({ DB }, 'cs_op3', { claimTs: CTS, receipt: 'Resend email id re_3' });
ok('operator confirmed-success: hash mismatch REFUSES, row untouched', !op.ok && op.reason === 'hash-mismatch' && rows.get('cs_op3').status === 'reconcile' && rows.get('cs_op3').download_token === '7'.repeat(64));
op = await confirmSuccess({ DB }, 'cs_op3', { claimTs: CTS + 1, receipt: 'Resend email id re_3' });
ok('operator confirmed-success: wrong claim version REFUSES (review binds the claim)', !op.ok && op.reason === 'claim-version-mismatch');
op = await confirmSuccess({ DB }, 'cs_op3', { claimTs: CTS });
ok('operator confirmed-success: missing provider receipt REFUSES', !op.ok && op.reason === 'receipt-required');
op = await confirmSuccess({ DB }, 'cs_a', { claimTs: CTS, receipt: 're_x' });
ok('operator confirmed-success: row not in reconcile refused', !op.ok && op.reason === 'not-in-reconcile');
opRow('cs_op4', 'itggd_usb');
op = await confirmSuccess({ DB }, 'cs_op4', { claimTs: CTS, receipt: 'TrepStar order 45678' });
ok('operator confirmed-success: USB fulfilled via stored kind, no token material needed', op.ok && rows.get('cs_op4').status === 'fulfilled');
opRow('cs_op5', 'itggd_library', { download_token: '6'.repeat(64) });
op = await requeue({ DB }, 'cs_op5', { claimTs: CTS, receipt: 'Resend dashboard cs_op5: no send', evidence: 'checked the Resend dashboard today, no email recorded' });
ok('operator requeue on verified non-acceptance -> queued for explicit replay', op.ok && rows.get('cs_op5').status === 'queued' && rows.get('cs_op5').download_token === '6'.repeat(64));
opRow('cs_op6', 'itggd_library', { download_token: '5'.repeat(64) });
op = await requeue({ DB }, 'cs_op6', { claimTs: CTS, receipt: 'Resend dashboard cs_op6: no send', evidence: '' });
ok('operator requeue: empty evidence refused (verified non-acceptance required)', !op.ok && op.reason === 'evidence-required' && rows.get('cs_op6').status === 'reconcile');
op = await requeue({ DB }, 'cs_op6', { claimTs: CTS + 9, receipt: 'Resend dashboard cs_op6: no send', evidence: 'checked the Resend dashboard today' });
ok('operator requeue: wrong claim version refused', !op.ok && op.reason === 'claim-version-mismatch');

// ---- owned stale-claim sweep (restricted script, sandbox-bound, no public route) ----
rows.set('cs_sweep_fresh', { session_id: 'cs_sweep_fresh', kind: 'itggd_library', test: 1, download_token: '4'.repeat(64), token_expires: nowS + 1000, download_count: 0, status: 'sending', send_started_at: nowS });
rows.set('cs_sweep_stale', { session_id: 'cs_sweep_stale', kind: 'itggd_library', test: 1, download_token: '3'.repeat(64), token_expires: nowS + 1000, download_count: 0, status: 'sending', send_started_at: nowS - 1000 });
rows.set('cs_sweep_nots', { session_id: 'cs_sweep_nots', kind: 'itggd_library', test: 1, download_token: '2'.repeat(64), token_expires: nowS + 1000, download_count: 0, status: 'sending', send_started_at: null });
rows.set('cs_sweep_live', { session_id: 'cs_sweep_live', kind: 'itggd_library', test: 0, download_token: '1'.repeat(64), token_expires: nowS + 1000, download_count: 0, status: 'sending', send_started_at: nowS - 1000 });
let sw = await sweepStaleClaims({ DB, ITGGD_TEST_MODE: '1' }, nowS);
ok('sweep: ages stale AND timestamp-missing TEST claims; fresh and live rows untouched', sw.ok && sw.aged === 2 && rows.get('cs_sweep_stale').status === 'reconcile' && rows.get('cs_sweep_nots').status === 'reconcile' && rows.get('cs_sweep_fresh').status === 'sending' && rows.get('cs_sweep_live').status === 'sending');
sw = await sweepStaleClaims({ DB }, nowS);
ok('sweep: FAILS CLOSED without an explicit sandbox marker', !sw.ok && sw.reason === 'sandbox-marker-required');
sw = await sweepStaleClaims({ DB, ITGGD_TEST_MODE: '0' }, nowS);
ok('sweep: refuses on a live-flagged environment', !sw.ok && sw.reason === 'sandbox-marker-required');
sw = await sweepStaleClaims({}, nowS);
ok('sweep: missing DB reports failure (owner alert path)', !sw.ok && sw.reason === 'no-db');
ok('audit: every operator action durably recorded with receipt', opsLog.some(l => l.action === 'confirm_success' && l.receipt === 'Resend email id re_1' && l.result === 'ok') && opsLog.some(l => l.result === 'refused:claim-version-mismatch') && opsLog.some(l => l.action === 'requeue' && l.result === 'ok' && l.evidence && l.evidence.length > 10));

// ---- audit atomicity: transition + audit commit together or neither ----
rows.set('cs_af1', { session_id: 'cs_af1', kind: 'itggd_library', test: 1, email: 'o@t.dev', download_token: 'aa'.repeat(64), download_token_hash: null, token_expires: nowS + 1000, download_count: 0, status: 'reconcile', send_started_at: CTS });
mockState.failGuardedAudit = true;
let af = await confirmSuccess({ DB }, 'cs_af1', { claimTs: CTS, receipt: 'Resend email id re_af1' });
ok('audit failure on confirm: NO state change (rolled back)', !af.ok && af.reason === 'audit-failure' && rows.get('cs_af1').status === 'reconcile' && rows.get('cs_af1').download_token === 'aa'.repeat(64));
ok('audit failure on confirm: refusal recorded, NOT mislabeled as success', opsLog.filter(l => l.session_id === 'cs_af1' && l.result === 'ok').length === 0 && opsLog.some(l => l.session_id === 'cs_af1' && l.result === 'refused:audit-failure'));
mockState.failGuardedAudit = false;
af = await confirmSuccess({ DB }, 'cs_af1', { claimTs: CTS, receipt: 'Resend email id re_af1' });
ok('confirm commits transition + audit together after recovery', af.ok && rows.get('cs_af1').status === 'emailed' && opsLog.some(l => l.session_id === 'cs_af1' && l.result === 'ok'));
rows.set('cs_af2', { session_id: 'cs_af2', kind: 'itggd_library', test: 1, email: 'o@t.dev', download_token: 'ab'.repeat(64), download_token_hash: null, token_expires: nowS + 1000, download_count: 0, status: 'reconcile', send_started_at: CTS });
mockState.failGuardedAudit = true;
af = await requeue({ DB }, 'cs_af2', { claimTs: CTS, receipt: 'Resend dashboard cs_af2: no send', evidence: 'checked the Resend dashboard today, no email recorded' });
ok('audit failure on requeue: NO state change (rolled back)', !af.ok && af.reason === 'audit-failure' && rows.get('cs_af2').status === 'reconcile');
ok('audit failure on requeue: refusal recorded, NOT mislabeled', opsLog.filter(l => l.session_id === 'cs_af2' && l.result === 'ok').length === 0 && opsLog.some(l => l.session_id === 'cs_af2' && l.result === 'refused:audit-failure'));
mockState.failGuardedAudit = false;
mockState.failRefusalAudit = true;
af = await requeue({ DB }, 'cs_af2', { claimTs: CTS, receipt: '', evidence: '' });
ok('refusal path: a failing audit never mislabels the refusal', !af.ok && af.reason === 'receipt-required');
mockState.failRefusalAudit = false;

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
