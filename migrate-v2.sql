-- Run against the EXISTING test D1 to add v2 columns (schema.sql is for fresh installs).
ALTER TABLE orders ADD COLUMN download_token TEXT;
ALTER TABLE orders ADD COLUMN token_expires INTEGER;
ALTER TABLE orders ADD COLUMN download_count INTEGER NOT NULL DEFAULT 0;
CREATE INDEX IF NOT EXISTS idx_orders_token ON orders(download_token);
