// Opt-in step 2. GET only shows a button, so mail link scanners cannot confirm for someone.
import { newToken, isToken, sendListMail, page } from './_optin.js';
const bad = () => page('This link no longer works', '<p>Enter your email on <a href="/">the checklist page</a> to get a new one.</p>', 400);
const find = async (env, token) => {
  if (!isToken(token)) return null;
  const row = await env.DB.prepare('SELECT email, status, token_expires FROM subscribers WHERE token=?').bind(token).first();
  return row && row.status !== 'unsubscribed' && row.token_expires > Date.now() / 1000 ? row : null;
};
export async function onRequestGet({ request, env }) {
  const token = new URL(request.url).searchParams.get('token') || '';
  if (!(await find(env, token))) return bad();
  return page('One more step', '<form method="post" action="/api/confirm"><input type="hidden" name="token" value="' + token + '"><button class="btn" type="submit">Confirm my email</button></form>');
}
export async function onRequestPost({ request, env }) {
  let token = '';
  try { token = String((await request.formData()).get('token') || ''); } catch { return bad(); }
  const row = await find(env, token);
  if (!row) return bad();
  const unsub = newToken();
  const set = await env.DB.prepare("UPDATE subscribers SET status='confirmed', confirmed_at=?, unsub_token=?, notes_sent=0, last_note=NULL, unsubscribed_at=NULL WHERE token=? AND status='pending'")
    .bind(Math.floor(Date.now() / 1000), unsub, token).run();
  if (set.meta.changes) await sendListMail(env, row.email, 'Your First 72 Hours checklist', 'Here is your checklist: ' + env.SITE_URL + '/first-72-hours.pdf\n\nA short note follows each week for six weeks.\n', unsub);
  return Response.redirect(new URL('/subscribed.html', request.url).href, 303);
}
