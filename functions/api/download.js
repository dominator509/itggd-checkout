// Token-gated download of the library zip from R2. One token per paid order, 7 days, 10 downloads.
// Counter behavior (intended): the 10-download quota is per ORDER and survives token reissue.
// A download attempt spends quota ONLY on a successful serve: expired links (410), over-quota
// (429), unknown tokens (404) and storage outages (503) never decrement it. The decrement is an
// atomic guarded UPDATE (WHERE download_count<10), so concurrent requests can never pass 10
// twice. Expiry (7 days from issuance, or from reissue) is independent of the counter.
// Env: DB (D1), LIBRARY_BUCKET (R2 binding holding if-the-grid-goes-down.zip), ASSETS (static),
// ITGGD_TEST_MODE ('0' = live; anything else = sandbox - see _mode.js).
// Isolation is enforced on BOTH axes: a sandbox order is served only on a sandbox deployment,
// a live order only on a live one. Sandbox orders get the harmless /test-download.txt fixture
// from static assets; the production R2 object is never read for them.
import { isTestEnv } from './_mode.js';
async function sha256hex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

export async function onRequestGet({ request, env }) {
  const token = new URL(request.url).searchParams.get('token') || '';
  if (!/^[a-f0-9]{64}$/.test(token)) return new Response('Invalid link', { status: 400 });
  // Tokens are hashed at rest; the plaintext column is matched too so links mailed before the
  // hash migration (and in-flight deliveries) keep working until they expire.
  const tokenHash = await sha256hex(token);
  const row = await env.DB.prepare(
    "SELECT download_count, token_expires, test FROM orders WHERE kind='itggd_library' AND (download_token_hash=? OR download_token=?)"
  ).bind(tokenHash, token).first();
  if (!row) return new Response('Unknown link. Reply to your delivery email and we will help.', { status: 404 });
  if (row.token_expires < Math.floor(Date.now() / 1000)) {
    return new Response('This link has expired. Reply to your delivery email within 14 days of purchase for a fresh one.', { status: 410 });
  }
  if (row.download_count >= 10) {
    return new Response('Download limit reached. Reply to your delivery email and we will reset it.', { status: 429 });
  }
  // Find the file first so a storage problem never spends one of the buyer's downloads.
  const hdr = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' };
  const testEnv = isTestEnv(env);
  const testOrder = row.test === 1;
  if (testOrder !== testEnv) {
    // Order mode and deployment mode disagree: misconfiguration, refuse rather than serve.
    return new Response('This link is not valid here. Reply to your delivery email and we will help.', { status: 409 });
  }
  let body, headers;
  if (testOrder) {
    // Sandbox order on a sandbox deployment: the harmless fixture only, never R2.
    if (!env.ASSETS) return new Response('File temporarily unavailable, please try again shortly.', { status: 503 });
    const t = await env.ASSETS.fetch(new URL('/test-download.txt', request.url));
    if (!t.ok) return new Response('File temporarily unavailable, please try again shortly.', { status: 503 });
    body = t.body;
    headers = { ...hdr, 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="itggd-test-download.txt"' };
  } else if (env.LIBRARY_BUCKET) {
    let obj = null;
    try { obj = await env.LIBRARY_BUCKET.get('if-the-grid-goes-down.zip'); } catch { obj = null; }
    if (!obj) return new Response('File temporarily unavailable, please try again shortly.', { status: 503 });
    body = obj.body;
    headers = { ...hdr, 'Content-Type': 'application/zip', 'Content-Disposition': 'attachment; filename="if-the-grid-goes-down.zip"' };
    if (obj.size) headers['Content-Length'] = String(obj.size);
  } else {
    return new Response('File temporarily unavailable, please try again shortly.', { status: 503 });
  }
  // Atomic gate: the counter passes 10 only once, even for concurrent requests.
  const gate = await env.DB.prepare(
    'UPDATE orders SET download_count=download_count+1 WHERE download_count<10 AND (download_token_hash=? OR download_token=?)'
  ).bind(tokenHash, token).run();
  if (!gate.meta || gate.meta.changes === 0) {
    return new Response('Download limit reached. Reply to your delivery email and we will reset it.', { status: 429 });
  }
  return new Response(body, { headers });
}
