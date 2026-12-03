CREATE TABLE workspace_contacts (
  id TEXT PRIMARY KEY,
  email_hash TEXT NOT NULL UNIQUE,
  details_ciphertext TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'replied', 'closed')),
  follow_up_at INTEGER,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL
);
CREATE INDEX workspace_contacts_follow_up ON workspace_contacts(status, follow_up_at);

CREATE TABLE workspace_drafts (
  id TEXT PRIMARY KEY,
  content_ciphertext TEXT NOT NULL,
  created INTEGER NOT NULL,
  updated INTEGER NOT NULL
);
