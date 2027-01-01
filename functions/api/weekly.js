// Sends the next due weekly note. Called once a day by the itggd-weekly-cron Worker.
// Each note restates one page of the free checklist; there are six.
import { sendListMail } from './_optin.js';
const WEEK = 7 * 86400;
export const NOTES = [
  ['Water: count it tonight', 'Store at least one gallon of water per person per day, for drinking and sanitation. Plan for at least three days: a family of four needs at least 12 gallons.\n\nSources: Ready.gov/water; CDC, Make Water Safe During an Emergency.'],
  ['Food: four hours is the number', 'A closed refrigerator keeps food safe for about 4 hours without power. A full freezer holds about 48 hours, a half-full one about 24. Keep the doors shut.\n\nSources: USDA FSIS; foodsafety.gov.'],
  ['Heat safely', 'Never run a generator, grill or camp stove indoors, or near doors, windows or vents. Carbon monoxide has no smell. Keep generators at least 20 feet from windows, doors and vents.\n\nSources: CDC, Avoiding Carbon Monoxide Poisoning; CDC winter weather safety.'],
  ['Storms: know your room', 'Tornado: go to an interior room on the lowest level, away from windows, doors and outside walls. Flood: 12 inches of moving water can float a car or small SUV. Turn around.\n\nSources: Ready.gov; National Weather Service, Flood Safety.'],
  ['Light without flame', 'Use flashlights or battery lanterns when you can. Replace smoke alarms 10 years from the manufacture date printed on them.\n\nSources: US Fire Administration.'],
  ['Your plan: ten minutes, one page', 'Keep some cash in small bills. Make a plan for medicine and any medical device that needs power. Write down who to call, and one place your family meets if phones fail.\n\nSources: Ready.gov.'],
];
export async function onRequestPost({ request, env }) {
  if (!env.WEEKLY_KEY || request.headers.get('x-weekly-key') !== env.WEEKLY_KEY) return new Response('Not found', { status: 404 });
  const now = Math.floor(Date.now() / 1000);
  const due = (await env.DB.prepare("SELECT email, unsub_token, notes_sent, last_note FROM subscribers WHERE status='confirmed' AND notes_sent<? AND COALESCE(last_note, confirmed_at)<=? LIMIT 40")
    .bind(NOTES.length, now - WEEK).all()).results;
  let sent = 0;
  for (const r of due) {
    // Claim first so two runs cannot send the same note; unsubscribed rows fail the claim.
    const claim = await env.DB.prepare("UPDATE subscribers SET notes_sent=notes_sent+1, last_note=? WHERE email=? AND notes_sent=? AND status='confirmed'")
      .bind(now, r.email, r.notes_sent).run();
    if (!claim.meta.changes) continue;
    const [subject, text] = NOTES[r.notes_sent];
    if (await sendListMail(env, r.email, subject, text + '\n\nReference only, not medical, legal or professional advice.\n', r.unsub_token)) sent++;
    else await env.DB.prepare('UPDATE subscribers SET notes_sent=?, last_note=? WHERE email=?').bind(r.notes_sent, r.last_note, r.email).run();
  }
  return Response.json({ due: due.length, sent });
}
