-- Adds the opt-in table to the existing test D1.
CREATE TABLE IF NOT EXISTS subscribers (
  email TEXT PRIMARY KEY, source TEXT NOT NULL, test INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
