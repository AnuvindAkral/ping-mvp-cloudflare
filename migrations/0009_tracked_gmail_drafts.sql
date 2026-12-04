CREATE TABLE IF NOT EXISTS tracked_gmail_drafts (
  id TEXT PRIMARY KEY,
  gmail_draft_id TEXT NOT NULL UNIQUE,
  tracking_token_hash TEXT NOT NULL,
  summary_ciphertext TEXT NOT NULL,
  opened_at INTEGER,
  created INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS tracked_gmail_drafts_created ON tracked_gmail_drafts(created);
