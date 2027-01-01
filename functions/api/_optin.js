// Shared helpers for the double opt-in list. List mail goes to the person who signed up, in test
// mode too. Order and fulfillment mail is unchanged and still goes only to TEST_SINK in test mode.
export const newToken = () => [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('');
export const isToken = t => /^[a-f0-9]{64}$/.test(t);
export async function sendListMail(env, email, subject, text, unsubToken) {
  const to = email;
  if (!env.RESEND_API_KEY || !env.MAIL_FROM || !env.SITE_URL || !to) return false;
  const body = { from: env.MAIL_FROM, to: [to], reply_to: 'hello@itggd.com', subject, text };
  if (unsubToken) {
    const url = env.SITE_URL + '/api/unsubscribe?u=' + unsubToken;
    body.text += '\nDSW Enterprises, PO Box 4826, Spokane, WA 99220\nUnsubscribe: ' + url + '\n';
    body.headers = { 'List-Unsubscribe': '<' + url + '>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
  }
  try {
    const r = await fetch('https://api.resend.com/emails', { method: 'POST',
      headers: { Authorization: 'Bearer ' + env.RESEND_API_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return r.ok;
  } catch { return false; }
}
export const page = (title, inner, status = 200) => new Response('<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + title + ' | If The Grid Goes Down</title><link rel="stylesheet" href="/funnel.css"></head><body><header class="hero"><div class="wrap"><h1>' + title + '</h1></div></header><div class="wrap">' + inner + '</div><footer>DSW Enterprises &middot; PO Box 4826, Spokane, WA 99220</footer></body></html>',
  { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex, nofollow' } });
