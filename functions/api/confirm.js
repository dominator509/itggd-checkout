// Opt-in step 2. GET only shows a button, so mail link scanners cannot confirm for someone.
// POST confirms, emails the checklist once, and opens the download page.
const page = (title, body, status = 200) => new Response('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + title + ' | If The Grid Goes Down</title><link rel="stylesheet" href="/funnel.css"></head><body><div class="wrap"><h1>' + title + '</h1>' + body + '</div></body></html>',
  { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
const bad = () => page('This link no longer works', '<p>Enter your email on <a href="/">the checklist page</a> to get a new one.</p>', 400);
const find = async (env, token) => {
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  const row = await env.DB.prepare('SELECT email, status, token_expires FROM subscribers WHERE token=?').bind(token).first();
  return row && row.token_expires > Date.now() / 1000 ? row : null;
};
export async function onRequestGet({ request, env }) {
  const token = new URL(request.url).searchParams.get('token') || '';
  if (!(await find(env, token))) return bad();
  return page('One more step', '<form method="post" action="/api/confirm"><input type="hidden" name="token" value="' + token + '"><button class="btn" type="submit">Confirm my email</button></form>');
}
export async function onRequestPost({ request, env }) {
  const token = String((await request.formData()).get('token') || '');
  const row = await find(env, token);
  if (!row) return bad();
  const set = await env.DB.prepare("UPDATE subscribers SET status='confirmed', confirmed_at=datetime('now') WHERE token=? AND status='pending'").bind(token).run();
  if (set.meta.changes && env.RESEND_API_KEY && env.MAIL_FROM && env.TEST_SINK) {
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.MAIL_FROM, to: [env.TEST_SINK], subject: 'Your First 72 Hours checklist',
        text: 'Here is your checklist: ' + env.SITE_URL + '/first-72-hours.pdf\n' }),
    }).catch(() => {});
  }
  return Response.redirect(new URL('/confirmed.html', request.url).href, 303);
}
