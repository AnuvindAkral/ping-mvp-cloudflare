import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test, { afterEach, beforeEach } from "node:test";
import worker from "../src/index.js";
import { unseal } from "../src/google-crypto.js";

const migrations = [
  readFileSync(new URL("../migrations/0001_init.sql", import.meta.url), "utf8"),
  readFileSync(new URL("../migrations/0002_outreach.sql", import.meta.url), "utf8"),
  readFileSync(new URL("../migrations/0003_sync_cursor.sql", import.meta.url), "utf8"),
  readFileSync(new URL("../migrations/0004_workspace.sql", import.meta.url), "utf8"),
  readFileSync(new URL("../migrations/0005_scheduling_defaults.sql", import.meta.url), "utf8"),
  readFileSync(new URL("../migrations/0006_experiments.sql", import.meta.url), "utf8"),
  readFileSync(new URL("../migrations/0007_booking_notifications.sql", import.meta.url), "utf8"),
  readFileSync(new URL("../migrations/0008_guest_booking_details.sql", import.meta.url), "utf8"),
  readFileSync(new URL("../migrations/0009_tracked_gmail_drafts.sql", import.meta.url), "utf8"),
  readFileSync(new URL("../migrations/0010_mail_sync_lock.sql", import.meta.url), "utf8"),
  readFileSync(new URL("../migrations/0011_meeting_requests.sql", import.meta.url), "utf8"),
  readFileSync(new URL("../migrations/0012_gmail_meeting_decisions.sql", import.meta.url), "utf8"),
];
const PASSWORD = "test-only-admin-password-".padEnd(40, "x");
const fixedNow = Math.floor(Date.parse("2026-12-07T03:00:00Z") / 1000);
const realNow = Date.now;
const realFetch = globalThis.fetch;

class TestD1 {
  constructor() {
    this.sqlite = new DatabaseSync(":memory:");
    for (const migration of migrations) this.sqlite.exec(migration);
  }
  prepare(sql) {
    const db = this.sqlite;
    const statement = (values) => ({
      first: async () => db.prepare(sql).get(...values) ?? null,
      all: async () => ({ success: true, results: db.prepare(sql).all(...values) }),
      run: async () => {
        const result = db.prepare(sql).run(...values);
        return { success: true, meta: { changes: Number(result.changes) } };
      },
    });
    return {
      ...statement([]),
      bind: (...values) => statement(values),
    };
  }
}

let db;
let env;

beforeEach(() => {
  Date.now = () => fixedNow * 1000;
  db = new TestD1();
  env = {
    APP_ENV: "production",
    DB: db,
    PING_ADMIN_PASSWORD: PASSWORD,
    PING_DATA_ENCRYPTION_KEY: "ab".repeat(32),
    PING_TURNSTILE_SITE_KEY: "ping-production-site-key",
    PING_TURNSTILE_SECRET_KEY: "ping-production-secret-key",
    READ_LIMITER: { limit: async () => ({ success: true }) },
    WRITE_LIMITER: { limit: async () => ({ success: true }) },
    AUTH_LIMITER: { limit: async () => ({ success: true }) },
    ADMIN_LIMITER: { limit: async () => ({ success: true }) },
    EMAIL_LIMITER: { limit: async () => ({ success: true }) },
  };
  globalThis.fetch = async (input, init) => {
    if (new URL(input).hostname === "cloudflare-dns.com") {
      return Response.json({ Status: 0, Answer: [{ type: 15, data: "10 mx.example.org." }] });
    }
    assert.equal(String(input), "https://challenges.cloudflare.com/turnstile/v0/siteverify");
    const params = new URLSearchParams(init.body);
    const token = params.get("response");
    const action = token === "valid-message" ? "message" : "booking";
    return Response.json({
      success: token === "valid-message" || token === "valid-booking",
      hostname: "ping.test",
      action,
    });
  };
});

afterEach(() => {
  Date.now = realNow;
  globalThis.fetch = realFetch;
  db?.sqlite.close();
});

