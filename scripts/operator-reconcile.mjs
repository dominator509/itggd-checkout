// Operator recovery for orders in 'reconcile' (see ROLLBACK.md). Two explicit, operator-owned
// actions; nothing here runs automatically. Both are bound to the SPECIFIC provider receipt and
// the EXACT claim version (send_started_at snapshot) the operator actually reviewed: reviewing
// claim N never authorizes touching claim N+1. Every write is fenced to the row's stored kind,
// claim timestamp, and the exact token/hash snapshot read just before.
//
// confirmSuccess(env, sessionId, { claimTs, receipt }): use ONLY after the provider CONFIRMS
// the send landed; receipt names that confirmation (e.g. 'Resend email id re_abc123' or
// 'TrepStar order 45678'). One atomic guarded write: validates (or backfills) the token hash
// against any remaining plaintext, removes the plaintext, sets the terminal status for the
// row's stored kind. Refuses on missing receipt, claim-version mismatch, hash mismatch,
// missing token material, unknown kind, or snapshot drift.
//
// requeue(env, sessionId, { claimTs, receipt, evidence }): use ONLY on POSITIVELY VERIFIED
// non-acceptance. receipt names where non-acceptance was verified; evidence says how. Then an
// explicit operator re-send of the Stripe event re-mails the SAME link under a fresh claim.
// A stable USB invoice NEVER by itself authorizes replay - it only prevents a double
// submission once non-acceptance is verified.
// Durable receipt record: refusals are audit-appended as 'refused:<reason>' (never mislabeled
// as success). A CONFIRMED transition and its 'ok' audit row commit in ONE atomic batch: both
// carry the same snapshot guard, so the state change and its audit record land together or not
// at all. If the audit statement fails, the batch rolls back and NO state changes.
async function recordRefusal(env, sessionId, action, review, reason) {
  try {
    await env.DB.prepare(
      'INSERT INTO operator_actions (session_id, action, receipt, evidence, claim_ts, result) VALUES (?,?,?,?,?,?)'
    ).bind(sessionId, action, String(review && review.receipt || '').slice(0, 300),
           review && review.evidence ? String(review.evidence).slice(0, 500) : null,
           review && Number.isInteger(review.claimTs) ? review.claimTs : null, 'refused:' + reason).run();
  } catch (e) { console.error('operator_actions audit write failed: ' + e); }
}

function badReview(review, needEvidence) {
  if (!review || !Number.isInteger(review.claimTs)) return 'claimTs-required';
  if (!review.receipt || String(review.receipt).trim().length < 4) return 'receipt-required';
  if (needEvidence && (!review.evidence || String(review.evidence).trim().length < 10)) return 'evidence-required';
  return null;
}

async function readRow(env, sessionId) {
  return env.DB.prepare('SELECT status, kind, send_started_at, download_token, download_token_hash FROM orders WHERE session_id=?').bind(sessionId).first();
}

