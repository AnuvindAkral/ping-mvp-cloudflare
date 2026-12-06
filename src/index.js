import { GoogleError, accountRow, disconnectGoogle, finishGoogleOAuth, googleStatus, hashRecipient, seal, startGoogleOAuth, unseal } from "./google-crypto.js";
import { readJsonCapped } from "./http-json.js";
import { createGmailDraft, createGmailDraftBatch } from "./google-mail.js";
import { archiveContact, deleteContact, deleteDraft, exportWorkspace, listContacts, listDrafts, outreachSummary, saveContact, saveDraft } from "./outreach-workspace.js";
import { emailSummary, exportSentMailPage, handleUnsubscribe, listPendingSends, listSentMail, recordOpenPixel, sendTrackedEmail, sentMailDetail, suppressEmail, syncRecentSentMail, syncSentPage } from "./google-mail.js";
import { calendarBusyForDay, calendarBusyForRange, listCalendarEvents, syncBookingCalendarEvent, updateBookingCalendarEvent, deleteBookingCalendarEvent } from "./google-calendar.js";
import { completeExperiment, createExperiment, listExperiments } from "./experiments.js";
import { cancelBookingReminders, processMeetingDecisions, queueBookingReminders, retryMeetingRequestAlerts, sendDueBookingReminders, sendMeetingMail, sendMeetingRequestAlert } from "./meeting-mail.js";

const DEFAULT = Object.freeze({
  hostName: "PING host",
  pageTitle: "Choose a time that works for you.",
  pageIntro: "Pick a quick chat, a work conversation, an ideas session, or coffee. I’ll send the calendar invite to your email.",
  zone: "Asia/Kolkata",
  // JavaScript's Sunday-first weekday numbering: 0=Sun … 6=Sat.
  // The UI uses the same order so availability cannot silently shift by a day.
  days: [1, 2, 3, 4, 5],
  start: "09:00",
  end: "19:00",
  before: 0,
  after: 30,
  notice: 30,
  horizon: 14,
  limit: 4,
  paused: false,
});

const TYPES = Object.freeze({
  quick: ["Quick chat", 15],
  work: ["Work & opportunities", 30],
  ideas: ["Ideas & collaboration", 45],
  coffee: ["Coffee in person", 60],
});

const SESSION_COOKIE = "__Host-ping_admin";
const SESSION_SECONDS = 12 * 60 * 60;
const BODY_LIMIT = 16 * 1024;
const TURNSTILE_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TEST_TURNSTILE_KEYS = new Set([
  "1x00000000000000000000AA",
  "2x00000000000000000000AB",
  "3x00000000000000000000FF",
]);
const TEST_TURNSTILE_SECRETS = new Set([
  "1x0000000000000000000000000000000AA",
  "2x0000000000000000000000000000000AA",
  "3x0000000000000000000000000000000AA",
]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(data, status = 200, extraHeaders = {}) {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store, max-age=0",
    "Pragma": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Content-Security-Policy": "default-src 'self'; script-src 'self' https://challenges.cloudflare.com https://static.cloudflareinsights.com; style-src 'self'; img-src 'self' data:; connect-src 'self' https://challenges.cloudflare.com https://cloudflareinsights.com; frame-src https://challenges.cloudflare.com; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
    ...extraHeaders,
  });
  return new Response(JSON.stringify(data), { status, headers });
}

function empty(status, extraHeaders = {}) {
  return new Response(null, {
    status,
    headers: {
      "Cache-Control": "no-store, max-age=0",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
      ...extraHeaders,
    },
  });
}

function fail(status, message) {
  throw new HttpError(status, message);
}

async function syncMailAfterTrackedOpen(env) {
  const now = Math.floor(Date.now() / 1000);
  const lockUntil = now + 60;
  const claimed = await env.DB.prepare(
    "UPDATE google_accounts SET sync_lock_until = ? WHERE id = 1 AND (sync_lock_until IS NULL OR sync_lock_until <= ?) RETURNING id",
  ).bind(lockUntil, now).first();
  if (!claimed) return;
  try { await syncRecentSentMail(env); }
  catch { /* the next open or scheduled sync can retry */ }
  finally {
    await env.DB.prepare("UPDATE google_accounts SET sync_lock_until = NULL WHERE id = 1 AND sync_lock_until = ?")
      .bind(lockUntil).run().catch(() => undefined);
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function readJson(request) {
  const contentType = request.headers.get("Content-Type") || "";
  if (!/^application\/json(?:\s*;|\s*$)/i.test(contentType)) fail(415, "JSON is required.");
  const length = Number(request.headers.get("Content-Length") || 0);
  if (Number.isFinite(length) && length > BODY_LIMIT) fail(413, "Request is too large.");
  if (!request.body) fail(400, "A JSON object is required.");

  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > BODY_LIMIT) {
        await reader.cancel();
        fail(413, "Request is too large.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  let parsed;
  try {
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    fail(400, "Invalid JSON.");
  }
  if (!isRecord(parsed)) fail(400, "A JSON object is required.");
  return parsed;
}

function requireSameOrigin(request) {
  const origin = request.headers.get("Origin");
  if (!origin || origin !== new URL(request.url).origin) fail(403, "Request origin is not allowed.");
}

function clientKey(request) {
  const ip = request.headers.get("CF-Connecting-IP");
  return ip && ip.length <= 64 ? ip : "local-client";
}

async function limit(binding, request) {
  if (!binding || typeof binding.limit !== "function") fail(503, "Request protection is not configured.");
  const result = await binding.limit({ key: clientKey(request) });
  if (!result?.success) fail(429, "Too many requests. Please try again shortly.");
}

function cookieValue(request) {
  const raw = request.headers.get("Cookie") || "";
  for (const item of raw.split(";")) {
    const [name, ...rest] = item.trim().split("=");
    if (name === SESSION_COOKIE) return rest.join("=");
  }
  return "";
}

function base64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function fromBase64url(value) {
  if (!/^[A-Za-z0-9_-]{40,100}$/.test(value)) return null;
  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(normalized + "=".repeat((4 - (normalized.length % 4)) % 4));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

function hex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function digest(value) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

function constantTimeEqual(a, b) {
  if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.length !== b.length) return false;
  let different = 0;
  for (let i = 0; i < a.length; i += 1) different |= a[i] ^ b[i];
  return different === 0;
}

async function signSession(id, password) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return base64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(id))));
}

async function checkSessionSignature(id, signature, password) {
  const supplied = fromBase64url(signature);
  if (!supplied) return false;
  const expected = fromBase64url(await signSession(id, password));
  return constantTimeEqual(supplied, expected);
}

async function requireAdmin(request, env) {
  const secret = env.PING_ADMIN_PASSWORD;
  if (typeof secret !== "string" || secret.length < 32) fail(503, "Admin sign-in is not configured.");
  const value = cookieValue(request);
  const parts = value.split(".");
  if (parts.length !== 2 || !fromBase64url(parts[0])) fail(401, "Admin sign-in required.");
  const [id, signature] = parts;
  if (!(await checkSessionSignature(id, signature, secret))) fail(401, "Admin sign-in required.");
  const idHash = hex(await digest(id));
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare("SELECT expires FROM admin_sessions WHERE id_hash = ? AND expires > ?")
    .bind(idHash, now)
    .first();
  if (!row) fail(401, "Admin sign-in required.");
  return idHash;
}

