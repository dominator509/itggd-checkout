// Stripe webhook for both ITGGD purchases. Dedupes on the Stripe session id in D1.
// Env (Cloudflare, never in code): STRIPE_WEBHOOK_SECRET, DB (D1 binding), RESEND_API_KEY, MAIL_FROM,
// TEST_SINK (e.g. delivered@resend.dev), SITE_URL (e.g. https://itggd.example.com), LIBRARY_BUCKET (R2),
// TREPSTAR_API_KEY + TREPSTAR_PRODUCT_ID (USB fulfillment; absent = manual queue).
// While the session is test mode, mail goes ONLY to TEST_SINK and TrepStar is called with mode=test.
import { submitUsbOrder } from './trepstar.js';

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
  if (Math.abs(Date.now() / 1000 - Number(t)) >= 300) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(t + '.' + payload));
  const hex = [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
  return v1.some(v => timingSafeEq(hex, v)); // any v1 matches: safe across key rotation
}

async function sendMail(env, to, subject, text) {
  if (!env.RESEND_API_KEY) return false;
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env.MAIL_FROM, to: [to], subject, text }),
  });
  return r.ok;
}

function newToken() {
  const b = new Uint8Array(32); crypto.getRandomValues(b);
  return [...b].map(x => x.toString(16).padStart(2, '0')).join('');
}

export async function onRequestPost({ request, env }) {
  const payload = await request.text();
  if (!(await verify(payload, request.headers.get('stripe-signature'), env.STRIPE_WEBHOOK_SECRET))) {
    return new Response('bad signature', { status: 400 });
  }
  const evt = JSON.parse(payload);
  if (evt.type !== 'checkout.session.completed') return new Response('ignored');
  const s = evt.data.object;
  // Fulfill only a completed payment. With card-only checkout this is always 'paid'; if an
  // async payment method is ever enabled, 'unpaid' sessions are ignored here instead of fulfilled.
  if (s.payment_status !== 'paid') return new Response('ignored');
  const kind = s.metadata?.kind;
  if (kind !== 'itggd_library' && kind !== 'itggd_usb') return new Response('ignored');
  const isTest = !s.livemode;
  const buyer = s.customer_details?.email || '';
  // Newer Stripe API versions put shipping under collected_information; fall back to the old field.
  const ship = s.collected_information?.shipping_details || s.shipping_details || null;
  const to = isTest ? env.TEST_SINK : buyer; // test mode never mails a real address
  const token = kind === 'itggd_library' ? newToken() : null;
  const expires = token ? Math.floor(Date.now() / 1000) + 7 * 86400 : null;
  const ins = await env.DB.prepare(
    'INSERT OR IGNORE INTO orders (session_id, kind, test, email, name, address_json, order_ref, download_token, token_expires) VALUES (?,?,?,?,?,?,?,?,?)'
  ).bind(s.id, kind, isTest ? 1 : 0, buyer, ship?.name || null,
         ship?.address ? JSON.stringify(ship.address) : null,
         s.metadata?.order_ref || null, token, expires).run();
  if (!ins.meta || ins.meta.changes === 0) return new Response('duplicate'); // Stripe retry
  let status = 'queued';
  if (kind === 'itggd_library') {
    const link = env.SITE_URL + '/api/download?token=' + token;
    const sent = await sendMail(env, to, 'Your ITGGD library is ready to download',
      'Hi,\n\nThank you for your order. Your download link is here:\n' + link +
      '\n\nThe link works for 7 days and up to 10 downloads. Unzip the folder and open index.html. It works with no internet connection.\n' +
      'Refunds: within 14 days of purchase, reply to this email.\n');
    status = sent ? 'emailed' : 'queued';
  } else {
    const result = await submitUsbOrder(env, {
      sessionId: s.id, isTest, email: buyer,
      name: ship?.name || '',
      address: ship?.address || {},
    });
    status = result.ok ? 'fulfilled' : 'manual'; // manual = place the order by hand in the TrepStar dashboard
    const sent = await sendMail(env, to, 'Your USB drive is on its way',
      'Hi,\n\nWe received your USB order and will mail it to the address you gave. We mail it the next business day (TrepStar). Delivery time depends on the carrier. ' +
      'Physical drives cannot be returned, but the 14-day refund window still applies.\n');
    if (!sent) status = status === 'fulfilled' ? 'fulfilled' : 'manual';
  }
  await env.DB.prepare('UPDATE orders SET status=? WHERE session_id=?').bind(status, s.id).run();
  return new Response('ok');
}
