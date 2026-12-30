-- Double opt-in columns for the existing test D1. Run once, after migrate-v3.sql.
ALTER TABLE subscribers ADD COLUMN status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE subscribers ADD COLUMN token TEXT;
ALTER TABLE subscribers ADD COLUMN token_expires INTEGER;
ALTER TABLE subscribers ADD COLUMN confirmed_at TEXT;
CREATE INDEX IF NOT EXISTS idx_subscribers_token ON subscribers(token);