export async function confirmSuccess(env, sessionId, review) {
  const bad = badReview(review, false);
  if (bad) { await recordRefusal(env, sessionId, 'confirm_success', review, bad); return { ok: false, reason: bad }; }
  const row = await readRow(env, sessionId);
  if (!row || row.status !== 'reconcile') { await recordRefusal(env, sessionId, 'confirm_success', review, 'not-in-reconcile'); return { ok: false, reason: 'not-in-reconcile' }; }
  if ((row.send_started_at || 0) !== review.claimTs) { await recordRefusal(env, sessionId, 'confirm_success', review, 'claim-version-mismatch'); return { ok: false, reason: 'claim-version-mismatch' }; }
  const terminal = row.kind === 'itggd_usb' ? 'fulfilled' : row.kind === 'itggd_library' ? 'emailed' : null;
  if (!terminal) return { ok: false, reason: 'unknown-kind' };
  let hash = row.download_token_hash || null;
  if (row.download_token) {
    const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(row.download_token));
    const computed = [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
    if (hash && hash !== computed) { await recordRefusal(env, sessionId, 'confirm_success', review, 'hash-mismatch'); return { ok: false, reason: 'hash-mismatch' }; } // stop and investigate by hand
    hash = computed; // validate or backfill
  }
  if (row.kind === 'itggd_library' && !hash) { await recordRefusal(env, sessionId, 'confirm_success', review, 'no-token-material'); return { ok: false, reason: 'no-token-material' }; }
  console.error('confirmSuccess ' + sessionId + ' - receipt: ' + String(review.receipt).trim().slice(0, 200) + ' claimTs=' + review.claimTs);
  const guard = "session_id=? AND status='reconcile' AND kind=? AND send_started_at IS ? AND download_token IS ? AND download_token_hash IS ?";
  const transition = env.DB.prepare(
    'UPDATE orders SET status=?, download_token_hash=?, download_token=NULL WHERE ' + guard
  ).bind(terminal, hash, sessionId, row.kind, row.send_started_at, row.download_token, row.download_token_hash);
  const audit = env.DB.prepare(
    "INSERT INTO operator_actions (session_id, action, receipt, evidence, claim_ts, result) " +
    "SELECT ?,?,?,?,?,'ok' WHERE EXISTS (SELECT 1 FROM orders WHERE " + guard + ')'
  ).bind(sessionId, 'confirm_success', String(review.receipt).trim().slice(0, 300), null, review.claimTs,
         sessionId, row.kind, row.send_started_at, row.download_token, row.download_token_hash);
  let res;
  try {
    res = await env.DB.batch([audit, transition]); // atomic, audit first: its guard reads pre-transition state
  } catch (e) {
    console.error('confirmSuccess batch failed (rolled back, no state change): ' + e);
    await recordRefusal(env, sessionId, 'confirm_success', review, 'audit-failure');
    return { ok: false, reason: 'audit-failure' };
  }
  const changed = res.map(r => (r.meta && typeof r.meta.changes === 'number') ? r.meta.changes : 0);
  if (changed[0] !== 1 || changed[1] !== 1) { await recordRefusal(env, sessionId, 'confirm_success', review, 'snapshot-drift'); return { ok: false, reason: 'snapshot-drift' }; }
  return { ok: true, status: terminal };
}

export async function requeue(env, sessionId, review) {
  const bad = badReview(review, true);
  if (bad) { await recordRefusal(env, sessionId, 'requeue', review, bad); return { ok: false, reason: bad }; }
  const row = await readRow(env, sessionId);
  if (!row || row.status !== 'reconcile') { await recordRefusal(env, sessionId, 'requeue', review, 'not-in-reconcile'); return { ok: false, reason: 'not-in-reconcile' }; }
  if ((row.send_started_at || 0) !== review.claimTs) { await recordRefusal(env, sessionId, 'requeue', review, 'claim-version-mismatch'); return { ok: false, reason: 'claim-version-mismatch' }; }
  console.error('requeue ' + sessionId + ' - verified non-acceptance receipt: ' + String(review.receipt).trim().slice(0, 200) + ' evidence: ' + String(review.evidence).trim().slice(0, 300) + ' claimTs=' + review.claimTs);
  const guard = "session_id=? AND status='reconcile' AND kind=? AND send_started_at IS ? AND download_token IS ? AND download_token_hash IS ?";
  const transition = env.DB.prepare("UPDATE orders SET status='queued' WHERE " + guard)
    .bind(sessionId, row.kind, row.send_started_at, row.download_token, row.download_token_hash);
  const audit = env.DB.prepare(
    "INSERT INTO operator_actions (session_id, action, receipt, evidence, claim_ts, result) " +
    "SELECT ?,?,?,?,?,'ok' WHERE EXISTS (SELECT 1 FROM orders WHERE " + guard + ')'
  ).bind(sessionId, 'requeue', String(review.receipt).trim().slice(0, 300), String(review.evidence).trim().slice(0, 500), review.claimTs,
         sessionId, row.kind, row.send_started_at, row.download_token, row.download_token_hash);
  let res;
  try {
    res = await env.DB.batch([audit, transition]); // atomic, audit first: its guard reads pre-transition state
  } catch (e) {
    console.error('requeue batch failed (rolled back, no state change): ' + e);
    await recordRefusal(env, sessionId, 'requeue', review, 'audit-failure');
    return { ok: false, reason: 'audit-failure' };
  }
  const changed = res.map(r => (r.meta && typeof r.meta.changes === 'number') ? r.meta.changes : 0);
  if (changed[0] !== 1 || changed[1] !== 1) { await recordRefusal(env, sessionId, 'requeue', review, 'snapshot-drift'); return { ok: false, reason: 'snapshot-drift' }; }
  return { ok: true, status: 'queued' };
}
