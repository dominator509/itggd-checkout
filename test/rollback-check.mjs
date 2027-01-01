// Rollback verification: tests the ASSEMBLED rollback build (branch rollback-v7r), not a procedure.
// Proves: (1) a straight v7 redeploy breaks links that v8/v9 mailed and scrubbed (hash-only rows);
// (2) the rollback build serves every link ever issued (legacy plaintext + hash-only);
// (3) the rollback build retains sandbox/live isolation (fixture for sandbox orders, R2 only for
// live orders on a live deployment, 409 on mode disagreement).
// Run: node test/rollback-check.mjs   (needs git; reads commits e33f0f7 and branch rollback-v7r)
import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const V7_SHA = 'e33f0f7f3448100515c4c9027ef26dc0d0f37a8e';        // canonical v7
const ROLLBACK_SHA = '95df7373bc8934c973a9a8aaa9f9c9b45f0a6202'; // reviewed rollback build

let pass = 0, fail = 0;
const ok = (name, cond) => { cond ? pass++ : fail++; console.log((cond ? 'PASS' : 'FAIL') + ' ' + name); };

const hashOf = async x => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(x)))].map(b => b.toString(16).padStart(2, '0')).join('');

// Straight v7 download.js from git history (commit e33f0f7 = canonical v7, no imports).
const v7src = execSync(`git show ${V7_SHA}:functions/api/download.js`, { encoding: 'utf8' });
const v7 = await import('data:text/javascript;base64,' + Buffer.from(v7src).toString('base64'));

// The reviewed rollback build, by PINNED COMMIT (works in a clean detached CI checkout;
// the branch name is only transport). In CI the object must be fetched first - see
// .github/workflows/test.yml ('git fetch origin rollback-v7r').
try { execSync(`git cat-file -t ${ROLLBACK_SHA}`, { stdio: 'pipe' }); }
catch { console.error('Pinned rollback commit ' + ROLLBACK_SHA + ' not present. Fetch it: git fetch origin rollback-v7r'); process.exit(1); }
const tmp = mkdtempSync(join(tmpdir(), 'itggd-rb-'));
execSync(`git archive ${ROLLBACK_SHA} functions/api/download.js functions/api/_mode.js functions/api/subscribe.js functions/api/stripe-webhook.js functions/api/origin-check.js functions/api/create-checkout.js functions/api/create-usb-checkout.js test-download.txt | tar -x -C ${tmp}`);
const rb = await import(pathToFileURL(join(tmp, 'functions/api/download.js')).href);
const rbSubscribe = await import(pathToFileURL(join(tmp, 'functions/api/subscribe.js')).href);
const rbHook = await import(pathToFileURL(join(tmp, 'functions/api/stripe-webhook.js')).href);
const rbCreate = await import(pathToFileURL(join(tmp, 'functions/api/create-checkout.js')).href);
const rbCreateUsb = await import(pathToFileURL(join(tmp, 'functions/api/create-usb-checkout.js')).href);
// The suite runs against the ACTUAL packaged fixture, not a stand-in string.
const fixtureBytes = readFileSync(join(tmp, 'test-download.txt'), 'utf8');

// Mock D1 answering both the v7 (1 bind arg) and v8/v9 (2 bind args) query shapes.
function makeDb(rowList) {
  const match = (r, args) => args.length === 1
    ? r.download_token === args[0]                                   // v7: WHERE download_token=?
    : (r.download_token_hash === args[0] || (r.download_token && r.download_token === args[1])); // v9: hash OR legacy plaintext
  return {
    prepare: sql => ({ bind: (...args) => ({
      async first() {
        if (sql.startsWith('SELECT download_count')) {
          const r = rowList.find(x => x.kind === 'itggd_library' && match(x, args));
          return r ? { download_count: r.download_count, token_expires: r.token_expires, test: r.test } : null;
        }
        return null;
      },
      async run() {
        if (sql.startsWith('UPDATE orders SET download_count=download_count+1')) {
          const r = rowList.find(x => match(x, args) && x.download_count < 10);
          if (r) { r.download_count++; return { meta: { changes: 1 } }; }
          return { meta: { changes: 0 } };
        }
        throw new Error('unexpected SQL: ' + sql);
      },
    }) }),
  };
}

