import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test, { afterEach, beforeEach } from "node:test";
import worker from "../src/index.js";
import { emailHistoryCsv } from "../public/email-history-csv.js";
import { GoogleError, googleJsonWithToken, hashRecipient, hex, seal, sha256 } from "../src/google-crypto.js";
import { plainTextFromPayload, syncRecentSentMail } from "../src/google-mail.js";
import { processMeetingDecisions, sendDueBookingReminders } from "../src/meeting-mail.js";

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
const PASSWORD = "google-test-admin-password-".padEnd(40, "x");
const fixedNow = Math.floor(Date.parse("2026-12-07T03:00:00Z") / 1000);
const ENCRYPTION_KEY = "ab".repeat(32);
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
    return { ...statement([]), bind: (...values) => statement(values) };
  }
}

let db;
let env;
let googleHandler;

beforeEach(() => {
  Date.now = () => fixedNow * 1000;
  db = new TestD1();
  env = {
    APP_ENV: "production",
    DB: db,
    PING_ADMIN_PASSWORD: PASSWORD,
    PING_TURNSTILE_SITE_KEY: "ping-production-site-key",
    PING_TURNSTILE_SECRET_KEY: "ping-production-secret-key",
    PING_GOOGLE_CLIENT_ID: "test-client-id.apps.googleusercontent.com",
    PING_GOOGLE_CLIENT_SECRET: "test-client-secret",
    PING_DATA_ENCRYPTION_KEY: ENCRYPTION_KEY,
    READ_LIMITER: { limit: async () => ({ success: true }) },
    WRITE_LIMITER: { limit: async () => ({ success: true }) },
    AUTH_LIMITER: { limit: async () => ({ success: true }) },
    ADMIN_LIMITER: { limit: async () => ({ success: true }) },
    EMAIL_LIMITER: { limit: async () => ({ success: true }) },
  };
  googleHandler = async () => Response.json({});
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.origin === "https://cloudflare-dns.com") {
      return Response.json({ Status: 0, Answer: [{ type: 15, data: "10 mx.example.org." }] });
    }
    if (url.origin === "https://challenges.cloudflare.com") {
      const params = new URLSearchParams(init.body);
      const token = params.get("response");
      return Response.json({
        success: token === "valid-booking",
        hostname: "ping.test",
        action: "booking",
      });
    }
    return googleHandler(url, init);
  };
});

afterEach(() => {
  Date.now = realNow;
  globalThis.fetch = realFetch;
  db?.sqlite.close();
});

