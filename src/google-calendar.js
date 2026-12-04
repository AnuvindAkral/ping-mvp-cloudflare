import { accountRow, fail, googleJson, seal, unseal } from "./google-crypto.js";

const CALENDAR_API = "https://www.googleapis.com/calendar/v3";

export async function calendarBusyForRange(env, start, end) {
  if (!(await accountRow(env.DB))) return [];
  const result = await googleJson(env, CALENDAR_API, "/freeBusy", {
    method: "POST",
    body: JSON.stringify({
      timeMin: new Date(start * 1000).toISOString(),
      timeMax: new Date(end * 1000).toISOString(),
      items: [{ id: "primary" }],
    }),
  });
  const calendar = result.calendars?.primary;
  if (!calendar || (Array.isArray(calendar.errors) && calendar.errors.length)) {
    fail(503, "Google Calendar could not check availability. Reconnect it in Settings.");
  }
  return (Array.isArray(calendar.busy) ? calendar.busy : [])
    .map((item) => ({
      start: Math.floor(Date.parse(item.start) / 1000),
      end: Math.floor(Date.parse(item.end) / 1000),
    }))
    .filter((item) => Number.isSafeInteger(item.start) && Number.isSafeInteger(item.end) && item.end > item.start);
}

export async function calendarBusyForDay(env, day, start, end, force = false) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) fail(400, "Invalid calendar date.");
  const account = await accountRow(env.DB);
  if (!account) return [];
  const now = Math.floor(Date.now() / 1000);
  if (!force) {
    const cached = await env.DB.prepare("SELECT ranges_json, updated FROM calendar_busy_cache WHERE day = ?")
      .bind(day).first();
    if (cached && Number(cached.updated) > now - 60) {
      try {
        const parsed = await unseal(env, cached.ranges_json);
        if (Array.isArray(parsed)) return parsed;
      } catch {
        // Refresh malformed cached data from Google.
      }
    }
  }
  const result = await googleJson(env, CALENDAR_API, "/freeBusy", {
    method: "POST",
    body: JSON.stringify({
      timeMin: new Date(start * 1000).toISOString(),
      timeMax: new Date(end * 1000).toISOString(),
      items: [{ id: "primary" }],
    }),
  });
  const calendar = result.calendars?.primary;
  if (!calendar || (Array.isArray(calendar.errors) && calendar.errors.length)) {
    fail(503, "Google Calendar could not check availability. Reconnect it in Settings.");
  }
  const ranges = (Array.isArray(calendar.busy) ? calendar.busy : [])
    .map((item) => ({
      start: Math.floor(Date.parse(item.start) / 1000),
      end: Math.floor(Date.parse(item.end) / 1000),
    }))
    .filter((item) => Number.isSafeInteger(item.start) && Number.isSafeInteger(item.end) && item.end > item.start);
  await env.DB.prepare(
    "INSERT INTO calendar_busy_cache (day, ranges_json, updated) VALUES (?, ?, ?) "
    + "ON CONFLICT(day) DO UPDATE SET ranges_json = excluded.ranges_json, updated = excluded.updated",
  ).bind(day, await seal(env, ranges), now).run();
  return ranges;
}

function eventTime(value) {
  if (typeof value?.dateTime === "string") return Math.floor(Date.parse(value.dateTime) / 1000);
  if (typeof value?.date === "string") return Math.floor(Date.parse(value.date + "T00:00:00Z") / 1000);
  return null;
}

export async function listCalendarEvents(env, days = 14) {
  if (!(await accountRow(env.DB))) return [];
  const maxDays = Math.max(1, Math.min(Number.isInteger(days) ? days : 14, 31));
  const params = new URLSearchParams({
    timeMin: new Date().toISOString(),
    timeMax: new Date(Date.now() + maxDays * 86400000).toISOString(),
    singleEvents: "true",
    orderBy: "startTime",
    maxResults: "40",
  });
  const data = await googleJson(env, CALENDAR_API, "/calendars/primary/events?" + params.toString());
  return (Array.isArray(data.items) ? data.items : [])
    .filter((event) => event.status !== "cancelled")
    .map((event) => ({
      id: typeof event.id === "string" ? event.id : "",
      summary: typeof event.summary === "string" ? event.summary.slice(0, 120) : "Busy",
      start: eventTime(event.start),
      end: eventTime(event.end),
      meetLink: typeof event.hangoutLink === "string" ? event.hangoutLink : "",
    }))
    .filter((event) => event.start && event.end && event.end > event.start);
}

function bookingEventBody(booking, zone, createMeet = false) {
  const agenda = typeof booking.agenda === "string" ? booking.agenda.trim().slice(0, 1500) : "";
  const resource = typeof booking.resourceUrl === "string" ? booking.resourceUrl : "";
  const place = typeof booking.locationLabel === "string" ? booking.locationLabel : "";
  const placeUrl = typeof booking.locationUrl === "string" ? booking.locationUrl : "";
  const title = typeof booking.meetingTitle === "string" && booking.meetingTitle.trim()
      ? booking.meetingTitle.trim().slice(0, 120)
      : "Meeting with " + String(booking.name || "Guest").slice(0, 80);
  const description = [
    `Meeting between ${String(booking.name || "Guest").slice(0, 100)} and ${String(booking.host_name || booking.hostName || "the PING host").slice(0, 100)}.`,
    agenda ? `\nAgenda:\n${agenda}` : "",
    resource ? `\nShared link or deck: ${resource}` : "",
    placeUrl ? `\nGoogle Maps: ${placeUrl}` : "",
    booking.manageUrl ? `\n\nReschedule or cancel: ${booking.manageUrl}` : "",
  ].filter(Boolean).join("\n").slice(0, 8000);
  const body = {
    summary: title,
    description,
    start: { dateTime: new Date(booking.start * 1000).toISOString(), timeZone: zone },
    end: { dateTime: new Date(booking.end * 1000).toISOString(), timeZone: zone },
    attendees: [{ email: booking.email, displayName: String(booking.name || "").slice(0, 100) }],
    visibility: "private",
    guestsCanInviteOthers: false,
    guestsCanModify: false,
    guestsCanSeeOtherGuests: false,
  };
  if (place || placeUrl) body.location = (place || placeUrl).slice(0, 700);
  if (createMeet && booking.channel === "video") {
    body.conferenceData = {
      createRequest: {
        requestId: crypto.randomUUID(),
        conferenceSolutionKey: { type: "hangoutsMeet" },
      },
    };
  }
  return body;
}

