ALTER TABLE bookings ADD COLUMN calendar_event_id TEXT;
ALTER TABLE bookings ADD COLUMN calendar_sync_status TEXT NOT NULL DEFAULT 'not_connected'
  CHECK (calendar_sync_status IN ('not_connected', 'pending', 'synced', 'failed', 'removed'));
ALTER TABLE bookings ADD COLUMN calendar_sync_updated INTEGER;

CREATE TABLE IF NOT EXISTS google_accounts (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  email TEXT NOT NULL,
  token_ciphertext TEXT NOT NULL,
  token_expires INTEGER NOT NULL,
  connected_at INTEGER NOT NULL,
  history_id TEXT,
  last_synced INTEGER
);

CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY,
  admin_session_hash TEXT NOT NULL,
  verifier_ciphertext TEXT NOT NULL,
  created INTEGER NOT NULL,
  expires INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS oauth_states_expiry ON oauth_states(expires);

CREATE TABLE IF NOT EXISTS outreach_emails (
  id TEXT PRIMARY KEY,
  gmail_message_id TEXT NOT NULL UNIQUE,
  thread_id TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('gmail', 'ping')),
  summary_ciphertext TEXT NOT NULL,
  tracking_token_hash TEXT,
  opened_at INTEGER,
  replied_at INTEGER,
  send_state TEXT NOT NULL DEFAULT 'sent'
    CHECK (send_state IN ('sending', 'sent', 'failed')),
  created INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS outreach_by_sent_at ON outreach_emails(sent_at DESC);
CREATE INDEX IF NOT EXISTS outreach_by_thread ON outreach_emails(thread_id);

CREATE TABLE IF NOT EXISTS calendar_busy_cache (
  day TEXT PRIMARY KEY,
  ranges_json TEXT NOT NULL,
  updated INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS email_suppressions (
  email_hash TEXT PRIMARY KEY,
  created INTEGER NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('owner', 'unsubscribe'))
);

CREATE TABLE IF NOT EXISTS unsubscribe_tokens (
  token_hash TEXT PRIMARY KEY,
  email_hash TEXT NOT NULL,
  created INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS unsubscribe_tokens_expiry ON unsubscribe_tokens(created);