function request(path, { method = "GET", body, headers = {}, origin = "https://ping.test" } = {}) {
  const requestHeaders = new Headers({ "CF-Connecting-IP": "203.0.113.4", ...headers });
  if (method === "POST" && origin !== null) requestHeaders.set("Origin", origin);
  if (body !== undefined) requestHeaders.set("Content-Type", "application/json");
  return new Request(new URL(path, "https://ping.test"), {
    method,
    headers: requestHeaders,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function call(path, options = {}) {
  const response = await worker.fetch(request(path, options), env, options.context);
  const body = response.status === 204 ? null : await response.json().catch(() => ({}));
  return { response, body };
}

async function post(path, body, options = {}) {
  return call(path, { method: "POST", body, ...options });
}

async function adminCookie() {
  const result = await post("/api/auth/login", { password: PASSWORD });
  assert.equal(result.response.status, 200);
  return result.response.headers.get("Set-Cookie").split(";", 1)[0];
}

async function seedGoogle(email = "owner@example.org", overrides = {}) {
  const tokens = { accessToken: "access-token-for-tests", refreshToken: "refresh-token-for-tests" };
  const ciphertext = await seal(env, tokens);
  await db.prepare(
    "INSERT INTO google_accounts (id, email, token_ciphertext, token_expires, connected_at, history_id, last_synced, recent_sync_cursor) "
    + "VALUES (1, ?, ?, ?, ?, 'history-1', NULL, ?)",
  ).bind(email, ciphertext, fixedNow + 3600, fixedNow, overrides.cursor || null).run();
  return tokens;
}

async function firstSlot() {
  const result = await call("/api/slots?day=2026-12-07&kind=work");
  assert.equal(result.response.status, 200);
  return result.body.slots[0];
}

test("OAuth: connects one account with PKCE and keeps provider tokens out of dashboard JSON", async () => {
  const cookie = await adminCookie();
  const start = await post("/api/admin/google/connect", {}, { headers: { Cookie: cookie } });
  assert.equal(start.response.status, 200);
  const authorize = new URL(start.body.url);
  assert.equal(authorize.origin, "https://accounts.google.com");
  assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authorize.searchParams.get("access_type"), "offline");
  const verifier = db.sqlite.prepare("SELECT verifier_ciphertext FROM oauth_states").get().verifier_ciphertext;
  assert.equal(verifier.includes("test-client-secret"), false);

  googleHandler = async (url, init = {}) => {
    if (url.hostname === "oauth2.googleapis.com") {
      const form = new URLSearchParams(init.body);
      assert.equal(form.get("code_verifier")?.length > 40, true);
      assert.equal(form.get("redirect_uri"), "https://ping.test/api/google/callback");
      return Response.json({ access_token: "access-token-for-tests", refresh_token: "refresh-token-for-tests", expires_in: 3600 });
    }
    if (url.hostname === "openidconnect.googleapis.com") return Response.json({ email: "owner@example.org", email_verified: true });
    if (url.pathname.endsWith("/users/me/profile")) return Response.json({ historyId: "history-2" });
    throw new Error("Unexpected Google request.");
  };
  const callback = await worker.fetch(request("/api/google/callback?state=" + encodeURIComponent(authorize.searchParams.get("state")) + "&code=test-code"), env);
  assert.equal(callback.status, 303);
  assert.equal(callback.headers.get("Location"), "/admin?google=connected");
  const account = db.sqlite.prepare("SELECT email, token_ciphertext FROM google_accounts WHERE id=1").get();
  assert.equal(account.email, "owner@example.org");
  assert.equal(account.token_ciphertext.includes("access-token-for-tests"), false);
  assert.equal(account.token_ciphertext.includes("refresh-token-for-tests"), false);

  const dashboard = await call("/api/admin/dashboard", { headers: { Cookie: cookie } });
  assert.equal(dashboard.body.google.email, "owner@example.org");
  assert.equal(JSON.stringify(dashboard.body).includes("access-token-for-tests"), false);
  assert.equal(JSON.stringify(dashboard.body).includes("refresh-token-for-tests"), false);

  const replay = await worker.fetch(request("/api/google/callback?state=" + encodeURIComponent(authorize.searchParams.get("state")) + "&code=test-code"), env);
  assert.equal(replay.status, 303);
  assert.match(replay.headers.get("Location"), /google=expired/);
});

test("OAuth account switch: clears old mail cache but preserves do-not-contact and unsubscribe capabilities", async () => {
  const cookie = await adminCookie();
  await seedGoogle("first@example.org");
  const summary = await seal(env, { from: "first@example.org", to: "person@example.org", subject: "Private", snippet: "Private" });
  await db.prepare(
    "INSERT INTO outreach_emails (id, gmail_message_id, thread_id, sent_at, source, summary_ciphertext, send_state, created) "
    + "VALUES ('mail-record-id-1234567890', 'gmail-id', 'thread-id', ?, 'gmail', ?, 'sent', ?)",
  ).bind(fixedNow, summary, fixedNow).run();
  const recipientHash = hex(await hashRecipient(env, "person@example.org"));
  await db.prepare("INSERT INTO email_suppressions (email_hash, created, source) VALUES (?, ?, 'owner')")
    .bind(recipientHash, fixedNow).run();
  const legacyToken = "legacy-unsubscribe-token-for-old-account";
  const lateOptOutHash = hex(await hashRecipient(env, "late-optout@example.org"));
  await db.prepare("INSERT INTO unsubscribe_tokens (token_hash, email_hash, created, used) VALUES (?, ?, ?, 0)")
    .bind(hex(await sha256(legacyToken)), lateOptOutHash, fixedNow).run();

  const start = await post("/api/admin/google/connect", {}, { headers: { Cookie: cookie } });
  const authorize = new URL(start.body.url);
  googleHandler = async (url) => {
    if (url.hostname === "oauth2.googleapis.com") return Response.json({ access_token: "second-access", refresh_token: "second-refresh", expires_in: 3600 });
    if (url.hostname === "openidconnect.googleapis.com") return Response.json({ email: "second@example.org", email_verified: true });
    if (url.pathname.endsWith("/users/me/profile")) return Response.json({ historyId: "history-3" });
    if (url.hostname === "oauth2.googleapis.com" && url.pathname.endsWith("/revoke")) return new Response(null, { status: 200 });
    throw new Error("Unexpected Google request.");
  };
  const callback = await worker.fetch(request("/api/google/callback?state=" + authorize.searchParams.get("state") + "&code=second-code"), env);
  assert.equal(callback.status, 303);
  assert.equal(db.sqlite.prepare("SELECT email FROM google_accounts WHERE id=1").get().email, "second@example.org");
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM outreach_emails").get().n, 0);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM email_suppressions").get().n, 1);

  const unsubscribe = await worker.fetch(request(`/unsubscribe/${legacyToken}`, { method: "POST" }), env);
  assert.equal(unsubscribe.status, 200);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM email_suppressions WHERE email_hash=?").get(lateOptOutHash).n, 1);
});

test("Google disconnect: previously sent unsubscribe links stay active", async () => {
  await seedGoogle();
  const token = "unsubscribe-after-google-disconnect-token";
  const emailHash = hex(await hashRecipient(env, "recipient@example.org"));
  await db.prepare("INSERT INTO unsubscribe_tokens (token_hash, email_hash, created, used) VALUES (?, ?, ?, 0)")
    .bind(hex(await sha256(token)), emailHash, fixedNow).run();

  const cookie = await adminCookie();
  googleHandler = async (url) => {
    if (url.hostname === "oauth2.googleapis.com" && url.pathname.endsWith("/revoke")) return new Response(null, { status: 200 });
    throw new Error("Unexpected Google request.");
  };
  const disconnect = await post("/api/admin/google/disconnect", {}, { headers: { Cookie: cookie } });
  assert.equal(disconnect.response.status, 200);
  const unsubscribe = await worker.fetch(request(`/unsubscribe/${token}`, { method: "POST" }), env);
  assert.equal(unsubscribe.status, 200);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM email_suppressions WHERE email_hash=?").get(emailHash).n, 1);
});