async function login(request, env, body) {
  const actual = env.PING_ADMIN_PASSWORD;
  const supplied = typeof body.password === "string" ? body.password.slice(0, 512) : "";
  if (typeof actual !== "string" || actual.length < 32) fail(503, "Admin sign-in is not configured.");
  const matches = constantTimeEqual(await digest(supplied), await digest(actual));
  if (!matches) fail(401, "Incorrect password.");

  const random = crypto.getRandomValues(new Uint8Array(32));
  const id = base64url(random);
  const signature = await signSession(id, actual);
  const idHash = hex(await digest(id));
  const now = Math.floor(Date.now() / 1000);
  const expires = now + SESSION_SECONDS;
  await env.DB.prepare("DELETE FROM admin_sessions WHERE expires <= ?").bind(now).run();
  await env.DB.prepare("INSERT INTO admin_sessions (id_hash, expires, created) VALUES (?, ?, ?)")
    .bind(idHash, expires, now)
    .run();
  const cookie = `${SESSION_COOKIE}=${id}.${signature}; Path=/; Max-Age=${SESSION_SECONDS}; Secure; HttpOnly; SameSite=Strict`;
  return json({ ok: true }, 200, { "Set-Cookie": cookie });
}

async function logout(request, env) {
  const value = cookieValue(request);
  const [id, signature, extra] = value.split(".");
  if (!extra && id && signature && fromBase64url(id)) {
    const secret = env.PING_ADMIN_PASSWORD;
    if (typeof secret === "string" && (await checkSessionSignature(id, signature, secret))) {
      const idHash = hex(await digest(id));
      await env.DB.prepare("DELETE FROM admin_sessions WHERE id_hash = ?").bind(idHash).run();
    }
  }
  return empty(204, { "Set-Cookie": `${SESSION_COOKIE}=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Strict` });
}

function zonedParts(timestampSeconds, zone) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(timestampSeconds * 1000));
  const out = {};
  for (const part of parts) if (part.type !== "literal") out[part.type] = Number(part.value);
  return out;
}

function isoDateFromParts(parts) {
  return `${String(parts.year).padStart(4, "0")}-${String(parts.month).padStart(2, "0")}-${String(parts.day).padStart(2, "0")}`;
}

function dateInZone(timestampSeconds, zone) {
  return isoDateFromParts(zonedParts(timestampSeconds, zone));
}

function parseDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail(400, "Invalid date.");
  const [year, month, day] = value.split("-").map(Number);
  const timestamp = Date.UTC(year, month - 1, day);
  const date = new Date(timestamp);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    fail(400, "Invalid date.");
  }
  return value;
}

function addDays(date, amount) {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + amount)).toISOString().slice(0, 10);
}

function weekday(date) {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

function wallTimeToSeconds(date, hour, minute, zone) {
  const [year, month, day] = date.split("-").map(Number);
  const naive = Date.UTC(year, month - 1, day, hour, minute, 0);
  const offsets = new Set();
  for (const delta of [-36, 0, 36]) {
    const sample = naive + delta * 60 * 60 * 1000;
    const p = zonedParts(sample / 1000, zone);
    const represented = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    offsets.add(represented - Math.floor(sample / 1000) * 1000);
  }
  const desired = [year, month, day, hour, minute];
  const candidates = [];
  for (const offset of offsets) {
    const ms = naive - offset;
    const p = zonedParts(ms / 1000, zone);
    const tuple = [p.year, p.month, p.day, p.hour, p.minute];
    const localDelta = Date.UTC(...tuple.slice(0, 3), tuple[3], tuple[4]) - naive;
    candidates.push({ seconds: Math.floor(ms / 1000), tuple, localDelta });
  }
  const exact = candidates.filter((candidate) => candidate.tuple.every((part, i) => part === desired[i]));
  if (exact.length) return Math.min(...exact.map((candidate) => candidate.seconds));
  // Match Python ZoneInfo's compatible resolution for a wall time in a DST gap.
  const after = candidates.filter((candidate) => candidate.localDelta > 0).sort((a, b) => a.localDelta - b.localDelta);
  if (after.length) return after[0].seconds;
  candidates.sort((a, b) => Math.abs(a.localDelta) - Math.abs(b.localDelta));
  return candidates[0].seconds;
}

function parseClock(value) {
  const match = typeof value === "string" && /^(\d{2}):(\d{2})$/.exec(value);
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) fail(400, "Invalid working hours.");
  return [Number(match[1]), Number(match[2])];
}

async function settingsSnapshot(db) {
  const row = await db.prepare("SELECT value FROM settings WHERE id = 1").first();
  if (!row || typeof row.value !== "string") fail(503, "Scheduling is not configured.");
  let settings;
  try {
    settings = { ...DEFAULT, ...JSON.parse(row.value) };
  } catch {
    fail(503, "Scheduling is not configured.");
  }
  return { settings, raw: row.value };
}

async function busySnapshot(db, start, end) {
  const padding = 120 * 60;
  const [bookings, blocks] = await Promise.all([
    db.prepare("SELECT id, start, end FROM bookings WHERE status = 'booked' AND start < ? AND end > ?")
      .bind(end + padding, start - padding)
      .all(),
    db.prepare("SELECT start, end FROM blocks WHERE start < ? AND end > ?")
      .bind(end + padding, start - padding)
      .all(),
  ]);
  return { bookings: bookings.results || [], blocks: blocks.results || [] };
}

function validateKind(kind) {
  if (typeof kind !== "string" || !Object.hasOwn(TYPES, kind)) fail(400, "Unknown meeting type.");
}

