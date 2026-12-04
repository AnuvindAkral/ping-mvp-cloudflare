ALTER TABLE bookings ADD COLUMN host_name TEXT NOT NULL DEFAULT '';
ALTER TABLE bookings ADD COLUMN guest_details_ciphertext TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS bookings_by_guest_email
  ON bookings(lower(email), status, start);

CREATE TABLE IF NOT EXISTS booking_email_verifications (
  email_hash TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  verified_until INTEGER,
  last_sent INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS booking_email_verifications_expiry
  ON booking_email_verifications(expires, verified_until);

CREATE TABLE IF NOT EXISTS booking_email_send_limits (
  email_hash TEXT PRIMARY KEY,
  last_sent INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS booking_email_send_limits_recent
  ON booking_email_send_limits(last_sent);
