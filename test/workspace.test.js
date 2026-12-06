import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test, { afterEach, beforeEach } from "node:test";
import worker from "../src/index.js";
import { seal } from "../src/google-crypto.js";

const PASSWORD = "workspace-test-password-".padEnd(40, "x");
const now = Math.floor(Date.now() / 1000);
const realFetch = globalThis.fetch;
let sqlite;
let env;
let cookie;

beforeEach(async () => {
  sqlite = new DatabaseSync(":memory:");
  for (const name of ["0001_init", "0002_outreach", "0003_sync_cursor", "0004_workspace", "0005_scheduling_defaults", "0006_experiments", "0007_booking_notifications", "0008_guest_booking_details", "0009_tracked_gmail_drafts", "0010_mail_sync_lock", "0011_meeting_requests", "0012_gmail_meeting_decisions"]) {
    sqlite.exec(readFileSync(new URL(`../migrations/${name}.sql`, import.meta.url), "utf8"));
  }
  env = {
    APP_ENV: "production", PING_ADMIN_PASSWORD: PASSWORD, PING_DATA_ENCRYPTION_KEY: "cd".repeat(32),
    DB: { prepare(sql) {
      const statement = (values = []) => ({
        first: async () => sqlite.prepare(sql).get(...values) ?? null,
        all: async () => ({ results: sqlite.prepare(sql).all(...values) }),
        run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...values).changes) } }),
      });
      return { ...statement(), bind: (...values) => statement(values) };
    } },
  };
  for (const binding of ["READ_LIMITER", "WRITE_LIMITER", "AUTH_LIMITER", "ADMIN_LIMITER", "EMAIL_LIMITER"]) {
    env[binding] = { limit: async () => ({ success: true }) };
  }
  globalThis.fetch = async () => { throw new Error("Workspace actions must not send network requests."); };
  const login = await call("/api/auth/login", { password: PASSWORD }, { authenticated: false });
  cookie = login.response.headers.get("Set-Cookie").split(";")[0];
});

afterEach(() => {
  sqlite.close();
  globalThis.fetch = realFetch;
});

