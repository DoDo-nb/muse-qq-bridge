CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY, type TEXT NOT NULL,
  author_openid TEXT, group_openid TEXT,
  payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
  received_at INTEGER NOT NULL, claimed_at INTEGER, done_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_events_status ON events (status, received_at);
