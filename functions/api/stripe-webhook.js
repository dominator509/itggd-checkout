// Stripe webhook for both ITGGD purchases. Dedupes on the Stripe session id in D1.
// Env (Cloudflare, never in code): STRIPE_WEBHOOK_SECRET, DB (D1 binding), RESEND_API_KEY, MAIL_FROM,
// TEST_SINK (e.g. delivered@resend.dev), SITE_URL (e.g. https://itggd.example.com), LIBRARY_BUCKET (R2),
// TREPSTAR_API_KEY + TREPSTAR_PRODUCT_ID (USB fulfillment; absent = manual queue),
// ITGGD_TEST_MODE ('0' = live; anything else fails toward sandbox - see _mode.js).
// Test deployments mail ONLY TEST_SINK and call TrepStar with mode=test; a Stripe event whose
// livemode does not match the deployment mode is ignored (misconfiguration, no side effects).
//
// Fulfillment integrity:
// - A row is fulfilled under an atomic claim (status='sending', send_started_at, and - for the
//   library - token issuance land in ONE update). Only 'received'/'queued' rows can be claimed.
// - A retry that finds 'sending' means a prior attempt crashed with the outcome UNKNOWN. It is
//   fenced to 'reconcile' (manual queue) and never auto-resent: Resend has no idempotency
//   guarantee we can verify, so a possible duplicate mail is never risked. TrepStar submissions
//   carry a per-session invoice and are safe for a human to requeue (TrepStar rejects repeats, per their gateway docs, not re-verified live).
// - The completion write is fenced to the claim owner (same send_started_at) and its result is
//   checked; a lost or failed completion write returns 500, never 'ok'.
import { submitUsbOrder } from './trepstar.js';
import { isTestEnv } from './_mode.js';

function parseSig(header) {
  const out = { t: null, v1: [] };
  for (const part of String(header || '').split(',')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (k === 't') out.t = v;
    else if (k === 'v1') out.v1.push(v);
  }
  return out;
}

function timingSafeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function verify(payload, header, secret) {
  const { t, v1 } = parseSig(header);
  if (!t || v1.length === 0 || !secret) return false;
  const ts = Number(t);
  if (!Number.isFinite(ts) || Math.abs(Date.now() / 1000 - ts) >= 300) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(t + '.' + payload));
  const hex = [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
  return v1.some(v => timingSafeEq(hex, v)); // any v1 matches: safe across key rotation
}

// Only a verified provider outcome moves an order: 'ok' = provider confirmed acceptance.
// EVERYTHING else - 4xx, 5xx, unreadable or missing answer - is 'uncertain': the send may or
// may not have happened, and unverified rejection statuses are not trusted as proof of
// non-acceptance. Uncertain holds the claim; a later event fences the order to 'reconcile'
// for operator-owned replay (never an automatic re-send).
async function sendMail(env, to, subject, text) {
  if (!env.RESEND_API_KEY || !env.MAIL_FROM || !to) return 'uncertain';
  let r;
  try {
    r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.MAIL_FROM, to: [to], subject, text }),
    });
  } catch { return 'uncertain'; }
  return r.ok ? 'ok' : 'uncertain';
}

function newToken() {
  const b = new Uint8Array(32); crypto.getRandomValues(b);
  return [...b].map(x => x.toString(16).padStart(2, '0')).join('');
}