async function call(path, body, { authenticated = true, origin = "https://ping.test" } = {}) {
  const headers = new Headers();
  if (authenticated && cookie) headers.set("Cookie", cookie);
  if (body !== undefined) {
    headers.set("Content-Type", "application/json");
    if (origin !== null) headers.set("Origin", origin);
  }
  const response = await worker.fetch(new Request("https://ping.test" + path, {
    method: body === undefined ? "GET" : "POST", headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env);
  return { response, body: await response.json() };
}

const contactInput = { name: "Alex Example", email: "alex@example.org", company: "Example studio", context: "Discussed a role on Monday.", status: "active", followUpAt: now - 60 };

test("workspace APIs require an admin session and same-origin writes", async () => {
  for (const path of ["/api/admin/contacts", "/api/admin/drafts", "/api/admin/workspace/export"]) {
    assert.equal((await call(path, undefined, { authenticated: false })).response.status, 401);
  }
  for (const path of ["/api/admin/contacts", "/api/admin/contacts/delete", "/api/admin/contacts/archive", "/api/admin/drafts", "/api/admin/drafts/delete"]) {
    assert.equal((await call(path, {}, { authenticated: false })).response.status, 401);
    assert.equal((await call(path, {}, { origin: "https://other.test" })).response.status, 403);
  }
});

test("contacts persist encrypted details, update follow-ups, and delete explicitly", async () => {
  const saved = await call("/api/admin/contacts", contactInput);
  assert.equal(saved.response.status, 200);
  const id = saved.body.contact.id;
  const row = sqlite.prepare("SELECT * FROM workspace_contacts WHERE id = ?").get(id);
  assert.equal(JSON.stringify(row).includes(contactInput.email), false);
  assert.equal(JSON.stringify(row).includes(contactInput.context), false);
  assert.match(row.email_hash, /^[a-f0-9]{64}$/);
  const listed = await call("/api/admin/contacts");
  assert.equal(listed.body.contacts[0].context, contactInput.context);
  const changed = await call("/api/admin/contacts", { ...contactInput, id, status: "replied", followUpAt: now + 86400 });
  assert.equal(changed.body.contact.status, "replied");
  assert.equal(changed.body.contact.followUpAt, now + 86400);
  assert.equal((await call("/api/admin/contacts/archive", { id })).response.status, 200);
  const archived = await call("/api/admin/contacts");
  assert.equal(archived.body.contacts[0].status, "closed");
  assert.equal(archived.body.contacts[0].followUpAt, null);
  assert.equal((await call("/api/admin/contacts/delete", { id })).response.status, 200);
  assert.deepEqual((await call("/api/admin/contacts")).body.contacts, []);
});

test("capturing an existing email preserves the person's context and stage", async () => {
  const original = await call("/api/admin/contacts", { ...contactInput, status: "replied" });
  const repeated = await call("/api/admin/contacts", { email: "ALEX@EXAMPLE.ORG" });
  assert.equal(repeated.body.existing, true);
  assert.equal(repeated.body.contact.id, original.body.contact.id);
  assert.equal(repeated.body.contact.context, contactInput.context);
  assert.equal(repeated.body.contact.status, "replied");
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM workspace_contacts").get().count, 1);
});

test("contacts reject invalid email, stage, dates, ids, and oversized content", async () => {
  for (const invalid of [
    { email: "one@example.org,two@example.org" }, { email: "alex@example.org\r\nBcc: victim@example.org" },
    { status: "sent" }, { followUpAt: "tomorrow" }, { followUpAt: -1 }, { id: "" }, { context: "x".repeat(3001) },
  ]) {
    assert.equal((await call("/api/admin/contacts", { ...contactInput, ...invalid })).response.status, 400);
  }
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM workspace_contacts").get().count, 0);
});

test("unfinished drafts persist encrypted, can be revised, and can be deleted", async () => {
  const saved = await call("/api/admin/drafts", { body: "A private note I have not finished." });
  assert.equal(saved.response.status, 200);
  assert.equal(saved.body.draft.to, "");
  const id = saved.body.draft.id;
  const row = sqlite.prepare("SELECT * FROM workspace_drafts WHERE id = ?").get(id);
  assert.equal(row.content_ciphertext.includes("private note"), false);
  const updated = await call("/api/admin/drafts", { id, to: "alex@example.org", subject: "A question", body: "Would Tuesday work?" });
  assert.equal(updated.body.draft.to, "alex@example.org");
  assert.equal((await call("/api/admin/drafts")).body.drafts[0].body, "Would Tuesday work?");
  assert.equal((await call("/api/admin/drafts/delete", { id })).response.status, 200);
  assert.deepEqual((await call("/api/admin/drafts")).body.drafts, []);
});

test("A/B tests persist encrypted hypotheses, assign draft variants, and expose directional results", async () => {
  const started = await call("/api/admin/experiments", { name: "Opening line", hypothesis: "A specific opening gets more replies." });
  assert.equal(started.response.status, 200);
  const draft = await call("/api/admin/drafts", {
    to: contactInput.email, subject: "A version", body: "A short note.",
    experimentId: started.body.id, experimentVariant: "B",
  });
  assert.equal(draft.response.status, 200);
  assert.equal(draft.body.draft.experimentVariant, "B");
  assert.equal((await call("/api/admin/experiments")).body.experiments[0].variants.B.sent, 0);
  const raw = sqlite.prepare("SELECT details_ciphertext FROM outreach_experiments WHERE id = ?").get(started.body.id);
  assert.equal(JSON.stringify(raw).includes(started.body.hypothesis), false);
  const complete = await call("/api/admin/experiments/complete", { id: started.body.id });
  assert.equal(complete.body.status, "complete");
  assert.equal((await call("/api/admin/drafts", { to: contactInput.email, subject: "Late", body: "Later", experimentId: started.body.id, experimentVariant: "A" })).response.status, 409);
});

test("draft validation rejects header injection, empty content, and missing record updates", async () => {
  for (const body of [{}, { to: "bad" }, { subject: "Hello\nBcc: x" }, { body: "x".repeat(12001) }]) {
    assert.equal((await call("/api/admin/drafts", body)).response.status, 400);
  }
  assert.equal((await call("/api/admin/drafts", { id: "does-not-exist-123456", subject: "Hello" })).response.status, 404);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM workspace_drafts").get().count, 0);
});

test("workspace summary and export include due follow-ups and personal drafts", async () => {
  await call("/api/admin/contacts", contactInput);
  await call("/api/admin/drafts", { subject: "An unfinished hello" });
  const dashboard = await call("/api/admin/dashboard");
  assert.equal(dashboard.response.status, 200);
  assert.deepEqual(dashboard.body.outreachSummary, { contacts: 1, active: 1, replied: 0, closed: 0, followUpsDue: 1, drafts: 1 });
  const exported = await call("/api/admin/workspace/export");
  assert.equal(exported.body.formatVersion, 1);
  assert.equal(exported.body.contacts[0].email, contactInput.email);
  assert.equal(exported.body.drafts[0].subject, "An unfinished hello");
  assert.match(exported.response.headers.get("Cache-Control"), /no-store/);
  const publicInfo = await call("/api/info", undefined, { authenticated: false });
  assert.equal(JSON.stringify(publicInfo.body).includes(contactInput.email), false);
});

test("workspace writes fail closed when encryption has not been configured", async () => {
  delete env.PING_DATA_ENCRYPTION_KEY;
  assert.equal((await call("/api/admin/contacts", contactInput)).response.status, 503);
  assert.equal((await call("/api/admin/drafts", { subject: "Hello" })).response.status, 503);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM workspace_contacts").get().count, 0);
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM workspace_drafts").get().count, 0);
});

test("Google disconnect keeps personal contacts and drafts", async () => {
  await call("/api/admin/contacts", contactInput);
  await call("/api/admin/drafts", { subject: "My future outreach" });
  const ciphertext = await seal(env, { accessToken: "test-access", refreshToken: "test-refresh" });
  sqlite.prepare("INSERT INTO google_accounts (id, email, token_ciphertext, token_expires, connected_at) VALUES (1, ?, ?, ?, ?)")
    .run("owner@example.org", ciphertext, now + 3600, now);
  globalThis.fetch = async () => new Response(null, { status: 200 });
  assert.equal((await call("/api/admin/google/disconnect", {})).response.status, 200);
  assert.equal((await call("/api/admin/contacts")).body.contacts.length, 1);
  assert.equal((await call("/api/admin/drafts")).body.drafts.length, 1);
});

test("workspace caps prevent unbounded record creation", async () => {
  const insertContact = sqlite.prepare("INSERT INTO workspace_contacts (id, email_hash, details_ciphertext, created, updated) VALUES (?, ?, 'test', ?, ?)");
  for (let i = 0; i < 500; i += 1) insertContact.run("contact-" + i, "hash-" + i, now, now);
  assert.equal((await call("/api/admin/contacts", contactInput)).response.status, 409);
  const insertDraft = sqlite.prepare("INSERT INTO workspace_drafts (id, content_ciphertext, created, updated) VALUES (?, 'test', ?, ?)");
  for (let i = 0; i < 100; i += 1) insertDraft.run("draft-" + i, now, now);
  assert.equal((await call("/api/admin/drafts", { subject: "One too many" })).response.status, 409);
});