test("Google response bodies over the configured cap fail with a generic error", async () => {
  googleHandler = async () => new Response("x".repeat(2 * 1024 * 1024 + 1));
  await assert.rejects(
    () => googleJsonWithToken("test-access-token", "https://example.test/profile"),
    (error) => error instanceof GoogleError
      && error.status === 502
      && !error.message.includes("xxx"),
  );
});

test("Gmail MIME traversal bounds part count and nesting depth", () => {
  const textPart = { mimeType: "text/plain", body: { data: Buffer.from("x").toString("base64url") } };
  const manyParts = plainTextFromPayload({ parts: Array.from({ length: 1000 }, () => textPart) });
  assert.equal(manyParts.split("\n").length, 127);

  let deeplyNested = textPart;
  for (let depth = 0; depth < 10_000; depth += 1) deeplyNested = { parts: [deeplyNested] };
  assert.equal(plainTextFromPayload(deeplyNested), "");
});

test("oversized Turnstile responses fail closed before booking writes", async () => {
  globalThis.fetch = async (input) => {
    if (new URL(String(input)).origin === "https://challenges.cloudflare.com") {
      return new Response("x".repeat(16 * 1024 + 1));
    }
    return Response.json({});
  };
  const slot = await firstSlot();
  const result = await post("/api/book", {
    name: "Bounded Response", email: "guest@example.org", notes: "Test",
    kind: "work", start: slot, channel: "video", turnstileToken: "valid-booking",
  });
  assert.equal(result.response.status, 503);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM bookings").get().n, 0);
});

test("Gmail sending: rejects multiple recipients and header injection before contacting Google", async () => {
  await seedGoogle();
  const cookie = await adminCookie();
  let sends = 0;
  googleHandler = async (url) => {
    if (url.pathname.endsWith("/messages/send")) sends += 1;
    return Response.json({ id: "sent-id", threadId: "thread-id" });
  };
  const multiple = await post("/api/admin/emails", { to: "one@example.org,two@example.org", subject: "Hello", body: "Hi" }, { headers: { Cookie: cookie } });
  const injection = await post("/api/admin/emails", { to: "one@example.org", subject: "Hello\r\nBcc: other@example.org", body: "Hi" }, { headers: { Cookie: cookie } });
  assert.equal(multiple.response.status, 400);
  assert.equal(injection.response.status, 400);
  assert.equal(sends, 0);
});

test("Gmail tracked send: sends one recipient, hashes tracking tokens, and records only an estimated open", async () => {
  await seedGoogle();
  const cookie = await adminCookie();
  const started = await post("/api/admin/experiments", { name: "Subject test", hypothesis: "A direct subject earns more replies." }, { headers: { Cookie: cookie } });
  assert.equal(started.response.status, 200);
  let rawMessage = "";
  googleHandler = async (url, init = {}) => {
    if (url.pathname.endsWith("/messages/send")) {
      const payload = JSON.parse(init.body);
      rawMessage = Buffer.from(payload.raw, "base64url").toString("utf8");
      return Response.json({ id: "gmail-message-1", threadId: "gmail-thread-1" });
    }
    throw new Error("Unexpected Google request.");
  };
  const result = await post("/api/admin/emails", {
    to: "person@example.org", subject: "A thoughtful hello", body: "Would you have a few minutes to talk?",
    experimentId: started.body.id, experimentVariant: "A",
  }, { headers: { Cookie: cookie } });
  assert.equal(result.response.status, 201);
  assert.match(rawMessage, /List-Unsubscribe-Post: List-Unsubscribe=One-Click/);
  const htmlEncoded = rawMessage.split(/Content-Transfer-Encoding: base64\r\n\r\n/)[2].split(/\r\n--ping_/)[0].replace(/\s/g, "");
  const htmlBody = Buffer.from(htmlEncoded, "base64").toString("utf8");
  const tracking = htmlBody.match(/src="https:\/\/ping\.test\/api\/track\/open\/([A-Za-z0-9_-]+)\?t=([A-Za-z0-9_-]+)"/);
  assert.ok(tracking);
  const record = db.sqlite.prepare("SELECT tracking_token_hash, opened_at, send_state, experiment_id, experiment_variant FROM outreach_emails WHERE id=?").get(result.body.id);
  assert.equal(record.send_state, "sent");
  assert.equal(record.experiment_id, started.body.id);
  assert.equal(record.experiment_variant, "A");
  assert.equal(record.opened_at, null);
  assert.equal(record.tracking_token_hash, hex(await sha256(tracking[2])));
  assert.notEqual(record.tracking_token_hash, tracking[2]);

  const invalid = await call("/api/track/open/" + tracking[1] + "?t=bad");
  assert.equal(invalid.response.headers.get("Content-Type"), "image/gif");
  assert.equal(db.sqlite.prepare("SELECT opened_at FROM outreach_emails WHERE id=?").get(result.body.id).opened_at, null);
  await call("/api/track/open/" + tracking[1] + "?t=" + tracking[2], { method: "HEAD" });
  assert.equal(db.sqlite.prepare("SELECT opened_at FROM outreach_emails WHERE id=?").get(result.body.id).opened_at, null);
  await call("/api/track/open/" + tracking[1] + "?t=" + tracking[2]);
  const firstOpen = db.sqlite.prepare("SELECT opened_at FROM outreach_emails WHERE id=?").get(result.body.id).opened_at;
  assert.equal(firstOpen, fixedNow);
  const visible = await call("/api/admin/emails", { headers: { Cookie: cookie } });
  assert.equal(visible.body.emails[0].openedAt, fixedNow);
  assert.equal(visible.body.emails[0].tracked, true);
  assert.equal(visible.body.emails[0].experimentVariant, "A");
  assert.deepEqual(visible.body.stats, { sent: 1, tracked: 1, opened: 1 });
  assert.equal(JSON.stringify(visible.body).includes(tracking[2]), false);
  const exported = await call("/api/admin/emails/export", { headers: { Cookie: cookie } });
  assert.equal(exported.body.emails[0].content, "Would you have a few minutes to talk?");
  assert.equal(exported.body.emails[0].contentType, "full");
  assert.deepEqual(exported.body.stats, { sent: 1, tracked: 1, opened: 1 });
  Date.now = () => (fixedNow + 600) * 1000;
  await call("/api/track/open/" + tracking[1] + "?t=" + tracking[2]);
  assert.equal(db.sqlite.prepare("SELECT opened_at FROM outreach_emails WHERE id=?").get(result.body.id).opened_at, firstOpen);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('outreach_emails') WHERE name IN ('ip','user_agent')").get().n, 0);
});