async function slotsForDay(db, dateInput, kind, nowSeconds, exclude = "", snapshot = null, preloadedBusy = null) {
  const date = parseDate(dateInput);
  validateKind(kind);
  const { settings } = snapshot || await settingsSnapshot(db);
  let startHour, startMinute, endHour, endMinute;
  try {
    [startHour, startMinute] = parseClock(settings.start);
    [endHour, endMinute] = parseClock(settings.end);
    new Intl.DateTimeFormat("en-US", { timeZone: settings.zone });
  } catch {
    fail(503, "Scheduling is not configured.");
  }
  const today = dateInZone(nowSeconds, settings.zone);
  if (settings.paused || date < today || date >= addDays(today, settings.horizon) || !settings.days.includes(weekday(date))) return [];

  const begin = wallTimeToSeconds(date, startHour, startMinute, settings.zone);
  const end = wallTimeToSeconds(date, endHour, endMinute, settings.zone);
  const midnight = wallTimeToSeconds(date, 0, 0, settings.zone);
  const nextMidnight = wallTimeToSeconds(addDays(date, 1), 0, 0, settings.zone);
  let bookings;
  let blocks;
  if (preloadedBusy) {
    bookings = preloadedBusy.bookings.filter((item) => item.id !== exclude);
    blocks = [...preloadedBusy.blocks, ...(preloadedBusy.calendar || [])];
    const count = bookings.filter((item) => item.start >= midnight && item.start < nextMidnight).length;
    if (count >= settings.limit) return [];
  } else {
    const countRow = await db.prepare(
      "SELECT COUNT(*) AS total FROM bookings WHERE status = 'booked' AND start >= ? AND start < ? AND id != ?",
    ).bind(midnight, nextMidnight, exclude).first();
    if (Number(countRow?.total || 0) >= settings.limit) return [];
    const busy = await db.prepare(
      "SELECT start, end FROM bookings WHERE status = 'booked' AND id != ? UNION ALL SELECT start, end FROM blocks",
    ).bind(exclude).all();
    bookings = [];
    // This query returns bookings and blocks as one overlap-only list.
    blocks = busy.results || [];
  }
  const before = settings.before * 60;
  const after = settings.after * 60;
  const duration = TYPES[kind][1] * 60;
  const earliest = nowSeconds + settings.notice * 60;
  const gap = Math.max(before, after);
  const available = [];
  for (let time = begin; time <= end - duration; time += 900) {
    if (time < earliest || time - before < begin || time + duration + after > end) continue;
    if ([...bookings, ...blocks].some((item) => time < item.end + gap && time + duration > item.start - gap)) continue;
    available.push(time);
  }
  return available;
}

function validContact(body) {
  if (typeof body.name !== "string" || typeof body.email !== "string" || typeof body.notes !== "string") {
    fail(400, "Enter a valid name, email, and message.");
  }
  const name = body.name.trim();
  const email = body.email.trim().toLowerCase();
  const notes = body.notes.trim();
  if (
    name.length < 1 || name.length > 100 || email.length < 3 || email.length > 254 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || notes.length > 2000 || /[\r\n]/.test(name + email)
  ) fail(400, "Enter a valid name, email, and message (max 2,000 characters).");
  return { name, email, notes };
}

function validEmailDomain(value) {
  if (typeof value !== "string" || value.length > 253) return false;
  const labels = value.toLowerCase().replace(/\.$/, "").split(".");
  return labels.length >= 2 && labels.every((label) =>
    label.length >= 1 && label.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label));
}

async function queryPublicDns(domain, type) {
  const query = new URL("https://cloudflare-dns.com/dns-query");
  query.searchParams.set("name", domain);
  query.searchParams.set("type", type);
  let response;
  try {
    response = await fetch(query, {
      headers: { Accept: "application/dns-json" },
      signal: AbortSignal.timeout(2500),
    });
  } catch {
    fail(503, "Couldn’t check this email domain. Try again shortly.");
  }
  if (!response.ok) fail(503, "Couldn’t check this email domain. Try again shortly.");
  const result = await readJsonCapped(response, 8 * 1024);
  if (!isRecord(result) || ![0, 3].includes(result.Status) || !Array.isArray(result.Answer || [])) {
    fail(503, "Couldn’t check this email domain. Try again shortly.");
  }
  return { exists: result.Status === 0, answers: result.Answer || [] };
}

async function emailDomainStatus(domain) {
  if (!validEmailDomain(domain)) fail(400, "Enter a valid email address.");
  const normalized = domain.toLowerCase().replace(/\.$/, "");
  const mx = await queryPublicDns(normalized, "MX");
  const mxRecords = mx.answers.filter((record) => record.type === 15);
  if (mxRecords.some((record) => !/^\s*0\s+\.\s*$/.test(String(record.data || "")))) return { routable: true };
  if (mxRecords.length) return { routable: false };
  if (!mx.exists) return { routable: false };
  const [ipv4, ipv6] = await Promise.all([
    queryPublicDns(normalized, "A"),
    queryPublicDns(normalized, "AAAA"),
  ]);
  return { routable: ipv4.answers.some((record) => record.type === 1) || ipv6.answers.some((record) => record.type === 28) };
}

async function requireRoutableEmail(email) {
  const domain = email.slice(email.lastIndexOf("@") + 1);
  const status = await emailDomainStatus(domain);
  if (!status.routable) fail(400, "Enter a valid email address. Check for a typo.");
}

function validMeetingDetails(body, kind) {
  const text = (value, max, label) => {
    if (value === undefined || value === null) return "";
    if (typeof value !== "string" || value.trim().length > max) fail(400, `Keep ${label} under ${max} characters.`);
    if (label !== "the agenda" && /[\r\n\0]/.test(value)) fail(400, `Remove line breaks from ${label}.`);
    return value.trim();
  };
  const url = (value, label) => {
    const input = text(value, 500, label);
    if (!input) return "";
    try {
      const parsed = new URL(input);
      if (parsed.protocol !== "https:" || parsed.username || parsed.password) throw new Error();
      return parsed.href;
    } catch {
      fail(400, `${label} must be a valid https:// link.`);
    }
  };
  const title = text(body.meetingTitle, 120, "the meeting title");
  const agenda = text(body.agenda, 1500, "the agenda");
  const resourceUrl = url(body.resourceUrl, "the shared link");
  const locationLabel = text(body.locationLabel, 160, "the meeting location");
  const locationUrl = url(body.locationUrl, "the Google Maps link");
  if (kind === "coffee" && !locationLabel && !locationUrl) {
    fail(400, "Add a coffee meeting place or a Google Maps link.");
  }
  if (kind !== "coffee" && (locationLabel || locationUrl)) fail(400, "A meeting place is only used for coffee bookings.");
  return { meetingTitle: title, agenda, resourceUrl, locationLabel, locationUrl };
}

function safeId() {
  return hex(crypto.getRandomValues(new Uint8Array(12)));
}

function randomToken() {
  return base64url(crypto.getRandomValues(new Uint8Array(32)));
}

async function authorizeBooking(db, id, token) {
  const row = typeof id === "string" && id.length <= 64
    ? await db.prepare("SELECT * FROM bookings WHERE id = ?").bind(id).first()
    : null;
  const tokenText = typeof token === "string" && token.length <= 128 ? token : "";
  const supplied = await digest(tokenText);
  const saved = row && /^[0-9a-f]{64}$/.test(row.token_hash)
    ? Uint8Array.from(row.token_hash.match(/../g), (byte) => Number.parseInt(byte, 16))
    : new Uint8Array(32);
  const tokenMatches = constantTimeEqual(supplied, saved);
  if (!row || !tokenMatches) fail(400, "Invalid management link.");
  return row;
}