const exp = Math.floor(Date.now() / 1000) + 86400;
const legacyToken = 'a'.repeat(64);   // mailed by v7: plaintext only
const scrubbedToken = 'b'.repeat(64); // mailed by v8/v9: plaintext scrubbed, hash only
const liveToken = 'c'.repeat(64);
const pendingToken = 'd'.repeat(64);  // issued under a claim, order still pending
const reconcileToken = 'e'.repeat(64); // order fenced to manual reconciliation, hash only
const mkRows = () => [
  { kind: 'itggd_library', test: 1, status: 'emailed', download_token: legacyToken, download_token_hash: null, token_expires: exp, download_count: 0 },
  { kind: 'itggd_library', test: 1, status: 'emailed', download_token: null, download_token_hash: scrubHash, token_expires: exp, download_count: 0 },
  { kind: 'itggd_library', test: 0, status: 'emailed', download_token: liveToken, download_token_hash: null, token_expires: exp, download_count: 0 },
  { kind: 'itggd_library', test: 1, status: 'received', download_token: pendingToken, download_token_hash: null, token_expires: exp, download_count: 0 },
  { kind: 'itggd_library', test: 1, status: 'reconcile', download_token: null, download_token_hash: reconcileHash, token_expires: exp, download_count: 0 },
];
const scrubHash = await hashOf(scrubbedToken);
const reconcileHash = await hashOf(reconcileToken);
const rows = () => mkRows();
const fixture = { fetch: async () => new Response(fixtureBytes) };
const mkBucket = (state) => ({ get: async () => { state.bucketRead = true; return { body: 'REAL-ZIP', size: 8 }; } });
const call = (mod, token, env) => mod.onRequestGet({ request: new Request('https://x/api/download?token=' + token), env });

// (1) Straight v7 redeploy on a sandbox deployment (test rows, ASSETS only):
ok('straight v7 serves a v7-era plaintext link', (await call(v7, legacyToken, { DB: makeDb(rows()), ASSETS: fixture })).status === 200);
ok('straight v7 BREAKS a v8/v9 hash-only link (must not redeploy straight v7)', (await call(v7, scrubbedToken, { DB: makeDb(rows()), ASSETS: fixture })).status === 404);

// (2) The rollback build serves every issued link on a sandbox deployment:
let state = { bucketRead: false };
ok('rollback build serves a v7-era plaintext link', (await call(rb, legacyToken, { DB: makeDb(rows()), ASSETS: fixture, LIBRARY_BUCKET: mkBucket(state) })).status === 200);
ok('rollback build serves a v8/v9 hash-only link', (await call(rb, scrubbedToken, { DB: makeDb(rows()), ASSETS: fixture, LIBRARY_BUCKET: mkBucket(state) })).status === 200);

// (3) Isolation retained in the rollback build:
ok('rollback build never reads R2 for sandbox orders', state.bucketRead === false);
const fixBody = await call(rb, legacyToken, { DB: makeDb(rows()), ASSETS: fixture, LIBRARY_BUCKET: mkBucket({ bucketRead: false }) });
ok('rollback build serves the packaged harmless fixture to sandbox orders', fixBody.status === 200 && (await fixBody.text()) === fixtureBytes);
ok('rollback build refuses a live-order link on a sandbox deployment', (await call(rb, liveToken, { DB: makeDb(rows()), ASSETS: fixture, LIBRARY_BUCKET: mkBucket({ bucketRead: false }) })).status === 409);
const liveRes = await call(rb, liveToken, { DB: makeDb(rows()), ASSETS: fixture, LIBRARY_BUCKET: mkBucket({ bucketRead: false }), ITGGD_TEST_MODE: '0' });
ok('rollback build serves live orders from R2 on a live deployment', liveRes.status === 200 && (await liveRes.text()) === 'REAL-ZIP');

