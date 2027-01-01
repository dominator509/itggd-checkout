// Restricted maintenance path, SANDBOX-BOUND: ages stale or timestamp-less 'sending' claims
// into 'reconcile'. This is NOT a public route. The operator runs it against the TEST D1 via
// wrangler during incident recovery; after go-live a scheduled job may call it only while
// ITGGD_TEST_MODE is not live - it refuses on a live-flagged environment.
//
// Owner: the incident operator (builder lane). Failure alert: the script logs via console.error
// and returns { ok: false } / throws on D1 error; the invoking job (cron or CI) must alert the
// owner email recorded in the launch list on any non-ok result or exception.
// A missing send_started_at is treated as stale (a claim without a timestamp can never be
// shown fresh, so it must not sit in 'sending' forever).
export async function sweepStaleClaims(env, nowSec = Math.floor(Date.now() / 1000)) {
  if (!env.DB) return { ok: false, reason: 'no-db' };
  // FAIL CLOSED: only an explicit sandbox marker permits the sweep, and only TEST rows are touched.
  if (env.ITGGD_TEST_MODE !== '1' && env.ITGGD_TEST_MODE !== 'true') return { ok: false, reason: 'sandbox-marker-required' };
  const cutoff = nowSec - 600;
  const r = await env.DB.prepare(
    "UPDATE orders SET status='reconcile' WHERE status='sending' AND test=1 AND (send_started_at IS NULL OR send_started_at<?)"
  ).bind(cutoff).run();
  const aged = r.meta && typeof r.meta.changes === 'number' ? r.meta.changes : 0;
  if (aged > 0) console.error('sweep-claims: aged ' + aged + ' stale claim(s) into reconcile - owner must reconcile');
  return { ok: true, aged };
}