async function calendarMutation(env, method, path, body = null, allowNotFound = false) {
  return googleJson(env, CALENDAR_API, path, {
    method,
    ...(body ? { body: JSON.stringify(body) } : {}),
    ...(allowNotFound ? { allowNotFound: true } : {}),
  });
}

export async function syncBookingCalendarEvent(env, booking, zone) {
  if (!(await accountRow(env.DB))) {
    await env.DB.prepare("UPDATE bookings SET calendar_sync_status = 'not_connected', calendar_sync_updated = ? WHERE id = ?")
      .bind(Math.floor(Date.now() / 1000), booking.id).run();
    return { status: "not_connected", meetLink: "" };
  }
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare("UPDATE bookings SET calendar_sync_status = 'pending', calendar_sync_updated = ? WHERE id = ?")
    .bind(now, booking.id).run();
  try {
    const eventBody = bookingEventBody(booking, zone, true);
    const params = new URLSearchParams({ sendUpdates: "all" });
    if (booking.channel === "video") params.set("conferenceDataVersion", "1");
    const event = await calendarMutation(env, "POST", "/calendars/primary/events?" + params.toString(), eventBody);
    if (typeof event.id !== "string") fail(502, "Google Calendar did not confirm the event.");
    await env.DB.prepare("UPDATE bookings SET calendar_event_id = ?, calendar_sync_status = 'synced', calendar_sync_updated = ? WHERE id = ?")
      .bind(event.id, Math.floor(Date.now() / 1000), booking.id).run();
    return { status: "synced", meetLink: typeof event.hangoutLink === "string" ? event.hangoutLink : "" };
  } catch {
    await env.DB.prepare("UPDATE bookings SET calendar_sync_status = 'failed', calendar_sync_updated = ? WHERE id = ?")
      .bind(Math.floor(Date.now() / 1000), booking.id).run();
    return { status: "failed", meetLink: "" };
  }
}

export async function updateBookingCalendarEvent(env, booking, zone) {
  if (!(await accountRow(env.DB))) {
    await env.DB.prepare("UPDATE bookings SET calendar_sync_status = 'not_connected', calendar_sync_updated = ? WHERE id = ?")
      .bind(Math.floor(Date.now() / 1000), booking.id).run();
    return { status: "not_connected" };
  }
  if (!booking.calendar_event_id) return syncBookingCalendarEvent(env, booking, zone);
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare("UPDATE bookings SET calendar_sync_status = 'pending', calendar_sync_updated = ? WHERE id = ?")
    .bind(now, booking.id).run();
  try {
    const params = new URLSearchParams({ sendUpdates: "all" });
    if (booking.channel === "video") params.set("conferenceDataVersion", "1");
    const event = await calendarMutation(
      env,
      "PATCH",
      "/calendars/primary/events/" + encodeURIComponent(booking.calendar_event_id) + "?" + params.toString(),
      bookingEventBody(booking, zone),
    );
    await env.DB.prepare("UPDATE bookings SET calendar_sync_status = 'synced', calendar_sync_updated = ? WHERE id = ?")
      .bind(Math.floor(Date.now() / 1000), booking.id).run();
    return { status: "synced", meetLink: typeof event.hangoutLink === "string" ? event.hangoutLink : "" };
  } catch {
    await env.DB.prepare("UPDATE bookings SET calendar_sync_status = 'failed', calendar_sync_updated = ? WHERE id = ?")
      .bind(Math.floor(Date.now() / 1000), booking.id).run();
    return { status: "failed" };
  }
}

export async function deleteBookingCalendarEvent(env, booking) {
  if (!booking.calendar_event_id || !(await accountRow(env.DB))) {
    await env.DB.prepare("UPDATE bookings SET calendar_event_id = NULL, calendar_sync_status = 'not_connected', calendar_sync_updated = ? WHERE id = ?")
      .bind(Math.floor(Date.now() / 1000), booking.id).run();
    return { status: "not_connected" };
  }
  try {
    const params = new URLSearchParams({ sendUpdates: "all" });
    await calendarMutation(
      env,
      "DELETE",
      "/calendars/primary/events/" + encodeURIComponent(booking.calendar_event_id) + "?" + params.toString(),
      null,
      true,
    );
    await env.DB.prepare("UPDATE bookings SET calendar_event_id = NULL, calendar_sync_status = 'removed', calendar_sync_updated = ? WHERE id = ?")
      .bind(Math.floor(Date.now() / 1000), booking.id).run();
    return { status: "removed" };
  } catch {
    await env.DB.prepare("UPDATE bookings SET calendar_sync_status = 'failed', calendar_sync_updated = ? WHERE id = ?")
      .bind(Math.floor(Date.now() / 1000), booking.id).run();
    return { status: "failed" };
  }
}