function request(path, { method = "GET", body, headers = {}, origin = "https://ping.test" } = {}) {
  const requestHeaders = new Headers({ "CF-Connecting-IP": "203.0.113.9", ...headers });
  if (method === "POST" && origin !== null) requestHeaders.set("Origin", origin);
  if (body !== undefined) requestHeaders.set("Content-Type", "application/json");
  return new Request(new URL(path, "https://ping.test"), {
    method,
    headers: requestHeaders,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function call(path, options = {}) {
  const response = await worker.fetch(request(path, options), env);
  const body = response.status === 204 ? null : await response.json();
  return { response, body };
}

async function post(path, body, options = {}) {
  return call(path, { method: "POST", body, ...options });
}

async function availableSlots(day = "2026-12-07", kind = "work") {
  const result = await call(`/api/slots?${new URLSearchParams({ day, kind })}`);
  assert.equal(result.response.status, 200, JSON.stringify(result.body));
  return result.body.slots;
}

function bookingPayload(start, extra = {}) {
  return {
    name: "Test User",
    email: "test@example.org",
    notes: "Hello",
    kind: "work",
    start,
    channel: "video",
    turnstileToken: "valid-booking",
    ...extra,
  };
}

async function reserve(start, extra = {}) {
  return post("/api/book", bookingPayload(start, extra));
}

async function adminCookie() {
  const result = await post("/api/auth/login", { password: PASSWORD });
  assert.equal(result.response.status, 200, JSON.stringify(result.body));
  const raw = result.response.headers.get("Set-Cookie");
  assert.ok(raw);
  return raw.split(";", 1)[0];
}

test("notice: first availability respects the minimum notice", async () => {
  const slots = await availableSlots();
  assert.ok(slots[0] >= fixedNow + 1800);
});

test("booking accepts mixed-case email, apostrophes, and Unicode names", async () => {
  const slot = (await availableSlots())[0];
  const booking = await reserve(slot, { name: "O'Neill – Zoë", email: "Casey.Example@example.org" });
  assert.equal(booking.response.status, 200);
  const stored = db.sqlite.prepare("SELECT name, email FROM bookings WHERE id = ?").get(booking.body.id);
  assert.equal(stored.name, "O'Neill – Zoë");
  assert.equal(stored.email, "casey.example@example.org");
});

test("guest can book directly with an email address and no confirmation-code step", async () => {
  const result = await post("/api/book", bookingPayload((await availableSlots())[0]));
  assert.equal(result.response.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.status, "booked");
  const obsoleteRoute = await post("/api/verify-email", { email: "test@example.org", action: "send" });
  assert.equal(obsoleteRoute.response.status, 404);
});

test("booking rejects an unfinished email address before reserving a slot", async () => {
  const slot = (await availableSlots())[0];
  for (const email of ["name@host", "name@", "not-an-email"]) {
    const result = await reserve(slot, { email });
    assert.equal(result.response.status, 400, email);
    assert.match(result.body.error, /valid name, email/i);
  }
});

test("email domain check queries only public DNS and accepts MX or implicit address routing", async () => {
  const queried = [];
  globalThis.fetch = async (input) => {
    const query = new URL(input);
    assert.equal(query.hostname, "cloudflare-dns.com");
    assert.equal(query.searchParams.get("name"), "example.org");
    queried.push(query.searchParams.get("type"));
    return query.searchParams.get("type") === "A"
      ? Response.json({ Status: 0, Answer: [{ type: 1, data: "203.0.113.10" }] })
      : Response.json({ Status: 0, Answer: [] });
  };
  const result = await call("/api/email-domain?domain=example.org");
  assert.equal(result.response.status, 200);
  assert.equal(result.body.routable, true);
  assert.deepEqual(queried, ["MX", "A", "AAAA"]);
});

test("email domain check reports missing mail routing and blocks booking server-side", async () => {
  globalThis.fetch = async (input, init) => {
    if (new URL(input).hostname === "cloudflare-dns.com") return Response.json({ Status: 3 });
    assert.equal(String(input), "https://challenges.cloudflare.com/turnstile/v0/siteverify");
    return Response.json({ success: true, hostname: "ping.test", action: "booking" });
  };
  const status = await call("/api/email-domain?domain=invalid.example");
  assert.equal(status.response.status, 200);
  assert.equal(status.body.routable, false);
  const booking = await reserve((await availableSlots())[0], { email: "guest@invalid.example" });
  assert.equal(booking.response.status, 400);
  assert.match(booking.body.error, /Enter a valid email address/i);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS count FROM bookings").get().count, 0);
});

test("email domain check respects Null MX and does not fall back to web addresses", async () => {
  const queried = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    if (url.hostname === "cloudflare-dns.com") {
      queried.push(url.searchParams.get("type"));
      return Response.json({ Status: 0, Answer: [{ type: 15, data: "0 ." }] });
    }
    assert.equal(String(input), "https://challenges.cloudflare.com/turnstile/v0/siteverify");
    return Response.json({ success: true, hostname: "ping.test", action: "booking" });
  };
  const result = await call("/api/email-domain?domain=no-mail.example");
  assert.equal(result.body.routable, false);
  assert.deepEqual(queried, ["MX"]);
});

test("booking saves the title, agenda, shared link, and offline location", async () => {
  const slot = (await availableSlots("2026-12-07", "coffee"))[0];
  const result = await reserve(slot, {
    kind: "coffee", channel: "in-person", meetingTitle: "Coffee and product ideas",
    agenda: "Talk through onboarding and first users.", resourceUrl: "https://example.org/brief",
    locationLabel: "Cafe Central", locationUrl: "https://maps.google.com/maps?q=Cafe+Central",
  });
  assert.equal(result.response.status, 200, JSON.stringify(result.body));
  const stored = db.sqlite.prepare("SELECT host_name, guest_details_ciphertext FROM bookings WHERE id = ?").get(result.body.id);
  assert.equal(stored.host_name, "PING host");
  assert.doesNotMatch(stored.guest_details_ciphertext, /Coffee and product ideas|Cafe Central|maps\.google|example\.org/);
  const guestDetails = await unseal(env, stored.guest_details_ciphertext);
  assert.equal(guestDetails.meetingTitle, "Coffee and product ideas");
  assert.equal(guestDetails.agenda, "Talk through onboarding and first users.");
  assert.equal(guestDetails.locationLabel, "Cafe Central");
  assert.equal(guestDetails.locationUrl, "https://maps.google.com/maps?q=Cafe+Central");
  assert.equal(guestDetails.resourceUrl, "https://example.org/brief");
  const cookie = await adminCookie();
  const dashboard = await call("/api/admin/dashboard", { headers: { Cookie: cookie } });
  assert.equal(dashboard.response.status, 200);
  assert.equal(dashboard.body.bookings[0].agenda, "Talk through onboarding and first users.");
  assert.equal(dashboard.body.bookings[0].location_label, "Cafe Central");
  assert.equal("guest_details_ciphertext" in dashboard.body.bookings[0], false);
});

test("custom time is only a request until the host approves it", async () => {
  const start = fixedNow + 3 * 86400;
  const payload = { name: "Guest", email: "guest@example.org", notes: "A short discussion", kind: "coffee",
    channel: "in-person", start, locationLabel: "Cafe Central", locationUrl: "https://maps.google.com/maps?q=Cafe", turnstileToken: "valid-booking" };
  const requested = await post("/api/meeting-requests", payload);
  assert.equal(requested.response.status, 201);
  assert.equal(requested.body.status, "requested");
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM bookings").get().n, 0);
  const cookie = await adminCookie();
  const dashboard = await call("/api/admin/dashboard", { headers: { Cookie: cookie } });
  assert.equal(dashboard.body.meetingRequests.length, 1);
  assert.equal(dashboard.body.meetingRequests[0].locationLabel, "Cafe Central");
  const id = dashboard.body.meetingRequests[0].id;
  const denied = await post(`/api/admin/meeting-requests/${id}/approve`, {});
  assert.equal(denied.response.status, 401);
  const disconnected = await post(`/api/admin/meeting-requests/${id}/approve`, {}, { headers: { Cookie: cookie } });
  assert.equal(disconnected.response.status, 409);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM bookings").get().n, 0);
  await post("/api/meeting-requests", { ...payload, start: start + 86400 });
  const third = await post("/api/meeting-requests", { ...payload, start: start + 2 * 86400 });
  assert.equal(third.response.status, 409);
});

test("offline bookings require a place and only accept secure links", async () => {
  const slot = (await availableSlots("2026-12-07", "coffee"))[0];
  const missing = await reserve(slot, { kind: "coffee", channel: "in-person" });
  assert.equal(missing.response.status, 400);
  assert.match(missing.body.error, /coffee meeting place/i);
  const unsafe = await reserve(slot, {
    kind: "coffee", channel: "in-person", locationLabel: "Cafe", locationUrl: "javascript:alert(1)",
  });
  assert.equal(unsafe.response.status, 400);
  assert.match(unsafe.body.error, /https/i);
});

test("a guest can keep at most two upcoming active bookings by email", async () => {
  const slots = await availableSlots();
  const first = await reserve(slots[0], { email: "Casey@example.org" });
  const second = await reserve(slots[0] + 3600, { email: "casey@example.org" });
  const third = await reserve(slots[0] + 7200, { email: "CASEY@example.org" });
  assert.equal(first.response.status, 200);
  assert.equal(second.response.status, 200);
  assert.equal(first.body.additionalBookingAvailable, true);
  assert.equal(second.body.additionalBookingAvailable, false);
  assert.equal(third.response.status, 409);
  assert.match(third.body.error, /two upcoming/i);
  await post("/api/cancel", { id: first.body.id, token: first.body.token });
  assert.equal((await reserve(slots[0] + 7200, { email: "casey@example.org" })).response.status, 200);
});

test("parallel attempts cannot exceed the two-booking email cap", async () => {
  const start = (await availableSlots())[0];
  const attempts = await Promise.all(Array.from({ length: 32 }, (_, index) =>
    reserve(start + (index % 4) * 3600, { email: "parallel@example.org" })));
  assert.equal(attempts.filter((item) => item.response.status === 200).length, 2, JSON.stringify(attempts.map(({ response, body }) => [response.status, body.error])));
  assert.equal(attempts.filter((item) => item.response.status === 409).length, 30, JSON.stringify(attempts.map(({ response, body }) => [response.status, body.error])));
});

test("booking page has no email-code or calendar-file step", () => {
  const frontend = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  assert.doesNotMatch(frontend, /Email me a code|Six-digit email code|verify-email|ping-meeting\.ics|Add to your calendar/);
  assert.match(frontend, /Email address \(required\)/);
  assert.match(frontend, /email\.pattern =/);
  assert.match(frontend, /Enter a valid email address/);
  assert.match(frontend, /api\(`\/api\/email-domain\?domain=/);
  assert.match(frontend, /Email format looks right/);
  assert.doesNotMatch(frontend, /Email format verified/);
  assert.doesNotMatch(frontend, /mail-routing DNS|specific inbox/);
  assert.match(frontend, /submit\.disabled = submitting \|\|/);
  assert.match(frontend, /Book this time/);
});

test("buffer: consecutive meetings include the recovery gap", async () => {
  const slots = await availableSlots();
  assert.equal((await reserve(slots[0])).response.status, 200);
  assert.equal((await availableSlots())[0], slots[0] + 3600);
});

test("overlap: unavailable slots cannot be double-booked", async () => {
  const slot = (await availableSlots())[0];
  assert.equal((await reserve(slot)).response.status, 200);
  const conflict = await reserve(slot + 900);
  assert.equal(conflict.response.status, 409);
});

test("concurrency: only one simultaneous reservation can claim a slot", async () => {
  const slot = (await availableSlots())[0];
  const attempts = await Promise.all(Array.from({ length: 8 }, () => reserve(slot)));
  assert.equal(attempts.filter((attempt) => attempt.response.status === 200).length, 1);
  assert.equal(attempts.filter((attempt) => attempt.response.status === 409).length, 7);
});

test("cancel: cancellation releases the reservation", async () => {
  const slot = (await availableSlots())[0];
  const booking = await reserve(slot);
  const canceled = await post("/api/cancel", { id: booking.body.id, token: booking.body.token });
  assert.equal(canceled.body.status, "cancelled");
  assert.ok((await availableSlots()).includes(slot));
});

test("cancel: invalid management tokens are rejected", async () => {
  const result = await post("/api/cancel", { id: "not-a-real-id", token: "bad" });
  assert.equal(result.response.status, 400);
});

test("block: manual busy time excludes buffered slots", async () => {
  const slot = (await availableSlots())[0];
  const cookie = await adminCookie();
  const block = await post("/api/admin/block", { start: slot, end: slot + 1800, label: "Focus" }, { headers: { Cookie: cookie } });
  assert.equal(block.response.status, 200);
  const available = await availableSlots();
  assert.ok(!available.includes(slot));
  assert.ok(!available.includes(slot + 1800));
  assert.ok(available.includes(slot + 3600));
});

test("daily limit: bookings stop at the configured cap", async () => {
  const cookie = await adminCookie();
  assert.equal((await post("/api/admin/settings", { limit: 1 }, { headers: { Cookie: cookie } })).response.status, 200);
  const slot = (await availableSlots())[0];
  assert.equal((await reserve(slot)).response.status, 200);
  assert.deepEqual(await availableSlots(), []);
});

test("pause: pausing removes public availability", async () => {
  const cookie = await adminCookie();
  assert.equal((await post("/api/admin/settings", { paused: true }, { headers: { Cookie: cookie } })).response.status, 200);
  assert.deepEqual(await availableSlots(), []);
});

test("weekend: disabled weekdays have no slots", async () => {
  assert.deepEqual(await availableSlots("2026-12-12"), []);
});

test("horizon: dates outside the booking horizon are hidden", async () => {
  const cookie = await adminCookie();
  await post("/api/admin/settings", { horizon: 1 }, { headers: { Cookie: cookie } });
  assert.deepEqual(await availableSlots("2026-12-08"), []);
});

test("end buffer: working hours include only meetings that fit", async () => {
  const cookie = await adminCookie();
  await post("/api/admin/settings", { start: "09:00", end: "10:00" }, { headers: { Cookie: cookie } });
  assert.equal((await availableSlots()).length, 1);
});

test("message: visitor messages are stored for the private inbox", async () => {
  const result = await post("/api/message", {
    name: "A", email: "a@b.co", notes: "Hi", turnstileToken: "valid-message",
  });
  assert.equal(result.response.status, 200);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM messages").get().n, 1);
});

test("private token: admin dashboard never returns management credentials", async () => {
  const slot = (await availableSlots())[0];
  const booking = await reserve(slot);
  const cookie = await adminCookie();
  const dashboard = await call("/api/admin/dashboard", { headers: { Cookie: cookie } });
  assert.equal(dashboard.response.status, 200);
  assert.equal("token" in dashboard.body.bookings[0], false);
  assert.equal("token_hash" in dashboard.body.bookings[0], false);
  assert.notEqual(db.sqlite.prepare("SELECT token_hash FROM bookings WHERE id = ?").get(booking.body.id).token_hash, booking.body.token);
});

test("settings: invalid values are rejected", async () => {
  const cookie = await adminCookie();
  const result = await post("/api/admin/settings", { after: -5 }, { headers: { Cookie: cookie } });
  assert.equal(result.response.status, 400);
});

test("DST spring: scheduling covers real elapsed time across the clock change", async () => {
  Date.now = () => Date.parse("2027-03-13T00:00:00Z");
  const cookie = await adminCookie();
  const settings = { zone: "America/New_York", days: [0], start: "01:00", end: "05:00", horizon: 90, after: 0 };
  assert.equal((await post("/api/admin/settings", settings, { headers: { Cookie: cookie } })).response.status, 200);
  assert.equal((await availableSlots("2027-03-14")).length, 11);
});

test("suggestions: three upcoming days are returned in order", async () => {
  const response = await call("/api/suggested?kind=work");
  const firstSlot = (await availableSlots())[0];
  assert.equal(response.body.suggested.length, 3);
  assert.equal(response.body.suggested[0].start, firstSlot);
});

test("reschedule: changing a booking is atomic and releases its old time", async () => {
  const slot = (await availableSlots())[0];
  const booking = await reserve(slot);
  const next = slot + 7200;
  const moved = await post("/api/reschedule", { id: booking.body.id, token: booking.body.token, start: next });
  assert.equal(moved.response.status, 200);
  assert.ok((await availableSlots()).includes(slot));
  assert.ok(!(await availableSlots()).includes(next));
});

test("reschedule: a stale second change cannot overwrite a newer time", async () => {
  const slots = await availableSlots();
  const booking = await reserve(slots[0]);
  const changes = await Promise.all([
    post("/api/reschedule", { id: booking.body.id, token: booking.body.token, start: slots[0] + 7200 }),
    post("/api/reschedule", { id: booking.body.id, token: booking.body.token, start: slots[0] + 10800 }),
  ]);
  assert.deepEqual(changes.map((change) => change.response.status).sort(), [200, 409]);
  const managed = await post("/api/manage", { id: booking.body.id, token: booking.body.token });
  assert.ok([slots[0] + 7200, slots[0] + 10800].includes(managed.body.start));
});

test("reschedule conflict: failure preserves the existing reservation", async () => {
  const slots = await availableSlots();
  const first = await reserve(slots[0]);
  const second = await reserve(slots[0] + 7200);
  const conflict = await post("/api/reschedule", { id: first.body.id, token: first.body.token, start: second.body.start });
  assert.equal(conflict.response.status, 409);
  const managed = await post("/api/manage", { id: first.body.id, token: first.body.token });
  assert.equal(managed.body.start, slots[0]);
});

test("reschedule at the daily cap remains possible for the existing guest", async () => {
  const cookie = await adminCookie();
  await post("/api/admin/settings", { limit: 1 }, { headers: { Cookie: cookie } });
  const slot = (await availableSlots())[0];
  const booking = await reserve(slot);
  const options = await post("/api/manage/slots", { id: booking.body.id, token: booking.body.token, day: "2026-12-07" });
  assert.ok(options.body.slots.length > 0);
});

test("manage: invalid guest tokens do not disclose booking details", async () => {
  const slot = (await availableSlots())[0];
  const booking = await reserve(slot);
  const result = await post("/api/manage", { id: booking.body.id, token: "wrong" });
  assert.equal(result.response.status, 400);
  assert.deepEqual(Object.keys(result.body), ["error"]);
});

test("outcome: private follow-up data is saved for the host", async () => {
  const slot = (await availableSlots())[0];
  const booking = await reserve(slot);
  const cookie = await adminCookie();
  const saved = await post("/api/admin/outcome", { id: booking.body.id, outcome: "opportunity", next_action: "Follow up" }, { headers: { Cookie: cookie } });
  assert.equal(saved.response.status, 200);
  const dashboard = await call("/api/admin/dashboard", { headers: { Cookie: cookie } });
  assert.equal(dashboard.body.outcomes[booking.body.id].next_action, "Follow up");
});

test("admin: dashboard data is inaccessible without a valid session", async () => {
  const result = await call("/api/admin/dashboard");
  assert.equal(result.response.status, 401);
});

test("admin login: cookie is secure, HttpOnly, same-site, host-only, and expiring", async () => {
  const result = await post("/api/auth/login", { password: PASSWORD });
  assert.equal(result.response.status, 200);
  const cookie = result.response.headers.get("Set-Cookie");
  assert.match(cookie, /^__Host-ping_admin=/);
  assert.match(cookie, /; Path=\//);
  assert.match(cookie, /; Max-Age=43200/);
  assert.match(cookie, /; Secure/);
  assert.match(cookie, /; HttpOnly/);
  assert.match(cookie, /; SameSite=Strict/);
  assert.equal(/; Domain=/i.test(cookie), false);
});

test("admin logout: session is revoked immediately", async () => {
  const cookie = await adminCookie();
  assert.equal((await call("/api/admin/dashboard", { headers: { Cookie: cookie } })).response.status, 200);
  const logout = await post("/api/auth/logout", {}, { headers: { Cookie: cookie } });
  assert.equal(logout.response.status, 204);
  assert.equal((await call("/api/admin/dashboard", { headers: { Cookie: cookie } })).response.status, 401);
});

test("CSRF: cross-origin writes and missing Origin are rejected", async () => {
  const crossOrigin = await post("/api/message", { name: "A", email: "a@b.co", notes: "Hi", turnstileToken: "valid-message" }, { origin: "https://evil.example" });
  const missingOrigin = await post("/api/message", { name: "A", email: "a@b.co", notes: "Hi", turnstileToken: "valid-message" }, { origin: null });
  assert.equal(crossOrigin.response.status, 403);
  assert.equal(missingOrigin.response.status, 403);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM messages").get().n, 0);
});

test("Turnstile: missing and invalid tokens fail closed", async () => {
  const missing = await post("/api/message", { name: "A", email: "a@b.co", notes: "Hi" });
  const invalid = await post("/api/message", { name: "A", email: "a@b.co", notes: "Hi", turnstileToken: "invalid" });
  assert.equal(missing.response.status, 400);
  assert.equal(invalid.response.status, 400);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM messages").get().n, 0);
});

test("Turnstile: production rejects known demo keys", async () => {
  env.PING_TURNSTILE_SITE_KEY = "1x00000000000000000000AA";
  env.PING_TURNSTILE_SECRET_KEY = "1x0000000000000000000000000000000AA";
  const result = await post("/api/message", { name: "A", email: "a@b.co", notes: "Hi", turnstileToken: "valid-message" });
  assert.equal(result.response.status, 503);
});

test("request limits: exhausted write limit returns 429 before mutation", async () => {
  env.WRITE_LIMITER = { limit: async () => ({ success: false }) };
  const result = await post("/api/message", { name: "A", email: "a@b.co", notes: "Hi", turnstileToken: "valid-message" });
  assert.equal(result.response.status, 429);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM messages").get().n, 0);
});

test("request limits: missing production binding fails closed", async () => {
  env.READ_LIMITER = undefined;
  const result = await call("/api/info");
  assert.equal(result.response.status, 503);
  assert.deepEqual(result.body, { error: "Request protection is not configured." });
});

test("bounded JSON: unsupported content type and oversized request are rejected", async () => {
  const wrongType = await worker.fetch(new Request("https://ping.test/api/message", {
    method: "POST", headers: { Origin: "https://ping.test", "Content-Type": "text/plain" }, body: "{}",
  }), env);
  const oversized = await worker.fetch(new Request("https://ping.test/api/message", {
    method: "POST", headers: { Origin: "https://ping.test", "Content-Type": "application/json", "Content-Length": "20000" }, body: "{}",
  }), env);
  assert.equal(wrongType.status, 415);
  assert.equal(oversized.status, 413);
});

test("public API: info and guest management responses omit private contact fields", async () => {
  const info = await call("/api/info");
  assert.deepEqual(Object.keys(info.body).sort(), ["horizon", "hostName", "pageIntro", "pageTitle", "paused", "siteKey", "types", "zone"]);
  const booking = await reserve((await availableSlots())[0]);
  const managed = await post("/api/manage", { id: booking.body.id, token: booking.body.token });
  assert.equal(managed.body.name, undefined);
  assert.equal(managed.body.email, undefined);
  assert.equal(managed.body.notes, undefined);
  assert.equal(managed.body.token, undefined);
});

test("public profile: owner can customize safe plain text without exposing booking data", async () => {
  const cookie = await adminCookie();
  const saved = await post("/api/admin/settings", {
    hostName: "A <script>alert(1)</script>",
    pageTitle: "A good conversation",
    pageIntro: "Let's find a time.",
  }, { headers: { Cookie: cookie } });
  assert.equal(saved.response.status, 200);
  const info = await call("/api/info");
  assert.equal(info.body.hostName, "A <script>alert(1)</script>");
  assert.equal(info.body.pageTitle, "A good conversation");
  assert.equal(info.body.settings, undefined);
  assert.equal(info.body.email, undefined);
  const invalid = await post("/api/admin/settings", { hostName: "bad\u0000name" }, { headers: { Cookie: cookie } });
  assert.equal(invalid.response.status, 400);
});

test("response headers: API responses are private, non-cacheable, and deny framing", async () => {
  const { response } = await call("/api/info");
  assert.match(response.headers.get("Cache-Control"), /no-store/);
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(response.headers.get("X-Frame-Options"), "DENY");
  assert.equal(response.headers.get("Referrer-Policy"), "no-referrer");
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), null);
  assert.match(response.headers.get("Content-Security-Policy"), /frame-ancestors 'none'/);
});

test("site discovery: sitemap and robots use the active hostname and hide private paths", async () => {
  const robotsResponse = await worker.fetch(request("/robots.txt"), env);
  const robots = await robotsResponse.text();
  assert.equal(robotsResponse.status, 200);
  assert.match(robotsResponse.headers.get("Content-Type"), /text\/plain/);
  assert.match(robots, /Disallow: \/admin/);
  assert.match(robots, /Sitemap: https:\/\/ping\.test\/sitemap\.xml/);
  const sitemapResponse = await worker.fetch(request("/sitemap.xml"), env);
  const sitemap = await sitemapResponse.text();
  assert.equal(sitemapResponse.status, 200);
  assert.match(sitemapResponse.headers.get("Content-Type"), /application\/xml/);
  assert.match(sitemap, /<loc>https:\/\/ping\.test\/<\/loc>/);
  assert.match(sitemapResponse.headers.get("Cache-Control"), /max-age=3600/);
});

test("health check confirms the Worker can reach D1 without exposing data", async () => {
  const response = await worker.fetch(request("/healthz"), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.match(response.headers.get("Cache-Control"), /no-store/);
});

test("admin and guest management paths serve the app shell without redirecting to public home", async () => {
  const requestedPaths = [];
  env.ASSETS = { fetch: async (request) => {
    requestedPaths.push(new URL(request.url).pathname);
    return new Response("PING app shell", { status: 200 });
  } };
  for (const path of ["/admin", "/admin/", "/manage", "/manage/"]) {
    const response = await worker.fetch(request(path), env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Location"), null);
    assert.equal(await response.text(), "PING app shell");
  }
  assert.deepEqual(requestedPaths, ["/", "/", "/", "/"]);
});

test("database: guest capabilities are stored only as SHA-256 hashes", async () => {
  const booking = await reserve((await availableSlots())[0]);
  const stored = db.sqlite.prepare("SELECT token_hash FROM bookings WHERE id = ?").get(booking.body.id).token_hash;
  assert.match(stored, /^[0-9a-f]{64}$/);
  assert.notEqual(stored, booking.body.token);
});