async function verifyTurnstile(request, env, token, expectedAction) {
  const siteKey = env.PING_TURNSTILE_SITE_KEY;
  const secret = env.PING_TURNSTILE_SECRET_KEY;
  if (typeof siteKey !== "string" || !siteKey || typeof secret !== "string" || !secret) {
    fail(503, "Spam protection is not configured.");
  }
  if (env.APP_ENV !== "development" && (TEST_TURNSTILE_KEYS.has(siteKey) || TEST_TURNSTILE_SECRETS.has(secret))) {
    fail(503, "Spam protection is not configured for production.");
  }
  if (typeof token !== "string" || token.length < 1 || token.length > 2048) fail(400, "Complete the spam check and try again.");

  const form = new URLSearchParams({
    secret,
    response: token,
    idempotency_key: crypto.randomUUID(),
  });
  const ip = request.headers.get("CF-Connecting-IP");
  if (ip && ip.length <= 64) form.set("remoteip", ip);
  let validation;
  try {
    const response = await fetch(TURNSTILE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form,
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) fail(503, "Spam protection is temporarily unavailable.");
    validation = await readJsonCapped(response, 16 * 1024);
    if (!isRecord(validation)) fail(503, "Spam protection is temporarily unavailable.");
  } catch (error) {
    if (error instanceof HttpError) throw error;
    fail(503, "Spam protection is temporarily unavailable.");
  }
  if (!validation?.success) fail(400, "Complete the spam check and try again.");
  if (env.APP_ENV !== "development") {
    const hostname = new URL(request.url).hostname;
    if (validation.hostname !== hostname || validation.action !== expectedAction) {
      fail(400, "Complete the spam check and try again.");
    }
  }
}

async function book(request, env, body) {
  await verifyTurnstile(request, env, body.turnstileToken, "booking");
  const { name, email, notes } = validContact(body);
  await requireRoutableEmail(email);
  const kind = body.kind;
  validateKind(kind);
  const details = validMeetingDetails(body, kind);
  const guestDetailsCiphertext = await seal(env, details);
  const start = body.start;
  const channel = body.channel;
  if (!Number.isSafeInteger(start) || !["video", "phone", "in-person"].includes(channel)) fail(400, "Invalid booking.");
  if ((kind === "coffee") !== (channel === "in-person")) fail(400, "In-person meetings use the coffee type.");

  const now = Math.floor(Date.now() / 1000);
  const { settings, raw } = await settingsSnapshot(env.DB);
  const date = dateInZone(start, settings.zone);
  const midnight = wallTimeToSeconds(date, 0, 0, settings.zone);
  const nextMidnight = wallTimeToSeconds(addDays(date, 1), 0, 0, settings.zone);
  const busy = await busySnapshot(env.DB, midnight, nextMidnight);
  let possible = await slotsForDay(env.DB, date, kind, now, "", { settings, raw }, busy);
  if (!possible.includes(start)) fail(409, "That slot is no longer available. Choose another.");
  busy.calendar = await calendarBusyForDay(env, date, midnight, nextMidnight, true);
  possible = await slotsForDay(env.DB, date, kind, now, "", { settings, raw }, busy);
  if (!possible.includes(start)) fail(409, "That slot is no longer available. Choose another.");

  const id = safeId();
  const token = randomToken();
  const tokenHash = hex(await digest(token));
  const end = start + TYPES[kind][1] * 60;
  const gap = Math.max(settings.before, settings.after) * 60;
  const result = await env.DB.prepare(`
    INSERT INTO bookings (id, token_hash, start, end, kind, channel, name, email, notes, status,
      host_name, guest_details_ciphertext)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'booked', ?, ?
    WHERE EXISTS (SELECT 1 FROM settings WHERE id = 1 AND value = ?)
      AND NOT EXISTS (SELECT 1 FROM bookings WHERE status = 'booked' AND ? < end + ? AND ? > start - ?)
      AND NOT EXISTS (SELECT 1 FROM blocks WHERE ? < end + ? AND ? > start - ?)
      AND (SELECT COUNT(*) FROM bookings WHERE status = 'booked' AND start >= ? AND start < ?) < ?
      AND (SELECT COUNT(*) FROM bookings WHERE status = 'booked' AND lower(email) = ? AND start > ?) < 2
  `).bind(
    id, tokenHash, start, end, kind, channel, name, email, notes,
    settings.hostName, guestDetailsCiphertext, raw,
    start, gap, end, gap,
    start, gap, end, gap,
    midnight, nextMidnight, settings.limit,
    email.toLowerCase(), now,
  ).run();
  if (Number(result.meta?.changes || 0) !== 1) {
    const count = await env.DB.prepare("SELECT COUNT(*) AS total FROM bookings WHERE status = 'booked' AND lower(email) = ? AND start > ?")
      .bind(email.toLowerCase(), now).first();
    if (Number(count?.total || 0) >= 2) fail(409, "You already have two upcoming PING meetings. Reschedule or cancel one before booking another.");
    fail(409, "That time is no longer available. Choose another time.");
  }
  const manageUrl = new URL("/manage", request.url);
  manageUrl.hash = encodeURIComponent(id) + ":" + encodeURIComponent(token);
  const calendar = await syncBookingCalendarEvent(env, {
    id, start, end, kind, channel, name, email, hostName: settings.hostName, manageUrl: manageUrl.toString(), ...details,
  }, settings.zone);
  await queueBookingReminders(env, id, start);
  const activeForGuest = await env.DB.prepare("SELECT COUNT(*) AS total FROM bookings WHERE status = 'booked' AND lower(email) = ? AND start > ?")
    .bind(email, now).first();
  return json({ id, token, start, end, kind, channel, status: "booked", calendarSync: calendar.status,
    meetLink: calendar.meetLink || "", additionalBookingAvailable: Number(activeForGuest?.total || 0) < 2 });
}

async function requestMeeting(request, env, body) {
  await verifyTurnstile(request, env, body.turnstileToken, "booking");
  const { name, email, notes } = validContact(body);
  await requireRoutableEmail(email);
  validateKind(body.kind);
  const details = validMeetingDetails(body, body.kind);
  const start = body.start;
  const channel = body.channel;
  const now = Math.floor(Date.now() / 1000);
  const duration = TYPES[body.kind][1] * 60;
  if (!Number.isSafeInteger(start) || start < now + 3600 || start > now + 60 * 86400 || start % 60 !== 0) {
    fail(400, "Choose a future time within the next 60 days.");
  }
  if (!["video", "phone", "in-person"].includes(channel) || (body.kind === "coffee") !== (channel === "in-person")) {
    fail(400, "Choose a meeting format.");
  }
  await env.DB.prepare("DELETE FROM meeting_requests WHERE status = 'pending' AND start < ?")
    .bind(now - 30 * 86400).run();
  const existing = await env.DB.prepare(
    "SELECT COUNT(*) AS total FROM meeting_requests WHERE lower(email) = ? AND status = 'pending' AND start > ?",
  ).bind(email, now).first();
  if (Number(existing?.total || 0) >= 2) fail(409, "You already have two pending time requests.");
  const queue = await env.DB.prepare("SELECT COUNT(*) AS total FROM meeting_requests WHERE status = 'pending' AND start > ?")
    .bind(now).first();
  if (Number(queue?.total || 0) >= 200) fail(429, "Too many time requests are waiting. Please try again later.");
  const id = safeId();
  await env.DB.prepare(
    "INSERT INTO meeting_requests (id, start, end, kind, channel, name, email, notes, details_ciphertext, status, created) "
    + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)",
  ).bind(id, start, start + duration, body.kind, channel, name, email, notes, await seal(env, details), now).run();
  const { settings } = await settingsSnapshot(env.DB);
  try { await sendMeetingRequestAlert(env, { id, start, kind: body.kind, channel, name, email, notes, details }, settings.zone); }
  catch { /* scheduled delivery retries while the request remains pending */ }
  return { status: "requested", start, kind: body.kind };
}

