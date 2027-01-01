// $19.99 ITGGD library download. TEST MODE ONLY until live keys are approved.
// Env (set in Cloudflare, never in this file): STRIPE_SECRET_KEY (sk_test_...), SITE_URL.
import { foreignOrigin } from './origin-check.js';
import { tooMany, limitedResponse } from './_rate-limit.js';
const PRICE_CENTS = 1999;
export async function onRequestPost({ request, env }) {
  if (foreignOrigin(request, env)) return new Response('Forbidden', { status: 403 });
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_SECRET_KEY.startsWith('sk_test_')) {
    return new Response('Test mode only: set a Stripe test key.', { status: 503 });
  }
  if (await tooMany(request, env, 'create-checkout', 20, 3600)) return limitedResponse(3600);
  // Optional stable id from the page (see /checkout.js): a double-click or retry then maps to
  // one Stripe session instead of many. Without it the flow works exactly as before.
  let clientRef = '';
  try { clientRef = String((await request.formData()).get('client_ref') || ''); } catch { clientRef = ''; }
  const idemKey = /^[A-Za-z0-9-]{8,80}$/.test(clientRef) ? 'itggd-lib-' + clientRef : null;
  const body = new URLSearchParams({
    mode: 'payment',
    'allowed_payment_method_types[0]': 'card', // card only: the webhook fulfills only paid sessions
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][unit_amount]': String(PRICE_CENTS),
    'line_items[0][price_data][product_data][name]': 'If The Grid Goes Down: offline survival library (download)',
    'metadata[kind]': 'itggd_library',
    customer_creation: 'always',
    success_url: env.SITE_URL + '/upsell.html?order={CHECKOUT_SESSION_ID}',
    cancel_url: env.SITE_URL + '/offer.html',
  });
  const headers = { Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY, 'Content-Type': 'application/x-www-form-urlencoded' };
  if (idemKey) headers['Idempotency-Key'] = idemKey;
  const r = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers,
    body,
  });
  if (!r.ok) return new Response('Could not start checkout.', { status: 502 });
  const s = await r.json();
  return Response.redirect(s.url, 303);
}