test("Gmail tracked draft: saves a per-draft pixel and reconciles Gmail Sent plus an early open", async () => {
  await seedGoogle();
  const cookie = await adminCookie();
  let rawMessage = "";
  googleHandler = async (url, init = {}) => {
    if (url.pathname === "/gmail/v1/users/me/drafts" && init.method === "POST") {
      rawMessage = Buffer.from(JSON.parse(init.body).message.raw, "base64url").toString("utf8");
      return Response.json({ id: "draft-123" });
    }
    if (url.pathname.endsWith("/users/me/messages") && url.searchParams.get("q")?.startsWith("in:sent")) {
      return Response.json({ messages: [{ id: "sent-from-draft", threadId: "thread-from-draft" }] });
    }
    if (url.pathname.endsWith("/users/me/messages/sent-from-draft") && url.searchParams.get("format") === "full") {
      const htmlEncoded = rawMessage.split(/Content-Transfer-Encoding: base64\r\n\r\n/)[2].split(/\r\n--ping_/)[0].replace(/\s/g, "");
      return Response.json({ id: "sent-from-draft", threadId: "thread-from-draft", internalDate: String(fixedNow * 1000), snippet: "Hello from PING", payload: {
        mimeType: "multipart/alternative",
        headers: [{ name: "From", value: "owner@example.org" }, { name: "To", value: "person@example.org" }, { name: "Subject", value: "A tracked Gmail draft" }],
        parts: [{ mimeType: "text/html", body: { data: Buffer.from(htmlEncoded, "base64").toString("base64url") } }],
      } });
    }
    if (url.pathname.endsWith("/users/me/messages/sent-from-draft")) {
      return Response.json({ id: "sent-from-draft", threadId: "thread-from-draft", internalDate: String(fixedNow * 1000), snippet: "Hello from PING", payload: {
        headers: [{ name: "From", value: "owner@example.org" }, { name: "To", value: "person@example.org" }, { name: "Subject", value: "A tracked Gmail draft" }],
      } });
    }
    if (url.pathname.endsWith("/users/me/threads/thread-from-draft")) return Response.json({ messages: [{ labelIds: ["SENT"], internalDate: String(fixedNow * 1000) }] });
    throw new Error("Unexpected Google request: " + url.pathname);
  };
  const draft = await post("/api/admin/google/drafts", {
    to: "person@example.org", subject: "A tracked Gmail draft", body: "Hello from PING",
  }, { headers: { Cookie: cookie } });
  assert.equal(draft.response.status, 200);
  assert.equal(draft.body.tracked, true);
  const encodedHtml = rawMessage.split(/Content-Transfer-Encoding: base64\r\n\r\n/)[2].split(/\r\n--ping_/)[0].replace(/\s/g, "");
  const html = Buffer.from(encodedHtml, "base64").toString("utf8");
  const marker = html.match(/src="https:\/\/ping\.test\/api\/track\/open\/([A-Za-z0-9_-]+)\?t=([A-Za-z0-9_-]+)"/);
  assert.ok(marker);
  const draftRow = db.sqlite.prepare("SELECT id, tracking_token_hash, opened_at FROM tracked_gmail_drafts").get();
  assert.equal(draftRow.id, marker[1]);
  assert.equal(draftRow.tracking_token_hash, hex(await sha256(marker[2])));
  const background = [];
  await call(`/api/track/open/${marker[1]}?t=${marker[2]}`, { context: { waitUntil: (promise) => background.push(promise) } });
  await Promise.all(background);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM tracked_gmail_drafts").get().n, 0);
  const openedBeforeManualSync = db.sqlite.prepare("SELECT source, opened_at FROM outreach_emails WHERE gmail_message_id='sent-from-draft'").get();
  assert.equal(openedBeforeManualSync.source, "ping");
  assert.equal(openedBeforeManualSync.opened_at, fixedNow);

  const sync = await post("/api/admin/google/sync-recent", {}, { headers: { Cookie: cookie } });
  assert.equal(sync.response.status, 200);
  const sent = db.sqlite.prepare("SELECT source, tracking_token_hash, opened_at, send_state FROM outreach_emails WHERE gmail_message_id='sent-from-draft'").get();
  assert.equal(sent.source, "ping");
  assert.equal(sent.tracking_token_hash, draftRow.tracking_token_hash);
  assert.equal(sent.opened_at, fixedNow);
  assert.equal(sent.send_state, "sent");
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM tracked_gmail_drafts").get().n, 0);
});

