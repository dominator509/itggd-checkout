// Token-gated download of the library zip from R2. One token per paid order, 7 days, 10 downloads.
// Env: DB (D1), LIBRARY_BUCKET (R2 binding holding if-the-grid-goes-down.zip).
export async function onRequestGet({ request, env }) {
  const token = new URL(request.url).searchParams.get('token') || '';
  if (!/^[a-f0-9]{64}$/.test(token)) return new Response('Invalid link', { status: 400 });
  const row = await env.DB.prepare(
    "SELECT download_count, token_expires FROM orders WHERE download_token=? AND kind='itggd_library'"
  ).bind(token).first();
  if (!row) return new Response('Unknown link. Reply to your delivery email and we will help.', { status: 404 });
  if (row.token_expires < Math.floor(Date.now() / 1000)) {
    return new Response('This link has expired. Reply to your delivery email within 14 days of purchase for a fresh one.', { status: 410 });
  }
  // Atomic gate: the counter passes 10 only once, even for concurrent requests.
  const gate = await env.DB.prepare(
    'UPDATE orders SET download_count=download_count+1 WHERE download_token=? AND download_count<10'
  ).bind(token).run();
  if (!gate.meta || gate.meta.changes === 0) {
    return new Response('Download limit reached. Reply to your delivery email and we will reset it.', { status: 429 });
  }
  // TEST-ONLY SHIM (not in the lane's file): no R2 binding yet, so serve the small test file from static assets.
  if (!env.LIBRARY_BUCKET) {
    const t = await env.ASSETS.fetch(new URL('/test-download.txt', request.url));
    return new Response(t.body, { headers: { 'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="itggd-test-download.txt"', 'Cache-Control': 'private, no-store' } });
  }
  const obj = await env.LIBRARY_BUCKET.get('if-the-grid-goes-down.zip');
  if (!obj) return new Response('File temporarily unavailable, please try again shortly.', { status: 503 });
  return new Response(obj.body, { headers: {
    'Content-Type': 'application/zip',
    'Content-Disposition': 'attachment; filename="if-the-grid-goes-down.zip"',
    'Cache-Control': 'private, no-store',
  }});
}
