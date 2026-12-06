CREATE TABLE meeting_requests_next (
  id TEXT PRIMARY KEY,
  start INTEGER NOT NULL,
  end INTEGER NOT NULL,
  kind TEXT NOT NULL,
  channel TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  notes TEXT NOT NULL,
  details_ciphertext TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined')),
  created INTEGER NOT NULL,
  alert_sent_at INTEGER,
  decision_message_id TEXT,
  decided_at INTEGER
);
INSERT INTO meeting_requests_next (id, start, end, kind, channel, name, email, notes, details_ciphertext, status, created)
  SELECT id, start, end, kind, channel, name, email, notes, details_ciphertext, status, created FROM meeting_requests;
DROP TABLE meeting_requests;
ALTER TABLE meeting_requests_next RENAME TO meeting_requests;
CREATE INDEX meeting_requests_status ON meeting_requests(status, start);
CREATE TABLE meeting_decision_sync (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  checked_at INTEGER NOT NULL
);
INSERT INTO meeting_decision_sync (id, checked_at) VALUES (1, 0);
