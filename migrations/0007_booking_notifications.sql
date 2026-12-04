ALTER TABLE bookings ADD COLUMN manage_url_ciphertext TEXT;

CREATE TABLE booking_notifications (
  id TEXT PRIMARY KEY,
  booking_id TEXT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
  scheduled_start INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('confirmed', 'rescheduled', 'cancelled', 'reminder_24h', 'reminder_1h')),
  recipient_role TEXT NOT NULL CHECK (recipient_role IN ('host', 'guest')),
  due_at INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sending', 'sent', 'failed', 'cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_attempt_at INTEGER,
  sent_at INTEGER,
  UNIQUE (booking_id, scheduled_start, kind, recipient_role)
);

CREATE INDEX booking_notifications_due ON booking_notifications(state, due_at);
CREATE INDEX booking_notifications_booking ON booking_notifications(booking_id, scheduled_start, kind);

UPDATE settings
SET value = json_set(value,
  '$.hostName', 'Anuvind Akral',
  '$.pageTitle', 'Choose a time that works for you.',
  '$.pageIntro', 'Pick a quick chat, a work conversation, an ideas session, or coffee. I’ll send the calendar invite to your email.'
)
WHERE id = 1
  AND json_extract(value, '$.hostName') = 'Anuvind Akral'
  AND json_extract(value, '$.pageTitle') = 'A good conversation starts here.'
  AND json_extract(value, '$.pageIntro') = 'Pick a time that works. I’ll send a calendar invitation with the details.';
