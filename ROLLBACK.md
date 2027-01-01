# Rollback build (branch rollback-v7r) - behavior and operator recovery

The rollback build is deliberately READ-ONLY for fulfillment. It exists so that, if a
primary-build deploy must be reverted, buyers keep what they were promised while nothing
new is charged, mailed, stored or submitted.

## What the rollback build does

- Downloads: serves every valid link ever issued - legacy plaintext tokens (v7 era),
  hash-only tokens (v8/v9 era, plaintext scrubbed), any order status (pending, claimed,
  reconcile). Sandbox orders get the harmless /test-download.txt fixture and never touch
  R2; live orders read R2 only on a deployment explicitly flagged live (ITGGD_TEST_MODE=0);
  a mode disagreement is refused (409).
- Checkout (/api/create-checkout, /api/create-usb-checkout): 503, no Stripe session is
  created. Buyers cannot check out on the rollback build.
- Webhook (/api/stripe-webhook): signature still verified (bad signature -> 400), then 503
  with NO side effects: no order row, no email, no TrepStar call. The 503 keeps the event
  in Stripe's retry queue.
- Opt-in (/api/subscribe): redirects to the checklist page (static, always available) but
  stores NO subscriber and sends NO email. Opt-ins submitted during a rollback window are
  NOT captured.

## Known-good sandbox baseline (HARD STOP)

Restore is allowed ONLY against a recorded known-good baseline. If ANY field below is
empty, STOP: do not restore or redeploy anything until a reviewed build has passed the
sandbox smoke test and every field is recorded here and in the Drive checklist.

- Reviewed commit SHA: <PIN AT GO-LIVE>
- Sandbox deployment id + date: <PIN AT GO-LIVE>
- Smoke result (opt-in, sandbox purchase, download, USB add-on): <PIN AT GO-LIVE>
- Recorded by / date: <PIN AT GO-LIVE>

## Operator recovery

1. Restore the primary build: redeploy the EXACT reviewed commit recorded above over the
   rollback build. Never restore an unreviewed build.
2. Stripe automatically retries events that received 503 during the rollback window
   (retry schedule up to ~3 days); the restored build fulfills them. For events older than
   Stripe's retry window, resend the event from the Stripe dashboard (Developers -> Events).
3. Rows stuck in 'sending' or 'reconcile': NEVER hand-write status UPDATEs. Use the tested
   guarded helper, scripts/operator-reconcile.mjs, against the D1 binding:
   Both actions are bound to the SPECIFIC provider receipt and the EXACT claim version
   (send_started_at) you reviewed; reviewing one claim never authorizes touching another.
   - Provider CONFIRMS the send landed: run
     confirmSuccess(env, sessionId, { claimTs, receipt }) with receipt naming the
     confirmation (e.g. 'Resend email id re_abc123', 'TrepStar order 45678'). It validates
     (or backfills) the token hash against any remaining plaintext, scrubs the plaintext,
     and sets the terminal status for the row's stored kind - one write fenced to kind,
     claim timestamp and the exact token/hash snapshot. Mismatch or drift REFUSES.
   - POSITIVELY VERIFIED non-acceptance only: run
     requeue(env, sessionId, { claimTs, receipt, evidence }) with receipt naming where you
     verified and evidence saying how. Then re-send the Stripe event from its dashboard
     (explicit replay, operator-owned): the fresh claim re-mails the SAME link.
   A stable per-session TrepStar invoice only prevents a DOUBLE submission after verified
   non-acceptance; it NEVER by itself authorizes a replay.
4. Stale-claim sweep (owned, restricted, sandbox-bound; NOT a public route): the operator
   runs scripts/sweep-claims.mjs against the TEST D1 via wrangler during incident recovery.
   It FAILS CLOSED without an explicit ITGGD_TEST_MODE=1 marker, touches TEST rows only,
   and ages 'sending' claims older than 10 minutes - or with a MISSING timestamp - into
   'reconcile'. Owner: the incident operator (builder lane). Failure alert: a non-ok result
   or exception must page the owner email recorded in the launch list; Stripe's retry
   window does not replace this sweep. (A live-mode sweep is deliberately absent
   pre-launch; it is a go-live decision.)
5. Durable receipt record: every confirmSuccess/requeue attempt - ok or refused - is
   appended to the operator_actions table (session, action, receipt, evidence, claim
   version, result, time) before the result returns. The audit is the durable provider
   receipt record; never delete from it.
6. Sandbox rehearsal (distinct from the restore halt above; this is how the baseline gets
   recorded). SCOPE LIMIT until independently cleared: operator confirmation, requeue and
   explicit replay are NOT part of the rehearsal - only normal isolated flows are exercised.
   recorded): in the TEST project only - record the current deployment as the candidate
   baseline; deploy the rollback build; prove checkout 503s, opt-in stays inert, signed
   webhook events get 503, and an existing sandbox download link still serves; deploy the
   reviewed build back; confirm Stripe's held events fulfill; run the smoke test (opt-in,
   sandbox purchase, download, USB add-on); THEN record the baseline fields above. The
   restore halt lifts only after this rehearsal has actually happened.
4. Opt-ins during the window are lost by design; if the window was long, note it in the
   launch list and re-run any promotion after restore.
