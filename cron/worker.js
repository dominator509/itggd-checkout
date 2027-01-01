// Once a day, ask the ITGGD site to send any weekly notes that are due.
export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(fetch(env.TARGET, { method: 'POST', headers: { 'x-weekly-key': env.WEEKLY_KEY } })
      .then(async r => console.log('weekly', r.status, await r.text())));
  },
  async fetch() { return new Response('Not found', { status: 404 }); },
};
