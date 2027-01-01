// Cloudflare Pages Function. TEST MODE ONLY until live keys are approved.
// Env needed (set in Cloudflare, never in this file): STRIPE_SECRET_KEY (sk_test_...), SITE_URL.
import { foreignOrigin } from './origin-check.js';
import { tooMany, limitedResponse } from './_rate-limit.js';
const USB_PRICE_CENTS = 1499; // $14.99 on top of the $19.99 download
export async function onRequestPost({ request, env }) {
  if (foreignOrigin(request, env)) return new Response('Forbidden', { status: 403 });
  if (!env.STRIPE_SECRET_KEY || !env.STRIPE_SECRET_KEY.startsWith('sk_test_')) {
    return new Response('Test mode only: set a Stripe test key.', { status: 503 });
  }
  if (await tooMany(request, env, 'create-usb-checkout', 20, 3600)) return limitedResponse(3600);
  let form;
  try { form = await request.formData(); } catch { return new Response('Bad request.', { status: 400 }); }
  const orderRef = String(form.get('order') || '');
  // The USB add-on is only for buyers of the library: the reference must be a paid library session.
  if (!/^cs_(test|live)_[A-Za-z0-9]{10,100}$/.test(orderRef)) return new Response('We could not verify your original order.', { status: 400 });
  const chk = await fetch('https://api.stripe.com/v1/checkout/sessions/' + orderRef, {
    headers: { Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY },
  });
  if (!chk.ok) return new Response('We could not verify your original order.', { status: 400 });
  const base = await chk.json();
  if (base.payment_status !== 'paid' || base.metadata?.kind !== 'itggd_library') {
    return new Response('We could not verify your original order.', { status: 400 });
  }
  if (env.DB) { // one USB add-on per library order
    const used = await env.DB.prepare("SELECT 1 AS x FROM orders WHERE kind='itggd_usb' AND order_ref=?").bind(orderRef).first();
    if (used) return new Response('A USB drive was already ordered with this purchase.', { status: 409 });
  }
  const body = new URLSearchParams({
    mode: 'payment',
    'allowed_payment_method_types[0]': 'card', // card only: the webhook fulfills only paid sessions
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
  // One Stripe session per base order: a double-click or retry replays the same key,
  // and Stripe answers with the original session instead of creating a second one.
  const r = await fetch('https://api.stripe.com/v1/checkout/sessions', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.STRIPE_SECRET_KEY, 'Content-Type': 'application/x-www-form-urlencoded', 'Idempotency-Key': 'itggd-usb-' + orderRef },
    body,
  });
  if (!r.ok) return new Response('Could not start checkout.', { status: 502 });
  const s = await r.json();
  return Response.redirect(s.url, 303);
}