async function sha256hex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function onRequestPost({ request, env }) {
  const payload = await request.text();
  if (!(await verify(payload, request.headers.get('stripe-signature'), env.STRIPE_WEBHOOK_SECRET))) {
    return new Response('bad signature', { status: 400 });
  }
  const evt = JSON.parse(payload);
  if (evt.type !== 'checkout.session.completed') return new Response('ignored');
  const s = evt.data.object;
  const testEnv = isTestEnv(env);
  // Mode isolation: a live event on a test deployment, or a test event on a live one, is a
  // misconfiguration. Refuse every side effect in that case.
  if (Boolean(s.livemode) === testEnv) return new Response('ignored: mode mismatch');
  // Fulfill only a completed payment. With card-only checkout this is always 'paid'; if an
  // async payment method is ever enabled, 'unpaid' sessions are ignored here instead of fulfilled.
  if (s.payment_status !== 'paid') return new Response('ignored');
  const kind = s.metadata?.kind;
  if (kind !== 'itggd_library' && kind !== 'itggd_usb') return new Response('ignored');
  const isTest = testEnv;
  const buyer = s.customer_details?.email || '';
  // Newer Stripe API versions put shipping under collected_information; fall back to the old field.
  const ship = s.collected_information?.shipping_details || s.shipping_details || null;
  const to = isTest ? env.TEST_SINK : buyer; // test mode never mails a real address
  const now = Math.floor(Date.now() / 1000);
  const ins = await env.DB.prepare(
    "INSERT OR IGNORE INTO orders (session_id, kind, test, email, name, address_json, order_ref, status) VALUES (?,?,?,?,?,?,?,'received')"
  ).bind(s.id, kind, isTest ? 1 : 0, buyer, ship?.name || null,
         ship?.address ? JSON.stringify(ship.address) : null,
         s.metadata?.order_ref || null).run();
  if (!ins.meta || ins.meta.changes === 0) {
    // Stripe retry on a known order.
    const row = await env.DB.prepare('SELECT status, send_started_at FROM orders WHERE session_id=?').bind(s.id).first();
    if (!row) return new Response('duplicate');
    if (row.status === 'reconcile') return new Response('reconcile');
    if (['emailed', 'fulfilled', 'manual'].includes(row.status)) return new Response('duplicate');
    if (row.status === 'sending') {
      if (now - (row.send_started_at || 0) < 600) {
        // FRESH active claim: leave it completely untouched so the original invocation can
        // finish and scrub. This replay changes nothing.
        return new Response('duplicate');
      }
      // STALE claim (crashed, outcome unknown): age into manual reconciliation ONLY, fenced to
      // the exact claim we saw so a finishing original cannot be clobbered. Never auto-resend.
      await env.DB.prepare("UPDATE orders SET status='reconcile' WHERE session_id=? AND status='sending' AND send_started_at=?")
        .bind(s.id, row.send_started_at).run();
      return new Response('needs manual reconciliation', { status: 500 });
    }
    // 'received' / 'queued': falls through to the claim below.
  }
  // Claim + token issuance in one atomic update. The library token is filled only if still null,
  // so an operator requeue after verified non-acceptance re-mails the SAME link, while a scrubbed legacy row
  // (plaintext NULL) gets a fresh token with a fresh 7-day expiry; the 10-download quota carries
  // over because it belongs to the order, not the token.
  const token = kind === 'itggd_library' ? newToken() : null;
  const tokenHash = token ? await sha256hex(token) : null;
  const expires = token ? now + 7 * 86400 : null;
  const claim = await env.DB.prepare(
    "UPDATE orders SET status='sending', send_started_at=?, " +
    'download_token = CASE WHEN download_token IS NULL THEN ? ELSE download_token END, ' +
    'download_token_hash = CASE WHEN download_token IS NULL THEN ? ELSE download_token_hash END, ' +
    'token_expires = CASE WHEN download_token IS NULL THEN ? ELSE token_expires END ' +
    "WHERE session_id=? AND status IN ('received','queued')"
  ).bind(now, token, tokenHash, expires, s.id).run();
  if (!claim.meta || claim.meta.changes === 0) return new Response('duplicate');
  let useToken = null;
  if (kind === 'itggd_library') {
    const t = await env.DB.prepare('SELECT download_token FROM orders WHERE session_id=?').bind(s.id).first();
    useToken = t ? t.download_token : null;
    if (!useToken) return new Response('token issuance failed', { status: 500 });
  }
  let status = 'received';
  if (kind === 'itggd_library') {
    const link = env.SITE_URL + '/api/download?token=' + useToken;
    const res = await sendMail(env, to, 'Your ITGGD library is ready to download',
      'Hi,\n\nThank you for your order. Your download link is here:\n' + link +
      '\n\nThe link works for 7 days and up to 10 downloads. Unzip the folder and open index.html. It works with no internet connection.\n' +
      'Refunds: within 14 days of purchase, reply to this email.\n');
    if (res === 'ok') {
      // Confirmed success only: the hashed link is preserved, the plaintext is scrubbed
      // atomically with the completion write below.
      status = 'emailed';
    } else {
      // Not a verified acceptance: go DIRECTLY to manual reconciliation (held, observable).
      // Only an operator, after positively verifying non-acceptance with Resend, requeues
      // for explicit replay. No automatic re-send, no waiting claim.
      console.error('library mail outcome unverified for ' + s.id + '; reconciling');
      status = 'reconcile';
    }
  } else {
    const result = await submitUsbOrder(env, {
      sessionId: s.id, isTest, email: isTest ? (env.TEST_SINK || '') : buyer,
      name: ship?.name || '',
      address: ship?.address || {},
    });
    if (result.ok) {
      status = 'fulfilled';
      await sendMail(env, to, 'Your USB drive is on its way',
        'Hi,\n\nWe received your USB order and will mail it to the address you gave. We mail it the next business day (TrepStar). Delivery time depends on the carrier. ' +
        'Physical drives cannot be returned, but the 14-day refund window still applies.\n');
      // The courtesy mail does not change fulfillment; its failure is not retried.
    } else {
      // Ambiguous provider outcome. We do NOT auto-retry on unverified guarantees: hold the
      // order for manual reconciliation, observable in D1 and the Workers log.
      console.error('USB fulfillment ambiguous for ' + s.id + ': ' + (result.raw || 'no response'));
      status = 'reconcile';
    }
  }
  // Completion + plaintext-token scrub in one write, fenced to THIS claim. A lost fence or a
  // failed write is reported (500), never acknowledged as done.
  let fin;
  try {
    fin = await env.DB.prepare(
      "UPDATE orders SET status=?, download_token = CASE WHEN ?='emailed' THEN NULL ELSE download_token END " +
      "WHERE session_id=? AND status='sending' AND send_started_at=?"
    ).bind(status, status, s.id, now).run();
  } catch (e) {
    console.error('completion write failed for ' + s.id + ': ' + e);
    return new Response('completion write failed; manual reconciliation', { status: 500 });
  }
  if (!fin.meta || fin.meta.changes === 0) {
    console.error('completion fenced out for ' + s.id);
    return new Response('completion fenced out; manual reconciliation', { status: 500 });
  }
  if (status === 'queued') return new Response('fulfillment failed, retry', { status: 500 });
  if (status === 'reconcile') return new Response('reconcile'); // held and observable; Stripe stops here
  return new Response('ok');
}