async function approveMeetingRequest(request, env, id, decisionMessageId = null) {
  const row = await env.DB.prepare("SELECT * FROM meeting_requests WHERE id = ? AND status = 'pending'").bind(id).first();
  if (!row) fail(404, "Pending request not found.");
  const now = Math.floor(Date.now() / 1000);
  if (row.start < now + 60) fail(409, "This proposed time is too close or has passed.");
  if (!(await accountRow(env.DB))) fail(409, "Connect Google Calendar before approving a request.");
  const { settings } = await settingsSnapshot(env.DB);
  const gap = Math.max(settings.before, settings.after) * 60;
  const rangeStart = row.start - gap;
  const rangeEnd = row.end + gap;
  const calendarBusy = await calendarBusyForRange(env, rangeStart, rangeEnd);
  if (calendarBusy.some((busy) => rangeStart < busy.end && rangeEnd > busy.start)) fail(409, "Google Calendar is busy at that time.");
  const token = randomToken();
  const day = dateInZone(row.start, settings.zone);
  const midnight = wallTimeToSeconds(day, 0, 0, settings.zone);
  const nextMidnight = wallTimeToSeconds(addDays(day, 1), 0, 0, settings.zone);
  const inserted = await env.DB.prepare(
    "INSERT OR IGNORE INTO bookings (id, token_hash, start, end, kind, channel, name, email, notes, status, host_name, guest_details_ciphertext) "
    + "SELECT id, ?, start, end, kind, channel, name, email, notes, 'booked', ?, details_ciphertext FROM meeting_requests "
    + "WHERE id = ? AND status = 'pending' "
    + "AND NOT EXISTS (SELECT 1 FROM bookings WHERE status = 'booked' AND ? < end + ? AND ? > start - ?) "
    + "AND NOT EXISTS (SELECT 1 FROM blocks WHERE ? < end + ? AND ? > start - ?) "
    + "AND (SELECT COUNT(*) FROM bookings WHERE status = 'booked' AND start >= ? AND start < ?) < ? "
    + "AND (SELECT COUNT(*) FROM bookings WHERE status = 'booked' AND lower(email) = ? AND start > ?) < 2",
  ).bind(hex(await digest(token)), settings.hostName, id,
    row.start, gap, row.end, gap, row.start, gap, row.end, gap,
    midnight, nextMidnight, settings.limit, row.email.toLowerCase(), now).run();
  if (Number(inserted.meta?.changes || 0) !== 1) fail(409, "That time conflicts with another meeting or the guest's booking limit.");
  await env.DB.prepare("UPDATE meeting_requests SET status = 'approved', decision_message_id = ?, decided_at = ? WHERE id = ?")
    .bind(decisionMessageId, now, id).run();
  const details = await unseal(env, row.details_ciphertext);
  const manageUrl = new URL("/manage", request.url);
  manageUrl.hash = encodeURIComponent(id) + ":" + encodeURIComponent(token);
  const calendar = await syncBookingCalendarEvent(env, {
    id, start: row.start, end: row.end, kind: row.kind, channel: row.channel, name: row.name,
    email: row.email, hostName: settings.hostName, manageUrl: manageUrl.toString(), ...details,
  }, settings.zone);
  await queueBookingReminders(env, id, row.start);
  return { status: "approved", calendarSync: calendar.status };
}

async function declineMeetingRequest(env, id, decisionMessageId = null) {
  const row = await env.DB.prepare("UPDATE meeting_requests SET status = 'declined', decision_message_id = ?, decided_at = ? WHERE id = ? AND status = 'pending' RETURNING name, email")
    .bind(decisionMessageId, Math.floor(Date.now() / 1000), id).first();
  if (!row) fail(404, "Pending request not found.");
  try {
    await sendMeetingMail(env, row.email, "About your meeting request", `Hi ${row.name},\n\nI can't make the time you suggested. You can choose another time here: ${env.PING_PUBLIC_ORIGIN || "https://ping-mvp.anuvindakral.workers.dev"}\n\nThanks,\nPING`);
  } catch { /* the decision stays declined; a mail delivery failure must not book it */ }
  return { status: "declined" };
}

async function reschedule(request, env, body) {
  const start = body.start;
  if (!Number.isSafeInteger(start)) fail(400, "Invalid time.");
  const row = await authorizeBooking(env.DB, body.id, body.token);
  const now = Math.floor(Date.now() / 1000);
  if (row.status !== "booked" || row.start <= now) fail(409, "Reservation is not active or has started.");
  const { settings, raw } = await settingsSnapshot(env.DB);
  const date = dateInZone(start, settings.zone);
  const midnight = wallTimeToSeconds(date, 0, 0, settings.zone);
  const nextMidnight = wallTimeToSeconds(addDays(date, 1), 0, 0, settings.zone);
  const busy = await busySnapshot(env.DB, midnight, nextMidnight);
  let possible = await slotsForDay(env.DB, date, row.kind, now, row.id, { settings, raw }, busy);
  if (!possible.includes(start)) fail(409, "That slot is no longer available.");
  busy.calendar = await calendarBusyForDay(env, date, midnight, nextMidnight, true);
  possible = await slotsForDay(env.DB, date, row.kind, now, row.id, { settings, raw }, busy);
  if (!possible.includes(start)) fail(409, "That slot is no longer available.");
  const end = start + TYPES[row.kind][1] * 60;
  const gap = Math.max(settings.before, settings.after) * 60;
  const result = await env.DB.prepare(`
    UPDATE bookings SET start = ?, end = ?
    WHERE id = ? AND token_hash = ? AND status = 'booked' AND start > ? AND start = ?
      AND EXISTS (SELECT 1 FROM settings WHERE id = 1 AND value = ?)
      AND NOT EXISTS (SELECT 1 FROM bookings WHERE status = 'booked' AND id != ? AND ? < end + ? AND ? > start - ?)
      AND NOT EXISTS (SELECT 1 FROM blocks WHERE ? < end + ? AND ? > start - ?)
      AND (SELECT COUNT(*) FROM bookings WHERE status = 'booked' AND id != ? AND start >= ? AND start < ?) < ?
  `).bind(
    start, end, row.id, row.token_hash, now, row.start, raw,
    row.id, start, gap, end, gap,
    start, gap, end, gap,
    row.id, midnight, nextMidnight, settings.limit,
  ).run();
  if (Number(result.meta?.changes || 0) !== 1) fail(409, "That slot is no longer available.");
  const manageUrl = new URL("/manage", request.url);
  manageUrl.hash = encodeURIComponent(row.id) + ":" + encodeURIComponent(body.token);
  const guestDetails = row.guest_details_ciphertext ? await unseal(env, row.guest_details_ciphertext) : {};
  const calendar = await updateBookingCalendarEvent(env, { ...row, ...guestDetails, start, end, manageUrl: manageUrl.toString() }, settings.zone);
  await cancelBookingReminders(env, row.id);
  await queueBookingReminders(env, row.id, start);
  return { id: row.id, start, end, kind: row.kind, channel: row.channel, status: "booked", calendarSync: calendar.status, meetLink: calendar.meetLink || "" };
}