test("Gmail tracked draft batch: allows up to 30 and rejects larger batches before contacting Google", async () => {
  await seedGoogle();
  const cookie = await adminCookie();
  let requests = 0;
  googleHandler = async (url, init = {}) => {
    if (url.pathname.endsWith("/users/me/drafts") && init.method === "POST") {
      requests += 1;
      return Response.json({ id: "batch-draft-" + requests });
    }
    throw new Error("Unexpected Google request.");
  };
  const baseDraft = { to: "person@example.org", subject: "Hello {{name}}", body: "Hi {{name}}" };
  const tooMany = await post("/api/admin/google/draft-batch", { drafts: Array.from({ length: 31 }, () => baseDraft) }, { headers: { Cookie: cookie } });
  assert.equal(tooMany.response.status, 400);
  assert.equal(requests, 0);
  const drafts = Array.from({ length: 30 }, (_, index) => ({ ...baseDraft, to: `person${index + 1}@example.org` }));
  const batch = await post("/api/admin/google/draft-batch", { drafts }, { headers: { Cookie: cookie } });
  assert.equal(batch.response.status, 200);
  assert.equal(batch.body.created.length, 30);
  assert.equal(batch.body.failed.length, 0);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM tracked_gmail_drafts").get().n, 30);
  assert.equal(requests, 30);
});

test("email history export fetches full Gmail content for imported messages", async () => {
  await seedGoogle();
  const cookie = await adminCookie();
  const summary = await seal(env, { from: "owner@example.org", to: "person@example.org", subject: "Imported note", snippet: "Preview only" });
  await db.prepare(
    "INSERT INTO outreach_emails (id, gmail_message_id, thread_id, sent_at, source, summary_ciphertext, send_state, created) VALUES (?, ?, ?, ?, 'gmail', ?, 'sent', ?)",
  ).bind("imported-message-1234567890", "gmail-imported-full", "thread-imported-full", fixedNow, summary, fixedNow).run();
  googleHandler = async (url) => {
    if (url.pathname.endsWith("/users/me/messages/gmail-imported-full") && url.searchParams.get("format") === "full") {
      return Response.json({ payload: { mimeType: "text/plain", body: { data: Buffer.from("Complete imported email body.").toString("base64url") } } });
    }
    throw new Error("Unexpected Google request.");
  };
  const exported = await call("/api/admin/emails/export", { headers: { Cookie: cookie } });
  assert.equal(exported.body.emails[0].content, "Complete imported email body.");
  assert.equal(exported.body.emails[0].contentType, "full");
});

test("email CSV export quotes fields and prevents spreadsheet formula execution", () => {
  const csv = emailHistoryCsv([{ subject: "  =HYPERLINK(\"https://bad.test\")", content: "line one, \"quoted\"\nline two", tracked: true }]);
  assert.match(csv, /"'  =HYPERLINK\(""https:\/\/bad\.test""\)"/);
  assert.match(csv, /"line one, ""quoted""\nline two"/);
});

test("Unsubscribe: GET is read-only, one-click POST suppresses future mail, and email hashes are keyed", async () => {
  await seedGoogle();
  const cookie = await adminCookie();
  let rawMessage = "";
  googleHandler = async (url, init = {}) => {
    if (!url.pathname.endsWith("/messages/send")) throw new Error("Unexpected Google request.");
    rawMessage = Buffer.from(JSON.parse(init.body).raw, "base64url").toString("utf8");
    return Response.json({ id: "gmail-message-2", threadId: "gmail-thread-2" });
  };
  await post("/api/admin/emails", { to: "person@example.org", subject: "Hello", body: "A note" }, { headers: { Cookie: cookie } });
  const token = rawMessage.match(/List-Unsubscribe: <https:\/\/ping\.test\/unsubscribe\/([A-Za-z0-9_-]+)>/)?.[1];
  assert.ok(token);
  const get = await worker.fetch(request("/unsubscribe/" + token), env);
  assert.equal(get.status, 200);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM email_suppressions").get().n, 0);
  await worker.fetch(request("/unsubscribe/" + token, { method: "POST" }), env);
  const storedHash = db.sqlite.prepare("SELECT email_hash FROM email_suppressions").get().email_hash;
  assert.notEqual(storedHash, hex(await sha256("person@example.org")));
  assert.equal(storedHash, hex(await hashRecipient(env, "person@example.org")));
  const blocked = await post("/api/admin/emails", { to: "person@example.org", subject: "Again", body: "A note" }, { headers: { Cookie: cookie } });
  assert.equal(blocked.response.status, 409);
});

test("Gmail ambiguous send: retains a visible pending record and tells the user to check Sent", async () => {
  await seedGoogle();
  const cookie = await adminCookie();
  googleHandler = async () => Response.json({ error: { message: "unavailable" } }, { status: 503 });
  const result = await post("/api/admin/emails", { to: "person@example.org", subject: "Hello", body: "A note" }, { headers: { Cookie: cookie } });
  assert.equal(result.response.status, 503);
  assert.match(result.body.error, /Check the Sent folder/);
  const dashboard = await call("/api/admin/dashboard", { headers: { Cookie: cookie } });
  assert.equal(dashboard.body.pendingSends.length, 1);
  assert.equal(dashboard.body.emails.length, 0);
});

