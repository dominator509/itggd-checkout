// Best-effort fixed-window rate limit backed by D1 (table rate_limits, see schema.sql).
// Keyed by bucket + client IP. Failure handling: a missing binding means limiting is simply
// not configured (allowed, silent); a D1 ERROR is logged to Workers Logs (console.error) and
// fails OPEN by default so the limiter never breaks a real checkout, or CLOSED when
// RATE_LIMIT_FAIL_CLOSED=1 is set. Edge limiting independent of this function (Cloudflare
// WAF rate rules or Turnstile) is required before public use - it is on the launch list.
export async function tooMany(request, env, bucket, limit, windowSec) {
  if (!env.DB) {
    // A missing binding in fail-closed mode means limiting is REQUIRED: refuse, and say so in the logs.
    if (env.RATE_LIMIT_FAIL_CLOSED === '1') { console.error('rate-limit: D1 binding missing, failing closed; bucket=' + bucket); return true; }
    return false;
  }
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const win = Math.floor(Date.now() / 1000 / windowSec);
  try {
    const row = await env.DB.prepare(
      'INSERT INTO rate_limits (key, win_start, hits) VALUES (?,?,1) ' +
      'ON CONFLICT(key) DO UPDATE SET ' +
      'hits = CASE WHEN rate_limits.win_start = excluded.win_start THEN rate_limits.hits + 1 ELSE 1 END, ' +
      'win_start = excluded.win_start RETURNING hits'
    ).bind(bucket + ':' + ip, win).first();
    return !!row && Number(row.hits) > limit;
  } catch (e) {
    console.error('rate-limit check failed; bucket=' + bucket + ' open=' + (env.RATE_LIMIT_FAIL_CLOSED !== '1'), e);
    return env.RATE_LIMIT_FAIL_CLOSED === '1';
  }
}

export function limitedResponse(windowSec) {
  return new Response('Too many requests. Please wait a few minutes and try again.', {
    status: 429,
    headers: { 'Retry-After': String(windowSec) },
  });
}
