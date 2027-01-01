// Free-checklist opt-in, step 1 of 2. Stores the address as pending and mails a confirm link.
// Nothing is delivered until api/confirm.js. The confirm link goes to the typed address. Env: DB (D1), TEST_SINK, RESEND_API_KEY, MAIL_FROM, SITE_URL.
import { foreignOrigin } from './origin-check.js';
import { tooMany, limitedResponse } from './_rate-limit.js';
import { isTestEnv } from './_mode.js';
import { newToken, sendListMail } from './_optin.js';
const TTL = 7 * 86400;
const RESEND_AFTER = 600; // at most one confirm mail per address per 10 minutes
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,}$/;
export async function onRequestPost({ request, env }) {
  if (foreignOrigin(request, env)) return new Response('Forbidden', { status: 403 });
  if (await tooMany(request, env, 'subscribe', 10, 3600)) return limitedResponse(3600);
  let form;
  try { form = await request.formData(); } catch { return new Response('Bad request.', { status: 400 }); }
  const done = () => Response.redirect(new URL('/check-email.html', request.url).href, 303);
  if (String(form.get('website') || '')) return done(); // honeypot: pretend success
  const raw = String(form.get('email') || '').trim().toLowerCase();
  if (raw.length > 254 || !EMAIL_RE.test(raw)) return new Response('Please enter a valid email address.', { status: 400 });
  // Env-driven, fail-closed test flag stored with the row.
  const isTest = isTestEnv(env);
  await env.DB.prepare('INSERT OR IGNORE INTO subscribers (email, source, test) VALUES (?,?,?)')
    .bind(raw, 'optin_checklist', isTest ? 1 : 0).run();
  // Pending or previously unsubscribed rows may ask again. Confirmed rows get nothing new.
  const now = Math.floor(Date.now() / 1000);
  const token = newToken();
  const set = await env.DB.prepare("UPDATE subscribers SET status='pending', token=?, token_expires=? WHERE email=? AND status<>'confirmed' AND (token_expires IS NULL OR token_expires<?)")
    .bind(token, now + TTL, raw, now + TTL - RESEND_AFTER).run();
  if (!set.meta.changes) return done();
  const sent = await sendListMail(env, raw, 'Confirm your email to get the checklist',
    'Tap this link, then press the button to confirm your email:\n\n' + env.SITE_URL + '/api/confirm?token=' + token +
    '\n\nThe link works for 7 days. If you did not ask for this, ignore this email and nothing else will be sent.\n');
  if (!sent) await env.DB.prepare('UPDATE subscribers SET token_expires=NULL WHERE email=?').bind(raw).run();
  return done();
}
