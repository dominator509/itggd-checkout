-- v5: send-claim column for durably idempotent fulfillment (see stripe-webhook.js).
-- Run ONCE, after migrate-v4: wrangler d1 execute <DB> --file=migrate-v5.sql
-- Pre-check: wrangler d1 execute <DB> --command="SELECT send_started_at FROM orders LIMIT 1"
-- If that pre-check succeeds, this migration is already applied; do not run it again.
ALTER TABLE orders ADD COLUMN send_started_at INTEGER;