async function addBlock(env, body) {
  const start = body.start;
  const end = body.end;
  const label = typeof body.label === "string" ? body.label.trim() : "Busy";
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= end || end - start > 90 * 86400 || label.length > 100) {
    fail(400, "Invalid block.");
  }
  const result = await env.DB.prepare(`
    INSERT INTO blocks (id, start, end, label)
    SELECT ?, ?, ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM bookings WHERE status = 'booked' AND start < ? AND end > ?)
  `).bind(safeId(), start, end, label || "Busy", end, start).run();
  if (Number(result.meta?.changes || 0) !== 1) fail(409, "Block conflicts with an existing booking.");
  return { ok: true };
}

async function adminDashboard(env) {
  const [snapshot, bookings, meetingRequests, blocks, messages, outcomes, google, emails, emailStats, pendingSends, contacts, drafts, experiments] = await Promise.all([
    settingsSnapshot(env.DB),
    env.DB.prepare("SELECT id, start, end, kind, channel, name, email, notes, status, host_name, guest_details_ciphertext, calendar_event_id, calendar_sync_status FROM bookings ORDER BY start").all(),
    env.DB.prepare("SELECT id, start, end, kind, channel, name, email, notes, details_ciphertext, created FROM meeting_requests WHERE status = 'pending' AND start > ? ORDER BY created DESC LIMIT 40").bind(Math.floor(Date.now() / 1000)).all(),
    env.DB.prepare("SELECT id, start, end, label FROM blocks ORDER BY start").all(),
    env.DB.prepare("SELECT id, name, email, notes, created FROM messages ORDER BY created DESC").all(),
    env.DB.prepare("SELECT booking_id, outcome, next_action FROM outcomes").all(),
    googleStatus(env.DB, env),
    listSentMail(env.DB, env, 100),
    emailSummary(env.DB),
    listPendingSends(env.DB, env),
    listContacts(env),
    listDrafts(env),
    listExperiments(env),
  ]);
  let calendarEvents = [];
  let calendarError = false;
  if (google.connected) {
    try {
      calendarEvents = await listCalendarEvents(env, 14);
    } catch {
      calendarError = true;
    }
  }
  const bookingRows = [];
  for (const row of bookings.results || []) {
    let details = {};
    if (row.guest_details_ciphertext) {
      try { details = await unseal(env, row.guest_details_ciphertext); }
      catch { details = { guest_details_unavailable: true }; }
    }
    bookingRows.push({
      ...row,
      meeting_title: details.meetingTitle || "",
      agenda: details.agenda || "",
      location_label: details.locationLabel || "",
      location_url: details.locationUrl || "",
      resource_url: details.resourceUrl || "",
      guest_details_ciphertext: undefined,
    });
  }
  const outcomeMap = Object.fromEntries((outcomes.results || []).map((row) => [row.booking_id, row]));
  return {
    settings: snapshot.settings,
    bookings: bookingRows,
    meetingRequests: await Promise.all((meetingRequests.results || []).map(async (row) => {
      const details = await unseal(env, row.details_ciphertext);
      return { id: row.id, start: row.start, end: row.end, kind: row.kind, channel: row.channel,
        name: row.name, email: row.email, notes: row.notes, created: row.created,
        meetingTitle: details.meetingTitle || "", agenda: details.agenda || "",
        locationLabel: details.locationLabel || "", locationUrl: details.locationUrl || "",
        resourceUrl: details.resourceUrl || "" };
    })),
    blocks: blocks.results || [],
    messages: messages.results || [],
    outcomes: outcomeMap,
    google,
    emails,
    emailStats,
    pendingSends,
    calendarEvents,
    calendarError,
    contacts,
    drafts,
    experiments,
    outreachSummary: outreachSummary(contacts, drafts),
  };
}

async function adminPost(env, path, body, request, context, sessionHash) {
  const approveRequest = /^\/api\/admin\/meeting-requests\/([a-f0-9]{24})\/approve$/.exec(path);
  if (approveRequest) return approveMeetingRequest(request, env, approveRequest[1]);
  const declineRequest = /^\/api\/admin\/meeting-requests\/([a-f0-9]{24})\/decline$/.exec(path);
  if (declineRequest) return declineMeetingRequest(env, declineRequest[1]);
  if (path === "/api/admin/contacts") return saveContact(env, body);
  if (path === "/api/admin/contacts/archive") return archiveContact(env, body);
  if (path === "/api/admin/contacts/delete") return deleteContact(env, body);
  if (path === "/api/admin/drafts") return saveDraft(env, body);
  if (path === "/api/admin/experiments") return createExperiment(env, body);
  if (path === "/api/admin/experiments/complete") return completeExperiment(env, body);
  if (path === "/api/admin/google/drafts") return createGmailDraft(env, body, request);
  if (path === "/api/admin/google/draft-batch") return createGmailDraftBatch(env, body, request);
  if (path === "/api/admin/drafts/delete") return deleteDraft(env, body);
  if (path === "/api/admin/google/connect") return startGoogleOAuth(request, env, sessionHash);
  if (path === "/api/admin/google/disconnect") return disconnectGoogle(env, context);
  if (path === "/api/admin/google/sync") return syncSentPage(env, body.pageToken || "");
  if (path === "/api/admin/google/sync-recent") return syncRecentSentMail(env);
  if (path === "/api/admin/emails") return sendTrackedEmail(request, env, body);
  if (path === "/api/admin/email-suppressions") return suppressEmail(env, body.email);
  const syncBooking = /^\/api\/admin\/bookings\/([A-Za-z0-9_-]{16,80})\/calendar-sync$/.exec(path);
  if (syncBooking) {
    const booking = await env.DB.prepare(
      "SELECT id, start, end, kind, channel, name, email, calendar_event_id, status FROM bookings WHERE id = ?",
    ).bind(syncBooking[1]).first();
    if (!booking) fail(404, "Booking not found.");
    if (booking.status === "cancelled") return deleteBookingCalendarEvent(env, booking);
    if (booking.status !== "booked") fail(404, "Active booking not found.");
    const { settings } = await settingsSnapshot(env.DB);
    return updateBookingCalendarEvent(env, booking, settings.zone);
  }
  if (path === "/api/admin/settings") {
    if (!isRecord(body) || Object.keys(body).some((key) => !Object.hasOwn(DEFAULT, key))) fail(400, "Unknown setting.");
    const { settings } = await settingsSnapshot(env.DB);
    const next = { ...settings, ...body };
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: next.zone });
      const [startHour, startMinute] = parseClock(next.start);
      const [endHour, endMinute] = parseClock(next.end);
      if (startHour * 60 + startMinute >= endHour * 60 + endMinute) fail(400, "Invalid working hours.");
    } catch (error) {
      if (error instanceof HttpError) throw error;
      fail(400, "Invalid time zone.");
    }
    if (!Array.isArray(next.days) || next.days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) fail(400, "Invalid weekdays.");
    for (const [key, min, max] of [["before", 0, 120], ["after", 0, 120], ["notice", 0, 10080], ["horizon", 1, 90], ["limit", 1, 30]]) {
      if (!Number.isInteger(next[key]) || next[key] < min || next[key] > max) fail(400, `Invalid ${key}.`);
    }
    if (typeof next.paused !== "boolean") fail(400, "Invalid pause setting.");
    for (const [key, max] of [["hostName", 100], ["pageTitle", 120], ["pageIntro", 400]]) {
      if (typeof next[key] !== "string" || !next[key].trim() || next[key].length > max || /[\u0000-\u001f]/.test(next[key])) {
        fail(400, "Invalid public profile.");
      }
      next[key] = next[key].trim();
    }
    const canonical = JSON.stringify(next);
    await env.DB.prepare("UPDATE settings SET value = ? WHERE id = 1").bind(canonical).run();
    return next;
  }
  if (path === "/api/admin/block") return addBlock(env, body);
  if (path === "/api/admin/unblock") {
    if (typeof body.id !== "string" || body.id.length > 64) fail(400, "Invalid block.");
    await env.DB.prepare("DELETE FROM blocks WHERE id = ?").bind(body.id).run();
    return { ok: true };
  }
  if (path === "/api/admin/outcome") {
    const { id, outcome, next_action: nextAction = "" } = body;
    if (typeof id !== "string" || id.length > 64 || !["pending", "connected", "opportunity", "not-fit", "no-show"].includes(outcome) || typeof nextAction !== "string" || nextAction.length > 500) {
      fail(400, "Invalid outcome.");
    }
    const row = await env.DB.prepare("SELECT 1 AS found FROM bookings WHERE id = ?").bind(id).first();
    if (!row) fail(400, "Unknown booking.");
    await env.DB.prepare(`
      INSERT INTO outcomes (booking_id, outcome, next_action) VALUES (?, ?, ?)
      ON CONFLICT(booking_id) DO UPDATE SET outcome = excluded.outcome, next_action = excluded.next_action
    `).bind(id, outcome, nextAction).run();
    return { ok: true };
  }
  fail(404, "Not found.");
}

