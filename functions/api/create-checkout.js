// $19.99 ITGGD library download. TEST MODE ONLY until live keys are approved.
// Env (set in Cloudflare, never in this file): STRIPE_SECRET_KEY (sk_test_...), SITE_URL.
import { foreignOrigin } from './origin-check.js';
const PRICE_CENTS = 1999;
export async function onRequestPost({ request, env }) {
  if (foreignOrigin(request, env)) return new Response('Forbidden', { status: 403 });
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_SECRET_KEY.startsWith('sk_test_')) {
    return new Response('Test mode only: set a Stripe test key.', { status: 503 });
  }
  const body = new URLSearchParams({
    mode: 'payment',
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][unit_amount]': String(PRICE_CENTS),
    'line_items[0][price_data][product_data][name]': 'If The Grid Goes Down: offline survival library (download)',
    'metadata[kind]': 'itggd_library',
    customer_creation: 'always',
    success_url: env.SITE_URL + '/upsell.html?order={CHECKOUT_SESSION_ID}',
    cancel_url: env.SITE_URL + '/offer.html',
  });
  const r = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY, 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!r.ok) return new Response('Could not start checkout.', { status: 502 });
  const s = await r.json();
  return Response.redirect(s.url, 303);
}