test("Calendar: free/busy hides a busy time, encrypts cache, and reuses it briefly", async () => {
  const slot = await firstSlot();
  await seedGoogle();
  let freeBusyCalls = 0;
  googleHandler = async (url) => {
    if (url.pathname.endsWith("/freeBusy")) {
      freeBusyCalls += 1;
      return Response.json({ calendars: { primary: { busy: [{
        start: new Date(slot * 1000).toISOString(),
        end: new Date((slot + 1800) * 1000).toISOString(),
      }] } } });
    }
    throw new Error("Unexpected Google request.");
  };
  const path = "/api/slots?day=2026-12-07&kind=work";
  const first = await call(path);
  assert.equal(first.response.status, 200);
  assert.equal(first.body.slots.includes(slot), false);
  const cached = db.sqlite.prepare("SELECT ranges_json, updated FROM calendar_busy_cache WHERE day='2026-12-07'").get();
  assert.ok(cached.ranges_json.includes("."));
  assert.equal(cached.ranges_json.includes(new Date(slot * 1000).toISOString()), false);
  const second = await call(path);
  assert.equal(second.body.slots.includes(slot), false);
  assert.equal(freeBusyCalls, 1);
});

test("custom time approval checks Google Calendar and sends an invitation only after approval", async () => {
  await seedGoogle();
  const cookie = await adminCookie();
  const start = fixedNow + 3 * 86400;
  let busy = true;
  let invite = null;
  googleHandler = async (url, init = {}) => {
    if (url.pathname.endsWith("/freeBusy")) return Response.json({ calendars: { primary: { busy: busy ? [{
      start: new Date(start * 1000).toISOString(), end: new Date((start + 1800) * 1000).toISOString(),
    }] : [] } } });
    if (url.pathname.endsWith("/calendars/primary/events") && init.method === "POST") {
      invite = JSON.parse(init.body);
      return Response.json({ id: "approved-event" });
    }
    if (url.pathname.includes("/calendars/primary/events?")) return Response.json({ items: [] });
    throw new Error("Unexpected Google request: " + url.pathname);
  };
  const requested = await post("/api/meeting-requests", { name: "Guest", email: "guest@example.org", notes: "Ideas",
    kind: "ideas", channel: "video", start, meetingTitle: "Discuss ideas", turnstileToken: "valid-booking" });
  assert.equal(requested.response.status, 201);
  const id = db.sqlite.prepare("SELECT id FROM meeting_requests").get().id;
  const blocked = await post(`/api/admin/meeting-requests/${id}/approve`, {}, { headers: { Cookie: cookie } });
  assert.equal(blocked.response.status, 409);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM bookings").get().n, 0);
  busy = false;
  const approved = await post(`/api/admin/meeting-requests/${id}/approve`, {}, { headers: { Cookie: cookie } });
  assert.equal(approved.response.status, 200);
  assert.equal(approved.body.calendarSync, "synced");
  assert.equal(invite.attendees[0].email, "guest@example.org");
  assert.equal(db.sqlite.prepare("SELECT status FROM meeting_requests WHERE id=?").get(id).status, "approved");
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM bookings").get().n, 1);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM booking_notifications WHERE booking_id=?").get(id).n, 4);
});

test("both host and guest receive a timed reminder for a booked meeting", async () => {
  await seedGoogle();
  db.sqlite.prepare("UPDATE google_accounts SET token_expires = ? WHERE id = 1").run(fixedNow + 4 * 86400);
  const start = fixedNow + 3 * 86400;
  const id = "a".repeat(24);
  db.sqlite.prepare("INSERT INTO bookings (id, token_hash, start, end, kind, channel, name, email, notes, status) VALUES (?, ?, ?, ?, 'work', 'video', 'Guest', 'guest@example.org', '', 'booked')")
    .run(id, "b".repeat(64), start, start + 1800);
  db.sqlite.prepare("INSERT INTO booking_notifications (id, booking_id, scheduled_start, kind, recipient_role, due_at) VALUES ('host-reminder', ?, ?, 'reminder_24h', 'host', ?), ('guest-reminder', ?, ?, 'reminder_24h', 'guest', ?)")
    .run(id, start, start - 86400, id, start, start - 86400);
  Date.now = () => (start - 86400) * 1000;
  const recipients = [];
  const deliveredMime = [];
  googleHandler = async (url, init = {}) => {
    if (url.pathname.endsWith("/messages/send")) {
      const mime = Buffer.from(JSON.parse(init.body).raw, "base64url").toString();
      recipients.push(mime.match(/^To: (.*)$/m)[1].trim());
      deliveredMime.push({ to: recipients.at(-1), body: Buffer.from(mime.split("\r\n\r\n")[1].replace(/\r\n/g, ""), "base64").toString() });
      return Response.json({ id: "sent-" + recipients.length, threadId: "thread" });
    }
    throw new Error("Unexpected Google request: " + url.pathname);
  };
  await sendDueBookingReminders(env, "Asia/Kolkata");
  assert.deepEqual(recipients.sort(), ["guest@example.org", "owner@example.org"]);
  assert.equal(deliveredMime.find((mail) => mail.to === "guest@example.org").body.includes("Asia/Kolkata"), false);
  assert.match(deliveredMime.find((mail) => mail.to === "guest@example.org").body, /your own timezone/);
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM booking_notifications WHERE state='sent'").get().n, 2);
});

