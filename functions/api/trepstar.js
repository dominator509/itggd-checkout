// TrepStar HTTP Gateway API (https://www.trepstar.com/http-gateway-api.asp, read 2026-11-30).
// SubmitProductOrder: GET/POST https://www.trepstar.com/custdata.asp, response text contains [SUCCESS] or [FAILURE].
// Env: TREPSTAR_API_KEY, TREPSTAR_PRODUCT_ID. mode=test until launch (test orders are free, never manufactured, deletable).
// Security fix: POST form body instead of a query string, so the API key stays out of URLs and access logs.
export async function submitUsbOrder(env, order) {
  if (!env.TREPSTAR_API_KEY || !env.TREPSTAR_PRODUCT_ID) return { ok: false, reason: 'no-credentials' };
  const a = order.address || {};
  const params = new URLSearchParams({
    API_KEY: env.TREPSTAR_API_KEY,
    productid: env.TREPSTAR_PRODUCT_ID,
    quantity: '1',
    invoice: order.sessionId,           // unique per Stripe session; TrepStar rejects duplicates on it
    mode: order.isTest ? 'test' : 'prod',
    typeMailMethod: 'standard',         // lowest cost; single USB in ecopack ships as envelope/flat
    email: order.email || '',
    name: (order.name || '').slice(0, 75),
    addr: [a.line1, a.line2].filter(Boolean).join(', ').slice(0, 100),
    city: (a.city || '').slice(0, 50),
    st: (a.state || '').slice(0, 25),
    zip: (a.postal_code || '').slice(0, 20),
    country: a.country || 'US',
    bSendOrderNotificationEmail: '1',   // buyer gets tracking and an address-fix window before postage prints
    nprice: '0',                        // no price printed on the packing invoice
  });
  const r = await fetch('https://www.trepstar.com/custdata.asp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
  const text = await r.text();
  return { ok: r.ok && text.includes('[SUCCESS]'), raw: text.slice(0, 500) };
}
