// Free-checklist opt-in. Stores the address in D1, then sends the user to the checklist page.
// TEST MODE: the confirmation email goes only to TEST_SINK. Env: DB (D1), TEST_SINK, RESEND_API_KEY, MAIL_FROM, SITE_URL.
import { foreignOrigin } from './origin-check.js';
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
export async function onRequestPost({ request, env }) {
  if (foreignOrigin(request, env)) return new Response('Forbidden', { status: 403 });
  const form = await request.formData();
  if (String(form.get('website') || '')) return Response.redirect(new URL('/subscribed.html', request.url).href, 303); // honeypot: pretend success
  const email = String(form.get('email') || '').trim().toLowerCase().slice(0, 254);
  if (!EMAIL_RE.test(email)) return new Response('Please enter a valid email address.', { status: 400 });
  await env.DB.prepare('INSERT OR IGNORE INTO subscribers (email, source, test) VALUES (?,?,?)')
    .bind(email, 'optin_checklist', env.STRIPE_SECRET_KEY && env.STRIPE_SECRET_KEY.startsWith('sk_test_') ? 1 : 0).run();
  if (env.RESEND_API_KEY && env.MAIL_FROM && env.TEST_SINK) {
    // Test mode only: mail goes to the sink, never to the typed address.
    await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: env.MAIL_FROM, to: [env.TEST_SINK], subject: 'Your First 72 Hours checklist',
        text: 'Here is your checklist: ' + env.SITE_URL + '/first-72-hours.pdf\n' }),
    }).catch(() => {});
  }
  return Response.redirect(new URL('/subscribed.html', request.url).href, 303);
}
