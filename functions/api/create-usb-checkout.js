// Cloudflare Pages Function. TEST MODE ONLY until live keys are approved.
// Env needed (set in Cloudflare, never in this file): STRIPE_SECRET_KEY (sk_test_...), SITE_URL.
import { foreignOrigin } from './origin-check.js';
const USB_PRICE_CENTS = 1499; // $14.99 on top of the $19.99 download
export async function onRequestPost({ request, env }) {
  if (foreignOrigin(request, env)) return new Response('Forbidden', { status: 403 });
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_SECRET_KEY.startsWith('sk_test_')) {
    return new Response('Test mode only: set a Stripe test key.', { status: 503 });
  }
  const form = await request.formData();
  const orderRef = String(form.get('order') || '').slice(0, 80);
  const body = new URLSearchParams({
    mode: 'payment',
    'line_items[0][quantity]': '1',
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][unit_amount]': String(USB_PRICE_CENTS),
    'line_items[0][price_data][product_data][name]': 'ITGGD library on USB drive (mailed, US only)',
    'shipping_address_collection[allowed_countries][0]': 'US',
    'metadata[kind]': 'itggd_usb',
    'metadata[order_ref]': orderRef,
    success_url: env.SITE_URL + '/thanks.html?usb=1',
    cancel_url: env.SITE_URL + '/upsell.html?order=' + encodeURIComponent(orderRef),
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
