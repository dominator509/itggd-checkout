// One-click unsubscribe. GET shows a button; POST (button, or a mail app's one-click) unsubscribes.
import { isToken, page } from './_optin.js';
const token = request => { const t = new URL(request.url).searchParams.get('u') || ''; return isToken(t) ? t : ''; };
const bad = () => page('This link did not work', '<p>To stop our emails, reply to any of them with the word stop, or write to hello@itggd.com.</p>', 400);
export async function onRequestGet({ request }) {
  const t = token(request);
  if (!t) return bad();
  return page('Stop our emails?', '<form method="post" action="/api/unsubscribe?u=' + t + '"><button class="btn" type="submit">Unsubscribe</button></form>');
}
export async function onRequestPost({ request, env }) {
  const t = token(request);
  if (!t) return bad();
  const set = await env.DB.prepare("UPDATE subscribers SET status='unsubscribed', unsubscribed_at=?, token=NULL, token_expires=NULL WHERE unsub_token=?")
    .bind(Math.floor(Date.now() / 1000), t).run();
  if (!set.meta.changes) return bad();
  return page('You are unsubscribed', '<p>We will not send you more checklist notes. Order emails may still be sent.</p>');
}
