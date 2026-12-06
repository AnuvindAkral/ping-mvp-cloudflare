import { accountRow, b64url, googleJson, randomId, unseal } from "./google-crypto.js";
import { plainTextFromPayload } from "./google-mail.js";

const api = "https://gmail.googleapis.com/gmail/v1";
const encoder = new TextEncoder();

function header(headers, name) {
  return (headers || []).find((item) => item.name?.toLowerCase() === name)?.value || "";
}

function address(value) {
  const match = /<([^<>]+)>\s*$/.exec(value);
  return (match ? match[1] : value).trim().toLowerCase();
}

export async function sendMeetingMail(env, to, subject, body) {
  const account = await accountRow(env.DB);
  if (!account) return false;
  if (!/^[^\r\n]+$/.test(to) || !/^[^\r\n]+$/.test(subject)) throw new Error("Invalid mail header.");
  const encodedBody = b64url(encoder.encode(body));
  const mime = [
    `From: ${account.email}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    (encodedBody.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - encodedBody.length % 4) % 4)).match(/.{1,76}/g)?.join("\r\n") || "",
    "",
  ].join("\r\n");
  const sent = await googleJson(env, api, "/users/me/messages/send", {
    method: "POST", body: JSON.stringify({ raw: b64url(encoder.encode(mime)) }),
  });
  if (typeof sent.id !== "string") throw new Error("Google did not confirm the message.");
  return true;
}

export async function sendMeetingRequestAlert(env, row, zone) {
  const account = await accountRow(env.DB);
  if (!account) return false;
  const details = row.details || (row.details_ciphertext ? await unseal(env, row.details_ciphertext) : {});
  const when = new Intl.DateTimeFormat("en", {
    timeZone: zone, dateStyle: "full", timeStyle: "short",
  }).format(new Date(row.start * 1000));
  const body = [
    `${row.name} requested a meeting.`, "",
    `When: ${when} (${zone})`,
    `Email: ${row.email}`,
    `Type: ${row.kind}; ${row.channel}`,
    details.meetingTitle ? `Title: ${details.meetingTitle}` : "",
    details.agenda ? `Agenda: ${details.agenda}` : "",
    details.locationLabel ? `Place: ${details.locationLabel}` : "",
    details.locationUrl ? `Map: ${details.locationUrl}` : "",
    details.resourceUrl ? `Shared link: ${details.resourceUrl}` : "",
    row.notes ? `Note: ${row.notes}` : "",
    "",
    "To schedule it, reply with APPROVE on the first line.",
    "To decline it, reply with DECLINE on the first line.",
    "PING will check your Sent mail within five minutes. It will check your calendar before approving.",
  ].filter((line) => line !== null).join("\n");
  const sent = await sendMeetingMail(env, account.email, `PING request ${row.id}`, body);
  if (sent) await env.DB.prepare("UPDATE meeting_requests SET alert_sent_at = ? WHERE id = ? AND alert_sent_at IS NULL")
    .bind(Math.floor(Date.now() / 1000), row.id).run();
  return sent;
}

export async function retryMeetingRequestAlerts(env, zone) {
  const rows = await env.DB.prepare("SELECT * FROM meeting_requests WHERE status = 'pending' AND alert_sent_at IS NULL AND start > ? ORDER BY created LIMIT 10")
    .bind(Math.floor(Date.now() / 1000)).all();
  for (const row of rows.results || []) {
    try { await sendMeetingRequestAlert(env, row, zone); } catch { /* retry on the next scheduled run */ }
  }
}

export async function processMeetingDecisions(env, decide) {
  const owner = await accountRow(env.DB);
  if (!owner) return 0;
  const pending = await env.DB.prepare("SELECT COUNT(*) AS n FROM meeting_requests WHERE status = 'pending' AND start > ?")
    .bind(Math.floor(Date.now() / 1000)).first();
  if (!pending?.n) return 0;
  const now = Math.floor(Date.now() / 1000);
  const sync = await env.DB.prepare("SELECT checked_at FROM meeting_decision_sync WHERE id = 1").first();
  const after = Math.max(now - 60 * 86400, Number(sync?.checked_at || 0) - 7200);
  const params = new URLSearchParams({ q: `in:sent to:${owner.email} "PING request" after:${after}`, maxResults: "100" });
  let processed = 0;
  let pageToken = "";
  let exhausted = false;
  for (let pageIndex = 0; pageIndex < 5; pageIndex += 1) {
    if (pageToken) params.set("pageToken", pageToken);
    const list = await googleJson(env, api, "/users/me/messages?" + params);
    for (const item of list.messages || []) {
      if (typeof item.id !== "string") continue;
      const message = await googleJson(env, api, "/users/me/messages/" + encodeURIComponent(item.id) + "?format=full");
      if (!message.labelIds?.includes("SENT")) continue;
      const headers = message.payload?.headers || [];
      const subject = header(headers, "subject");
      const match = /^Re:\s*PING request ([a-f0-9]{24})$/i.exec(subject.trim());
      if (!match) continue;
      const row = await env.DB.prepare("SELECT id, alert_sent_at, decision_message_id FROM meeting_requests WHERE id = ? AND status = 'pending'")
        .bind(match[1]).first();
      if (!row?.alert_sent_at || row.decision_message_id === item.id || Number(message.internalDate || 0) / 1000 < row.alert_sent_at) continue;
      if (address(header(headers, "from")) !== owner.email.toLowerCase()
        || address(header(headers, "to")) !== owner.email.toLowerCase()) continue;
      const first = plainTextFromPayload(message.payload).trimStart().split(/\r?\n/, 1)[0].trim().toUpperCase();
      if (first !== "APPROVE" && first !== "DECLINE") continue;
      try {
        await decide(row.id, first, item.id);
        processed += 1;
      } catch (error) {
        if (error?.status !== 409) continue;
        await env.DB.prepare("UPDATE meeting_requests SET decision_message_id = ? WHERE id = ? AND status = 'pending'")
          .bind(item.id, row.id).run();
        try {
          await sendMeetingMail(env, owner.email, `PING could not book ${row.id}`,
            "That time is no longer available. The request is still pending. Ask the guest for another time, or choose a different slot in PING.");
        } catch { /* the request remains visible in Meetings */ }
      }
    }
    if (!list.nextPageToken) { exhausted = true; break; }
    pageToken = list.nextPageToken;
  }
  if (exhausted) await env.DB.prepare("UPDATE meeting_decision_sync SET checked_at = ? WHERE id = 1").bind(now).run();
  return processed;
}

export async function queueBookingReminders(env, bookingId, start) {
  const now = Math.floor(Date.now() / 1000);
  for (const [kind, seconds] of [["reminder_24h", 86400], ["reminder_1h", 3600]]) {
    const due = start - seconds;
    if (due <= now) continue;
    for (const role of ["host", "guest"]) {
      await env.DB.prepare(
        "INSERT INTO booking_notifications (id, booking_id, scheduled_start, kind, recipient_role, due_at, state) VALUES (?, ?, ?, ?, ?, ?, 'pending') "
        + "ON CONFLICT(booking_id, scheduled_start, kind, recipient_role) DO UPDATE SET due_at = excluded.due_at, state = 'pending', attempts = 0, last_attempt_at = NULL, sent_at = NULL",
      ).bind(randomId(), bookingId, start, kind, role, due).run();
    }
  }
}

export async function cancelBookingReminders(env, bookingId) {
  await env.DB.prepare("UPDATE booking_notifications SET state = 'cancelled' WHERE booking_id = ? AND state IN ('pending', 'failed')")
    .bind(bookingId).run();
}

export async function sendDueBookingReminders(env, zone) {
  const now = Math.floor(Date.now() / 1000);
  const due = await env.DB.prepare(
    "SELECT n.*, b.name, b.email, b.kind AS meeting_kind, b.channel, b.status AS booking_status "
    + "FROM booking_notifications n JOIN bookings b ON b.id = n.booking_id "
    + "WHERE n.due_at <= ? AND n.due_at > ? AND n.state IN ('pending', 'failed', 'sending') AND n.attempts < 3 "
    + "AND (n.last_attempt_at IS NULL OR n.last_attempt_at <= ?) ORDER BY n.due_at LIMIT 20",
  ).bind(now, now - 6 * 3600, now - 600).all();
  for (const row of due.results || []) {
    if (row.booking_status !== "booked" || row.scheduled_start !== (await env.DB.prepare("SELECT start FROM bookings WHERE id = ?").bind(row.booking_id).first())?.start) {
      await env.DB.prepare("UPDATE booking_notifications SET state = 'cancelled' WHERE id = ?").bind(row.id).run();
      continue;
    }
    const claimed = await env.DB.prepare("UPDATE booking_notifications SET state = 'sending', attempts = attempts + 1, last_attempt_at = ? WHERE id = ? AND state IN ('pending', 'failed', 'sending') RETURNING id")
      .bind(now, row.id).first();
    if (!claimed) continue;
    const account = await accountRow(env.DB);
    if (!account) {
      await env.DB.prepare("UPDATE booking_notifications SET state = 'failed' WHERE id = ?").bind(row.id).run();
      continue;
    }
    const recipient = row.recipient_role === "host" ? account.email : row.email;
    const when = new Intl.DateTimeFormat("en", { timeZone: zone, dateStyle: "full", timeStyle: "short" })
      .format(new Date(row.scheduled_start * 1000));
    const label = row.kind === "reminder_24h" ? "tomorrow" : "in about an hour";
    const body = row.recipient_role === "host"
      ? `Your ${row.meeting_kind} meeting with ${row.name} is ${label}.\n\n${when} (${zone})\nGuest: ${row.email}\n\nThe details are in your Google Calendar event.`
      : `Hi ${row.name},\n\nA reminder that our ${row.meeting_kind} meeting is ${label}. Your Google Calendar invitation shows the time in your own timezone and has the meeting details.\n\nSee you soon!`;
    try {
      await sendMeetingMail(env, recipient, "Reminder: your PING meeting", body);
      await env.DB.prepare("UPDATE booking_notifications SET state = 'sent', sent_at = ? WHERE id = ?")
        .bind(Math.floor(Date.now() / 1000), row.id).run();
    } catch {
      await env.DB.prepare("UPDATE booking_notifications SET state = 'failed' WHERE id = ?").bind(row.id).run();
    }
  }
}
