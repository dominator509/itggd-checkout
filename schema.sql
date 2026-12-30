-- D1 schema. Run once: wrangler d1 execute <DB> --file=schema.sql
-- v2 adds token-gated download columns (for the R2 host) to the v1 table.
CREATE TABLE IF NOT EXISTS orders (
  session_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,            -- itggd_library | itggd_usb
  test INTEGER NOT NULL,
  email TEXT, name TEXT, address_json TEXT, order_ref TEXT,
  status TEXT NOT NULL DEFAULT 'queued',  -- queued | emailed | fulfilled | manual
  download_token TEXT,           -- hex, only on itggd_library rows
  token_expires INTEGER,         -- unix seconds
  download_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_orders_token ON orders(download_token);
CREATE TABLE IF NOT EXISTS subscribers (
  email TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  test INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending | confirmed
  token TEXT, token_expires INTEGER, confirmed_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_subscribers_token ON subscribers(token);
