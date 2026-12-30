// Free-checklist opt-in, step 1 of 2. Stores the address as pending and emails a confirm link.
// Nothing is delivered until the address is confirmed (api/confirm.js).
// TEST MODE: mail goes only to TEST_SINK. Env: DB (D1), TEST_SINK, RESEND_API_KEY, MAIL_FROM, SITE_URL.
import { foreignOrigin } from './origin-check.js';
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
const TTL = 7 * 86400;
const RESEND_AFTER = 600; // one confirm email per address per 10 minutes
export async function onRequestPost({ request, env }) {
  if (foreignOrigin(request, env)) return new Response('Forbidden', { status: 403 });
  const form = await request.formData();
  const done = () => Response.redirect(new URL('/subscribed.html', request.url).href, 303);
  if (String(form.get('website') || '')) return done(); // honeypot: pretend success
  const email = String(form.get('email') || '').trim().toLowerCase().slice(0, 254);
  if (!EMAIL_RE.test(email)) return new Response('Please enter a valid email address.', { status: 400 });
  await env.DB.prepare('INSERT OR IGNORE INTO subscribers (email, source, test) VALUES (?,?,?)')
    .bind(email, 'optin_checklist', env.STRIPE_SECRET_KEY && env.STRIPE_SECRET_KEY.startsWith('sk_test_') ? 1 : 0).run();
  if (!(env.RESEND_API_KEY && env.MAIL_FROM && env.TEST_SINK && env.SITE_URL)) return done();
  const now = Math.floor(Date.now() / 1000);
  const token = [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('');
  // Only a pending row with no recent email gets a new token. Same response either way.
  const set = await env.DB.prepare("UPDATE subscribers SET token=?, token_expires=? WHERE email=? AND status='pending' AND (token_expires IS NULL OR token_expires<?)")
    .bind(token, now + TTL, email, now + TTL - RESEND_AFTER).run();
  if (!set.meta.changes) return done();
  // Test mode only: mail goes to the sink, never to the typed address.
  const sent = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env.MAIL_FROM, to: [env.TEST_SINK], subject: 'Confirm your email to get the checklist',
      text: 'Tap this link, then press the button to confirm your email:\n\n' + env.SITE_URL + '/api/confirm?token=' + token + '\n\nThe link works for 7 days. If you did not ask for this, ignore this email.\n' }),
  }).then(r => r.ok).catch(() => false);
  if (!sent) await env.DB.prepare('UPDATE subscribers SET token_expires=NULL WHERE email=?').bind(email).run();
  return done();
}