test("meeting request emails the connected owner and accepts only their sent reply", async () => {
  await seedGoogle();
  const start = fixedNow + 3 * 86400;
  let alertRaw = "";
  let messages = [];
  googleHandler = async (url, init = {}) => {
    if (url.pathname.endsWith("/messages/send")) {
      alertRaw = JSON.parse(init.body).raw;
      return Response.json({ id: "alert-1", threadId: "thread-1" });
    }
    if (url.pathname.endsWith("/messages")) return Response.json({ messages: messages.map((message) => ({ id: message.id })) });
    if (url.pathname.includes("/messages/")) return Response.json(messages.find((message) => url.pathname.endsWith("/" + message.id)));
    throw new Error("Unexpected Google request: " + url.pathname);
  };
  const requested = await post("/api/meeting-requests", {
    name: "Guest", email: "guest@example.org", notes: "Ideas", kind: "ideas", channel: "video",
    start, meetingTitle: "Discuss ideas", turnstileToken: "valid-booking",
  });
  assert.equal(requested.response.status, 201);
  assert.ok(alertRaw);
  const row = db.sqlite.prepare("SELECT id, alert_sent_at FROM meeting_requests").get();
  assert.equal(row.alert_sent_at, fixedNow);
  const reply = (id, labels, from, body) => ({
    id, labelIds: labels, internalDate: String((fixedNow + 10) * 1000),
    payload: { headers: [
      { name: "Subject", value: `Re: PING request ${row.id}` },
      { name: "From", value: from }, { name: "To", value: "owner@example.org" },
    ], mimeType: "text/plain", body: { data: Buffer.from(body).toString("base64url") } },
  });
  messages = [
    reply("forged", ["INBOX"], "owner@example.org", "APPROVE"),
    reply("spoofed-sent", ["SENT"], "attacker@example.org", "APPROVE"),
    reply("quoted", ["SENT"], "owner@example.org", "Hello\n\nAPPROVE"),
    reply("actual", ["SENT"], "owner@example.org", "APPROVE\n\nOn Monday, PING wrote:"),
  ];
  const decisions = [];
  assert.equal(await processMeetingDecisions(env, async (id, command, messageId) => decisions.push({ id, command, messageId })), 1);
  assert.deepEqual(decisions, [{ id: row.id, command: "APPROVE", messageId: "actual" }]);
});

test("meeting request can be declined by the owner and does not create a booking", async () => {
  await seedGoogle();
  const cookie = await adminCookie();
  googleHandler = async (url) => {
    if (url.pathname.endsWith("/messages/send")) return Response.json({ id: "sent-mail", threadId: "sent-thread" });
    throw new Error("Unexpected Google request: " + url.pathname);
  };
  const requested = await post("/api/meeting-requests", {
    name: "Guest", email: "guest@example.org", notes: "", kind: "ideas", channel: "video",
    start: fixedNow + 3 * 86400, turnstileToken: "valid-booking",
  });
  assert.equal(requested.response.status, 201);
  const id = db.sqlite.prepare("SELECT id FROM meeting_requests").get().id;
  const denied = await post(`/api/admin/meeting-requests/${id}/decline`, {});
  assert.equal(denied.response.status, 401);
  const declined = await post(`/api/admin/meeting-requests/${id}/decline`, {}, { headers: { Cookie: cookie } });
  assert.equal(declined.response.status, 200);
  assert.equal(db.sqlite.prepare("SELECT status FROM meeting_requests WHERE id=?").get(id).status, "declined");
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM bookings").get().n, 0);
});

test("scheduled Gmail approval books only after calendar availability and sends guest invitation", async () => {
  await seedGoogle();
  const start = fixedNow + 3 * 86400;
  let sentAlert = false;
  let invite = null;
  let reply = null;
  googleHandler = async (url, init = {}) => {
    if (url.pathname.endsWith("/messages/send")) { sentAlert = true; return Response.json({ id: "alert", threadId: "thread" }); }
    if (url.pathname.endsWith("/messages")) return Response.json({ messages: url.searchParams.get("q")?.includes("PING request") && reply ? [{ id: "owner-reply" }] : [] });
    if (url.pathname.endsWith("/messages/owner-reply")) return Response.json(reply);
    if (url.pathname.endsWith("/freeBusy")) return Response.json({ calendars: { primary: { busy: [] } } });
    if (url.pathname.endsWith("/calendars/primary/events") && init.method === "POST") {
      invite = JSON.parse(init.body); return Response.json({ id: "event-from-gmail" });
    }
    if (url.pathname.includes("/calendars/primary/events?")) return Response.json({ items: [] });
    throw new Error("Unexpected Google request: " + url.pathname);
  };
  const requested = await post("/api/meeting-requests", {
    name: "Guest", email: "guest@example.org", notes: "Ideas", kind: "ideas", channel: "video",
    start, turnstileToken: "valid-booking",
  });
  assert.equal(requested.response.status, 201);
  assert.equal(sentAlert, true);
  const id = db.sqlite.prepare("SELECT id FROM meeting_requests").get().id;
  reply = {
    id: "owner-reply", labelIds: ["SENT"], internalDate: String((fixedNow + 20) * 1000),
    payload: { headers: [
      { name: "Subject", value: `Re: PING request ${id}` },
      { name: "From", value: "owner@example.org" }, { name: "To", value: "owner@example.org" },
    ], mimeType: "text/plain", body: { data: Buffer.from("APPROVE").toString("base64url") } },
  };
  const pending = [];
  worker.scheduled({}, env, { waitUntil: (promise) => pending.push(promise) });
  await Promise.all(pending);
  assert.equal(db.sqlite.prepare("SELECT status FROM meeting_requests WHERE id=?").get(id).status, "approved");
  assert.equal(db.sqlite.prepare("SELECT decision_message_id FROM meeting_requests WHERE id=?").get(id).decision_message_id, "owner-reply");
  assert.equal(invite.attendees[0].email, "guest@example.org");
});