async function routeApi(request, env, url, context) {
  const path = url.pathname;
  const method = request.method;
  if (method === "GET") {
    await limit(env.READ_LIMITER, request);
    if (path === "/api/google/callback") return finishGoogleOAuth(request, env, context);
    if (path === "/api/email-domain") {
      const domain = url.searchParams.get("domain") || "";
      return json(await emailDomainStatus(domain));
    }
    if (path === "/api/info") {
      const { settings } = await settingsSnapshot(env.DB);
      return json({
        types: TYPES,
        zone: settings.zone,
        horizon: settings.horizon,
        paused: settings.paused,
        siteKey: env.PING_TURNSTILE_SITE_KEY || "",
        hostName: settings.hostName,
        pageTitle: settings.pageTitle,
        pageIntro: settings.pageIntro,
      });
    }
    if (path === "/api/suggested") {
      const kind = url.searchParams.get("kind");
      validateKind(kind);
      const snapshot = await settingsSnapshot(env.DB);
      const { settings } = snapshot;
      const now = Math.floor(Date.now() / 1000);
      const today = dateInZone(now, settings.zone);
      const suggested = [];
      if (settings.paused || !settings.days.length) return json({ suggested });
      const from = wallTimeToSeconds(today, 0, 0, settings.zone);
      const until = wallTimeToSeconds(addDays(today, settings.horizon), 0, 0, settings.zone);
      const busy = await busySnapshot(env.DB, from, until);
      busy.calendar = await calendarBusyForRange(env, from, until);
      for (let offset = 0; offset < settings.horizon && suggested.length < 3; offset += 1) {
        const date = addDays(today, offset);
        const available = await slotsForDay(env.DB, date, kind, now, "", snapshot, busy);
        if (available.length) suggested.push({ day: date, start: available[0] });
      }
      return json({ suggested });
    }
    if (path === "/api/slots") {
      const day = parseDate(url.searchParams.get("day"));
      const kind = url.searchParams.get("kind");
      const { settings, raw } = await settingsSnapshot(env.DB);
      const start = wallTimeToSeconds(day, 0, 0, settings.zone);
      const end = wallTimeToSeconds(addDays(day, 1), 0, 0, settings.zone);
      const busy = await busySnapshot(env.DB, start, end);
      const now = Math.floor(Date.now() / 1000);
      const localSlots = await slotsForDay(env.DB, day, kind, now, "", { settings, raw }, busy);
      if (!localSlots.length) return json({ slots: [] });
      busy.calendar = await calendarBusyForDay(env, day, start, end);
      const slots = await slotsForDay(env.DB, day, kind, now, "", { settings, raw }, busy);
      return json({ slots });
    }
    if (path.startsWith("/api/admin/")) {
      await limit(env.ADMIN_LIMITER, request);
      await requireAdmin(request, env);
      if (path === "/api/admin/dashboard") return json(await adminDashboard(env));
      if (path === "/api/admin/contacts") return json({ contacts: await listContacts(env) });
      if (path === "/api/admin/drafts") return json({ drafts: await listDrafts(env) });
      if (path === "/api/admin/experiments") return json({ experiments: await listExperiments(env) });
      if (path === "/api/admin/workspace/export") return json(await exportWorkspace(env));
      if (path === "/api/admin/google/status") return json(await googleStatus(env.DB, env));
      if (path === "/api/admin/emails") return json({ emails: await listSentMail(env.DB, env, 100), stats: await emailSummary(env.DB) });
      if (path === "/api/admin/emails/export") return json(await exportSentMailPage(env, url.searchParams.get("cursor") || ""));
      const emailPrefix = "/api/admin/emails/";
      const emailId = path.startsWith(emailPrefix) ? path.slice(emailPrefix.length) : "";
      if (emailId && !emailId.includes("/")) return json(await sentMailDetail(env, emailId));
      if (path === "/api/admin/calendar/events") return json({ events: await listCalendarEvents(env, 14) });
      return json({ error: "Not found." }, 404);
    }
    return json({ error: "Not found." }, 404);
  }

  if (method !== "POST") return json({ error: "Not found." }, 404);
  requireSameOrigin(request);

  if (path === "/api/auth/login") {
    await limit(env.AUTH_LIMITER, request);
    return login(request, env, await readJson(request));
  }
  if (path === "/api/auth/logout") {
    await limit(env.AUTH_LIMITER, request);
    return logout(request, env);
  }
  if (path.startsWith("/api/admin/")) {
    await limit(env.ADMIN_LIMITER, request);
    const sessionHash = await requireAdmin(request, env);
    if (["/api/admin/emails", "/api/admin/google/drafts", "/api/admin/google/draft-batch", "/api/admin/google/sync", "/api/admin/google/sync-recent"].includes(path)) {
      await limit(env.EMAIL_LIMITER, request);
    }
    const result = await adminPost(env, path, await readJson(request), request, context, sessionHash);
    return result instanceof Response ? result : json(result, path === "/api/admin/emails" ? 201 : 200);
  }

  await limit(env.WRITE_LIMITER, request);
  const body = await readJson(request);
  if (path === "/api/book") return book(request, env, body);
  if (path === "/api/meeting-requests") return json(await requestMeeting(request, env, body), 201);
  if (path === "/api/message") {
    await verifyTurnstile(request, env, body.turnstileToken, "message");
    const contact = validContact(body);
    await requireRoutableEmail(contact.email);
    if (!contact.notes) fail(400, "Please enter a message.");
    await env.DB.prepare("INSERT INTO messages (id, name, email, notes, created) VALUES (?, ?, ?, ?, ?)")
      .bind(safeId(), contact.name, contact.email, contact.notes, Math.floor(Date.now() / 1000))
      .run();
    return json({ status: "received" });
  }
  if (path === "/api/manage") {
    const row = await authorizeBooking(env.DB, body.id, body.token);
    return json(Object.fromEntries(["id", "start", "end", "kind", "channel", "status"].map((key) => [key, row[key]])));
  }
  if (path === "/api/manage/slots") {
    const row = await authorizeBooking(env.DB, body.id, body.token);
    if (row.status !== "booked") fail(409, "Reservation is not active.");
    const day = parseDate(body.day);
    const { settings, raw } = await settingsSnapshot(env.DB);
    const start = wallTimeToSeconds(day, 0, 0, settings.zone);
    const end = wallTimeToSeconds(addDays(day, 1), 0, 0, settings.zone);
    const busy = await busySnapshot(env.DB, start, end);
    const now = Math.floor(Date.now() / 1000);
    const localSlots = await slotsForDay(env.DB, day, row.kind, now, row.id, { settings, raw }, busy);
    if (!localSlots.length) return json({ slots: [] });
    busy.calendar = await calendarBusyForDay(env, day, start, end);
    const slots = await slotsForDay(env.DB, day, row.kind, now, row.id, { settings, raw }, busy);
    return json({ slots });
  }
  if (path === "/api/reschedule") return json(await reschedule(request, env, body));
  if (path === "/api/cancel") {
    const row = await authorizeBooking(env.DB, body.id, body.token);
    await env.DB.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ? AND token_hash = ?")
      .bind(row.id, row.token_hash)
      .run();
    await cancelBookingReminders(env, row.id);
    const calendar = await deleteBookingCalendarEvent(env, row);
    return json({ status: "cancelled", calendarSync: calendar.status });
  }
  return json({ error: "Not found." }, 404);
}

