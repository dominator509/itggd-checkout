-- v6: durable audit record of operator recovery actions (receipts, evidence, claim versions).
-- Run ONCE, after migrate-v5: wrangler d1 execute <DB> --file=migrate-v6.sql
-- Pre-check: wrangler d1 execute <DB> --command="SELECT id FROM operator_actions LIMIT 1"
-- If that pre-check succeeds, this migration is already applied; do not run it again.
CREATE TABLE IF NOT EXISTS operator_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  action TEXT NOT NULL,        -- confirm_success | requeue
  receipt TEXT NOT NULL,       -- provider receipt/reference the operator reviewed
  evidence TEXT,               -- how non-acceptance was verified (requeue)
  claim_ts INTEGER,            -- the exact claim version reviewed
  result TEXT NOT NULL,        -- ok | refused:<reason>
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