// (4) Rollback is deliberately READ-ONLY for fulfillment: opt-in and webhook take no side
// effects, whatever the mode flag; pending and reconcile rows keep downloading.
let outbox = [];
globalThis.fetch = async (url, opts) => { outbox.push({ url: String(url), body: String(opts?.body || '') }); return { ok: true, json: async () => ({}), text: async () => '[SUCCESS]' }; };
const subs = new Map();
let subWrites = 0;
const rbSubDb = { prepare: () => ({ bind: () => ({
  async run() { subWrites++; return { meta: { changes: 1 } }; },
  async first() { return null; },
}) }) };
const rbSubEnv = { DB: rbSubDb, SITE_URL: 'https://site.test', RESEND_API_KEY: 're_x', MAIL_FROM: 'a@b.test', TEST_SINK: 'delivered@resend.dev' };
const subReq = (email) => { const f = new FormData(); f.set('email', email); return new Request('https://site.test/api/subscribe', { method: 'POST', body: f, headers: { origin: 'https://site.test' } }); };
let sr = await rbSubscribe.onRequestPost({ request: subReq('a@x.dev'), env: rbSubEnv });
ok('rollback opt-in: redirects to the checklist page', sr.status === 303 && sr.headers.get('location').endsWith('/subscribed.html'));
ok('rollback opt-in: nothing stored, no mail (sandbox)', subWrites === 0 && outbox.length === 0);
sr = await rbSubscribe.onRequestPost({ request: subReq('b@x.dev'), env: { ...rbSubEnv, ITGGD_TEST_MODE: '0', STRIPE_SECRET_KEY: 'sk_live_x' } });
ok('rollback opt-in: inert even under an explicit live flag and live-looking key', sr.status === 303 && subWrites === 0 && outbox.length === 0);

let hookWrites = 0;
const rbHookDb = { prepare: () => ({ bind: () => ({
  async first() { return null; },
  async run() { hookWrites++; return { meta: { changes: 1 } }; },
}) }) };
const hookSecret = 'whsec_rb';
async function signRb(evtObj) {
  const evt = JSON.stringify(evtObj);
  const t = Math.floor(Date.now() / 1000);
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(hookSecret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(t + '.' + evt)))].map(b => b.toString(16).padStart(2, '0')).join('');
  return { evt, header: `t=${t},v1=${sig}` };
}
const rbEnv = { STRIPE_WEBHOOK_SECRET: hookSecret, DB: rbHookDb, RESEND_API_KEY: 're_x', MAIL_FROM: 'a@b.test', TEST_SINK: 'delivered@resend.dev', SITE_URL: 'https://site.test' };
const libEvt = (sid, live) => ({ type: 'checkout.session.completed', data: { object: { id: sid, livemode: live, payment_status: 'paid', metadata: { kind: 'itggd_library' }, customer_details: { email: 'real@buyer.dev' } } } });
let sv = await signRb(libEvt('cs_rb_test', false));
let rr = await rbHook.onRequestPost({ request: new Request('https://x/hook', { method: 'POST', body: sv.evt, headers: { 'stripe-signature': sv.header } }), env: rbEnv });
ok('rollback webhook: valid event refused 503, no writes, no mail', rr.status === 503 && hookWrites === 0 && outbox.length === 0);
sv = await signRb(libEvt('cs_rb_live', true));
rr = await rbHook.onRequestPost({ request: new Request('https://x/hook', { method: 'POST', body: sv.evt, headers: { 'stripe-signature': sv.header } }), env: { ...rbEnv, ITGGD_TEST_MODE: '0' } });
ok('rollback webhook: refused even under an explicit live flag', rr.status === 503 && hookWrites === 0 && outbox.length === 0);
rr = await rbHook.onRequestPost({ request: new Request('https://x/hook', { method: 'POST', body: sv.evt, headers: { 'stripe-signature': 't=1,v1=bad' } }), env: rbEnv });
ok('rollback webhook: bad signature -> 400', rr.status === 400);

// New checkout is inert on the rollback build: refused, and no provider call is attempted.
outbox = [];
let cr = await rbCreate.onRequestPost({ request: new Request('https://site.test/api/create-checkout', { method: 'POST' }), env: {} });
ok('rollback checkout: library checkout refused 503, no Stripe call', cr.status === 503 && outbox.length === 0);
cr = await rbCreateUsb.onRequestPost({ request: new Request('https://site.test/api/create-usb-checkout', { method: 'POST' }), env: {} });
ok('rollback checkout: USB checkout refused 503, no Stripe call', cr.status === 503 && outbox.length === 0);

// Pending and reconcile rows keep downloading on the rollback build (valid token = served).
ok('rollback download: pending order with a claimed token still served', (await call(rb, pendingToken, { DB: makeDb(rows()), ASSETS: fixture })).status === 200);
ok('rollback download: reconcile row with a hash-only token still served', (await call(rb, reconcileToken, { DB: makeDb(rows()), ASSETS: fixture })).status === 200);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
