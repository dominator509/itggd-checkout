-- v7: double opt-in, unsubscribe and weekly notes. Run ONCE on the existing D1.
ALTER TABLE subscribers ADD COLUMN status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE subscribers ADD COLUMN token TEXT;
ALTER TABLE subscribers ADD COLUMN token_expires INTEGER;
ALTER TABLE subscribers ADD COLUMN confirmed_at INTEGER;
ALTER TABLE subscribers ADD COLUMN unsub_token TEXT;
ALTER TABLE subscribers ADD COLUMN unsubscribed_at INTEGER;
ALTER TABLE subscribers ADD COLUMN notes_sent INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscribers ADD COLUMN last_note INTEGER;
CREATE INDEX IF NOT EXISTS idx_subscribers_token ON subscribers(token);
CREATE INDEX IF NOT EXISTS idx_subscribers_unsub ON subscribers(unsub_token);