test("Calendar cancellation: failed deletion remains retryable and a missing event is treated as removed", async () => {
  await seedGoogle();
  let deletes = 0;
  let calendarInvite;
  googleHandler = async (url, init = {}) => {
    if (url.pathname.endsWith("/freeBusy")) return Response.json({ calendars: { primary: { busy: [] } } });
    if (url.pathname.endsWith("/calendars/primary/events") && init.method === "POST") {
      calendarInvite = { url, body: JSON.parse(init.body) };
      return Response.json({ id: "event-for-test", hangoutLink: "https://meet.google.com/test" });
    }
    if (url.pathname.endsWith("/calendars/primary/events/event-for-test") && init.method === "DELETE") {
      deletes += 1;
      if (deletes === 1) return Response.json({ error: { message: "temporary outage" } }, { status: 503 });
      return new Response(null, { status: 404 });
    }
    throw new Error("Unexpected Google request.");
  };
  const slot = await firstSlot();
  const cookie = await adminCookie();
  const inserted = await post("/api/book", {
    name: "Calendar Guest", email: "guest@example.org", notes: "Test",
    kind: "work", start: slot, channel: "video", turnstileToken: "valid-booking",
  });
  assert.equal(inserted.response.status, 200);
  assert.equal(inserted.body.calendarSync, "synced");
  assert.equal(calendarInvite.body.attendees[0].email, "guest@example.org");
  assert.equal(calendarInvite.body.conferenceData.createRequest.conferenceSolutionKey.type, "hangoutsMeet");
  assert.match(calendarInvite.body.description, /Meeting between Calendar Guest and/);
  assert.match(calendarInvite.body.description, /Reschedule or cancel: https:\/\/ping\.test\/manage#/);
  assert.equal(calendarInvite.url.searchParams.get("sendUpdates"), "all");
  assert.equal(calendarInvite.url.searchParams.get("conferenceDataVersion"), "1");
  const booking = db.sqlite.prepare("SELECT calendar_event_id FROM bookings WHERE id=?").get(inserted.body.id);
  assert.equal(booking.calendar_event_id, "event-for-test");
  const cancel = await post("/api/cancel", { id: inserted.body.id, token: inserted.body.token });
  assert.equal(cancel.body.calendarSync, "failed");
  assert.equal(db.sqlite.prepare("SELECT calendar_sync_status FROM bookings WHERE id=?").get(inserted.body.id).calendar_sync_status, "failed");

  const retried = await post("/api/admin/bookings/" + inserted.body.id + "/calendar-sync", {}, { headers: { Cookie: cookie } });
  assert.equal(retried.response.status, 200);
  assert.equal(retried.body.status, "removed");
  assert.equal(db.sqlite.prepare("SELECT calendar_sync_status FROM bookings WHERE id=?").get(inserted.body.id).calendar_sync_status, "removed");
  assert.equal(deletes, 2);
});

test("Scheduled mail sync: advances a 20-message cursor and records a thread reply", async () => {
  await seedGoogle("owner@example.org", { cursor: "page-2" });
  const summary = await seal(env, { from: "owner@example.org", to: "person@example.org", subject: "Already sent", snippet: "" });
  await db.prepare(
    "INSERT INTO outreach_emails (id, gmail_message_id, thread_id, sent_at, source, summary_ciphertext, send_state, created) "
    + "VALUES ('ping-record-id-1234567890', 'gmail-existing', 'thread-existing', ?, 'ping', ?, 'sent', ?)",
  ).bind(fixedNow - 1000, summary, fixedNow - 1000).run();
  let listUrl = "";
  googleHandler = async (url) => {
    if (url.pathname.endsWith("/users/me/messages")) {
      listUrl = url.href;
      return Response.json({ messages: [{ id: "gmail-existing", threadId: "thread-existing" }], nextPageToken: "page-3" });
    }
    if (url.pathname.endsWith("/users/me/messages/gmail-existing")) {
      return Response.json({ id: "gmail-existing", threadId: "thread-existing", internalDate: String((fixedNow - 1000) * 1000), payload: { headers: [] } });
    }
    if (url.pathname.endsWith("/users/me/threads/thread-existing")) {
      return Response.json({ messages: [
        { labelIds: ["SENT"], internalDate: String((fixedNow - 1000) * 1000) },
        { labelIds: ["INBOX"], internalDate: String((fixedNow + 10) * 1000) },
      ] });
    }
    throw new Error("Unexpected Google request.");
  };
  const result = await syncRecentSentMail(env);
  assert.deepEqual(result, { checked: 1, imported: 0 });
  assert.match(listUrl, /pageToken=page-2/);
  assert.equal(db.sqlite.prepare("SELECT replied_at FROM outreach_emails WHERE id='ping-record-id-1234567890'").get().replied_at, fixedNow + 10);
  assert.equal(db.sqlite.prepare("SELECT recent_sync_cursor FROM google_accounts WHERE id=1").get().recent_sync_cursor, "page-3");
});