async function asset(request, env, path) {
  const normalizedPath = path.length > 1 ? path.replace(/\/$/, "") : path;
  const destination = ["/", "/admin", "/manage"].includes(normalizedPath)
    ? "/"
    : path === "/privacy" ? "/privacy.html" : path === "/terms" ? "/terms.html" : path;
  if (!env.ASSETS?.fetch) return json({ error: "Not found." }, 404);
  const assetUrl = new URL(destination, request.url);
  const assetRequest = new Request(assetUrl, { method: request.method, headers: request.headers });
  const response = await env.ASSETS.fetch(assetRequest);
  const headers = new Headers(response.headers);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("X-Frame-Options", "DENY");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  headers.set("Content-Security-Policy", "default-src 'self'; script-src 'self' https://challenges.cloudflare.com https://static.cloudflareinsights.com; style-src 'self'; img-src 'self' data:; connect-src 'self' https://challenges.cloudflare.com https://cloudflareinsights.com; frame-src https://challenges.cloudflare.com; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'");
  if (["/", "/admin", "/manage", "/privacy", "/terms", "/index.html", "/privacy.html", "/terms.html"].includes(normalizedPath)) headers.set("Cache-Control", "no-store, max-age=0");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function xmlEscape(value) {
  return value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char]);
}

function discoveryFile(path, request) {
  const origin = new URL(request.url).origin;
  const headers = {
    "Cache-Control": "public, max-age=3600",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "X-Robots-Tag": "noindex, nofollow",
  };
  if (path === "/robots.txt") {
    return new Response("User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /manage\nDisallow: /api/\nDisallow: /healthz\nSitemap: " + origin + "/sitemap.xml\n", {
      headers: { ...headers, "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  if (path === "/sitemap.xml") {
    return new Response("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\"><url><loc>" + xmlEscape(origin) + "/</loc></url></urlset>", {
      headers: { ...headers, "Content-Type": "application/xml; charset=utf-8" },
    });
  }
  return null;
}

export default {
  async fetch(request, env, context) {
    try {
      const url = new URL(request.url);
      if (url.pathname === "/healthz") {
        if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "Not found." }, 404);
        await limit(env.READ_LIMITER, request);
        await env.DB.prepare("SELECT 1 AS ok").first();
        return json({ ok: true });
      }
      if (url.pathname.startsWith("/api/track/open/")) {
        if (!["GET", "HEAD"].includes(request.method)) return json({ error: "Not found." }, 404);
        await limit(env.READ_LIMITER, request);
        return await recordOpenPixel(env, url.pathname.slice("/api/track/open/".length), url.searchParams.get("t"), request.method === "GET", () => {
          if (typeof context?.waitUntil === "function") context.waitUntil(syncMailAfterTrackedOpen(env));
        });
      }
      if (url.pathname.startsWith("/unsubscribe/")) {
        if (request.method === "GET" || request.method === "HEAD") await limit(env.READ_LIMITER, request);
        if (request.method === "POST") await limit(env.WRITE_LIMITER, request);
        return await handleUnsubscribe(request, env, url.pathname.slice("/unsubscribe/".length));
      }
      if (url.pathname.startsWith("/api/")) return await routeApi(request, env, url, context);
      if (["/robots.txt", "/sitemap.xml"].includes(url.pathname)) {
        if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "Not found." }, 404);
        await limit(env.READ_LIMITER, request);
        const response = discoveryFile(url.pathname, request);
        return request.method === "HEAD" ? new Response(null, { status: 200, headers: response.headers }) : response;
      }
      if (["GET", "HEAD"].includes(request.method)) return await asset(request, env, url.pathname);
      return json({ error: "Not found." }, 404);
    } catch (error) {
      if (error instanceof HttpError || error instanceof GoogleError) return json({ error: error.message }, error.status);
      // Deliberately omit exception text, request data, and secrets from logs/responses.
      return json({ error: "Unexpected server error." }, 500);
    }
  },
  scheduled(_event, env, context) {
    context.waitUntil(syncRecentSentMail(env).catch(() => undefined));
    context.waitUntil((async () => {
      const { settings } = await settingsSnapshot(env.DB);
      await retryMeetingRequestAlerts(env, settings.zone).catch(() => undefined);
      await processMeetingDecisions(env, async (id, decision, messageId) => {
        if (decision === "DECLINE") return declineMeetingRequest(env, id, messageId);
        return approveMeetingRequest(new Request(env.PING_PUBLIC_ORIGIN || "https://ping-mvp.anuvindakral.workers.dev"), env, id, messageId);
      }).catch(() => undefined);
      await sendDueBookingReminders(env, settings.zone).catch(() => undefined);
    })().catch(() => undefined));
  },
};

export { addDays, dateInZone, slotsForDay, wallTimeToSeconds };
