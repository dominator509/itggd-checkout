-- D1 schema. Run once: wrangler d1 execute <DB> --file=schema.sql
-- v2 adds token-gated download columns (for the R2 host) to the v1 table.
CREATE TABLE IF NOT EXISTS orders (
  session_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,            -- itggd_library | itggd_usb
  test INTEGER NOT NULL,
  email TEXT, name TEXT, address_json TEXT, order_ref TEXT,
  status TEXT NOT NULL DEFAULT 'queued',  -- queued | emailed | fulfilled | manual
  download_token TEXT,           -- hex, only on itggd_library rows; scrubbed once the delivery mail is sent
  download_token_hash TEXT,      -- SHA-256 of the token, kept at rest instead
  token_expires INTEGER,         -- unix seconds
  download_count INTEGER NOT NULL DEFAULT 0,
  send_started_at INTEGER,       -- set while a fulfillment send is claimed; crash recovery window
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_orders_token ON orders(download_token);
CREATE INDEX IF NOT EXISTS idx_orders_token_hash ON orders(download_token_hash);
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,          -- bucket:ip
  win_start INTEGER NOT NULL,    -- fixed window index
  hits INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS operator_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  action TEXT NOT NULL,        -- confirm_success | requeue
  receipt TEXT NOT NULL,
  evidence TEXT,
  claim_ts INTEGER,
  result TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS subscribers (
  email TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  test INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  status TEXT NOT NULL DEFAULT 'pending', token TEXT, token_expires INTEGER, confirmed_at INTEGER,
  unsub_token TEXT, unsubscribed_at INTEGER, notes_sent INTEGER NOT NULL DEFAULT 0, last_note INTEGER
);
CREATE INDEX IF NOT EXISTS idx_subscribers_token ON subscribers(token);
CREATE INDEX IF NOT EXISTS idx_subscribers_unsub ON subscribers(unsub_token);
