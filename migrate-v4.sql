-- v4: download tokens hashed at rest (SHA-256), plus the rate-limit table.
-- Run once on the existing D1: wrangler d1 execute <DB> --file=migrate-v4.sql
ALTER TABLE orders ADD COLUMN download_token_hash TEXT;
CREATE INDEX IF NOT EXISTS idx_orders_token_hash ON orders(download_token_hash);
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  win_start INTEGER NOT NULL,
  hits INTEGER NOT NULL DEFAULT 0
);
-- Rows from before this migration keep their plaintext download_token until the link
-- expires; download.js accepts either the hash or the legacy plaintext during the transition.
