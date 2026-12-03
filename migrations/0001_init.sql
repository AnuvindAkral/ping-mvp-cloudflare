CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  value TEXT NOT NULL
);

INSERT OR IGNORE INTO settings (id, value) VALUES (
  1,
  '{"zone":"Asia/Kolkata","days":[0,1,2,3,4],"start":"09:00","end":"19:00","before":0,"after":30,"notice":30,"horizon":14,"limit":4,"paused":false}'
);

CREATE TABLE IF NOT EXISTS bookings (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL,
  start INTEGER NOT NULL,
  end INTEGER NOT NULL,
  kind TEXT NOT NULL,
  channel TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  notes TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('booked', 'cancelled'))
);

CREATE INDEX IF NOT EXISTS active_slots ON bookings(status, start, end);
CREATE INDEX IF NOT EXISTS bookings_by_day ON bookings(status, start);

CREATE TABLE IF NOT EXISTS blocks (
  id TEXT PRIMARY KEY,
  start INTEGER NOT NULL,
  end INTEGER NOT NULL,
  label TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS blocks_by_time ON blocks(start, end);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  notes TEXT NOT NULL,
  created INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS outcomes (
  booking_id TEXT PRIMARY KEY,
  outcome TEXT NOT NULL,
  next_action TEXT NOT NULL,
  FOREIGN KEY (booking_id) REFERENCES bookings(id)
);

CREATE TABLE IF NOT EXISTS admin_sessions (
  id_hash TEXT PRIMARY KEY,
  expires INTEGER NOT NULL,
  created INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS admin_sessions_expiry ON admin_sessions(expires);
