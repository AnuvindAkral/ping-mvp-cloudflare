CREATE TABLE IF NOT EXISTS meeting_requests (
  id TEXT PRIMARY KEY,
  start INTEGER NOT NULL,
  end INTEGER NOT NULL,
  kind TEXT NOT NULL,
  channel TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  notes TEXT NOT NULL,
  details_ciphertext TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved')),
  created INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS meeting_requests_status ON meeting_requests(status, start);
