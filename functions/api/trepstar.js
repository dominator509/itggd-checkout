// TrepStar HTTP Gateway API (https://www.trepstar.com/http-gateway-api.asp, read 2026-11-30).
// SubmitProductOrder: GET/POST https://www.trepstar.com/custdata.asp, response text contains [SUCCESS] or [FAILURE].
// Env: TREPSTAR_API_KEY, TREPSTAR_PRODUCT_ID. mode=test until launch (test orders are free, never manufactured, deletable).
// Security fix: POST form body instead of a query string, so the API key stays out of URLs and access logs.
// TrepStar caps invoice at 50 chars; a Stripe session id is 66. Derive a stable 50-char value (same session -> same
// invoice). The stable invoice only makes an OPERATOR requeue after verified non-acceptance safe from a
// double submission; it never by itself authorizes a replay or proves a prior submission.
async function invoiceFor(sessionId) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(sessionId));
  return 'itggd-' + [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 44);
}
export async function submitUsbOrder(env, order) {
  if (!env.TREPSTAR_API_KEY || !env.TREPSTAR_PRODUCT_ID) return { ok: false, reason: 'no-credentials' };
  const a = order.address || {};
  const params = new URLSearchParams({
    API_KEY: env.TREPSTAR_API_KEY,
    productid: env.TREPSTAR_PRODUCT_ID,
    quantity: '1',
    invoice: await invoiceFor(order.sessionId), // 50 chars, stable per Stripe session; TrepStar rejects duplicates on it
    mode: order.isTest ? 'test' : 'prod',
    typeMailMethod: 'standard',         // lowest cost; single USB in ecopack ships as envelope/flat
    email: (order.email || '').slice(0, 75),
    name: (order.name || '').slice(0, 75),
    addr: [a.line1, a.line2].filter(Boolean).join(', ').slice(0, 100),
    city: (a.city || '').slice(0, 50),
    st: (a.state || '').slice(0, 25),
    zip: (a.postal_code || '').slice(0, 20),
    country: a.country || 'US',
    bSendOrderNotificationEmail: order.isTest ? '0' : '1', // live: buyer gets tracking and an address-fix window; test: never emails a real buyer
    nprice: '0',                        // no price printed on the packing invoice
  });
  let r;
  try {
    r = await fetch('https://www.trepstar.com/custdata.asp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
  } catch (e) {
    return { ok: false, uncertain: true, raw: String(e).slice(0, 200) };
  }
  let text;
  try { text = await r.text(); } catch (e) { return { ok: false, uncertain: true, raw: 'unreadable response' }; }
  // Only an explicit [SUCCESS] counts as fulfilled. Anything else - failure text, an error
  // status, an unreadable response - is ambiguous and goes to manual reconciliation; the
  // invoice is stable per session, so a human requeue after verifying is safe.
  return { ok: r.ok && text.includes('[SUCCESS]'), raw: text.slice(0, 500) };
}
