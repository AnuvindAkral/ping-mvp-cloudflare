import {
  accountRow,
  b64url,
  fail,
  fromB64url,
  hashRecipient,
  googleJson,
  hex,
  randomBytes,
  randomId,
  seal,
  sha256,
  unseal,
} from "./google-crypto.js";
import { validateExperimentTag } from "./experiments.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const GMAIL_API = "https://gmail.googleapis.com/gmail/v1";
const MAX_MIME_PARTS = 128;
const MAX_MIME_DEPTH = 24;
const MAX_ENCODED_BODY_CHARS = 1_400_000;

function headerValue(headers, name) {
  const item = (headers || []).find((header) => typeof header.name === "string" && header.name.toLowerCase() === name.toLowerCase());
  return typeof item?.value === "string" ? item.value.slice(0, 2000) : "";
}

function decodeMessageData(value) {
  const bytes = fromB64url(value);
  if (!bytes) return "";
  try {
    return decoder.decode(bytes);
  } catch {
    return "";
  }
}

export function plainTextFromPayload(payload) {
  const plain = [];
  const html = [];
  const stack = [{ part: payload, depth: 1 }];
  let visited = 0;
  while (stack.length && visited < MAX_MIME_PARTS) {
    const { part, depth } = stack.pop();
    if (!part || typeof part !== "object" || Array.isArray(part)) continue;
    visited += 1;
    const type = typeof part.mimeType === "string" ? part.mimeType.toLowerCase() : "";
    const encoded = typeof part.body?.data === "string" && part.body.data.length <= MAX_ENCODED_BODY_CHARS
      ? part.body.data
      : "";
    const data = encoded ? decodeMessageData(encoded) : "";
    if (data && type === "text/plain") plain.push(data);
    else if (data && type === "text/html") html.push(data);
    if (depth < MAX_MIME_DEPTH && Array.isArray(part.parts)) {
      const remaining = MAX_MIME_PARTS - visited - stack.length;
      const count = Math.min(part.parts.length, Math.max(0, remaining));
      for (let index = count - 1; index >= 0; index -= 1) {
        stack.push({ part: part.parts[index], depth: depth + 1 });
      }
    }
  }
  if (plain.length) return plain.join("\n").slice(0, 30000);
  if (!html.length) return "";
  return html.join("\n")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p\s*>/gi, "\n\n")
    .replace(/<\/div\s*>/gi, "\n")
    .replace(/<[^>]*>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, 30000);
}

async function fetchGmailMessage(env, id, format = "metadata") {
  const params = new URLSearchParams({ format });
  if (format === "metadata") {
    for (const name of ["From", "To", "Subject", "Date"]) params.append("metadataHeaders", name);
  }
  return googleJson(env, GMAIL_API, "/users/me/messages/" + encodeURIComponent(id) + "?" + params.toString());
}

async function fetchGmailThread(env, threadId) {
  const params = new URLSearchParams({ format: "metadata" });
  params.append("metadataHeaders", "From");
  params.append("metadataHeaders", "Date");
  return googleJson(env, GMAIL_API, "/users/me/threads/" + encodeURIComponent(threadId) + "?" + params.toString());
}

function replyTimestamp(thread, sentAt) {
  const replies = (thread.messages || []).filter((message) =>
    Array.isArray(message.labelIds)
      && !message.labelIds.includes("SENT")
      && Number(message.internalDate || 0) / 1000 > sentAt,
  );
  if (!replies.length) return null;
  const times = replies.map((message) => Math.floor(Number(message.internalDate || 0) / 1000)).filter(Number.isFinite);
  return times.length ? Math.min(...times) : null;
}

async function threadReplyAt(env, threadId, sentAt) {
  try {
    return replyTimestamp(await fetchGmailThread(env, threadId), sentAt);
  } catch {
    return null;
  }
}

async function storeGmailMessage(env, message, source = "gmail", repliedAt = null) {
  const headers = message.payload?.headers || [];
  const subject = headerValue(headers, "Subject");
  if (/^(?:Re:\s*)?PING request [a-f0-9]{24}$/i.test(subject.trim()) || /^PING could not book [a-f0-9]{24}$/i.test(subject.trim()) || subject === "About your meeting request" || subject === "Reminder: your PING meeting") return false;
  const sentAt = Math.floor(Number(message.internalDate || 0) / 1000);
  if (!message.id || !message.threadId || !Number.isSafeInteger(sentAt) || sentAt <= 0) return false;
  const summaryCiphertext = await seal(env, {
    from: headerValue(headers, "From"),
    to: headerValue(headers, "To"),
    subject: headerValue(headers, "Subject") || "(no subject)",
    snippet: typeof message.snippet === "string" ? message.snippet.slice(0, 500) : "",
  });
  const sql = "INSERT INTO outreach_emails "
    + "(id, gmail_message_id, thread_id, sent_at, source, summary_ciphertext, tracking_token_hash, opened_at, replied_at, send_state, created) "
    + "VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, 'sent', ?) "
    + "ON CONFLICT(gmail_message_id) DO UPDATE SET thread_id = excluded.thread_id, "
    + "sent_at = excluded.sent_at, summary_ciphertext = excluded.summary_ciphertext, "
    + "replied_at = COALESCE(outreach_emails.replied_at, excluded.replied_at), "
    + "source = CASE WHEN outreach_emails.source = 'ping' THEN 'ping' ELSE excluded.source END";
  await env.DB.prepare(sql).bind(
    randomId(),
    message.id,
    message.threadId,
    sentAt,
    source,
    summaryCiphertext,
    repliedAt,
    Math.floor(Date.now() / 1000),
  ).run();
  return true;
}

export async function syncSentPage(env, pageToken = "") {
  if (typeof pageToken !== "string" || pageToken.length > 2048) fail(400, "Invalid mail cursor.");
  const params = new URLSearchParams({ q: "in:sent", maxResults: "10" });
  if (pageToken) params.set("pageToken", pageToken);
  const page = await googleJson(env, GMAIL_API, "/users/me/messages?" + params.toString());
  let imported = 0;
  for (const item of (Array.isArray(page.messages) ? page.messages : []).slice(0, 10)) {
    if (!item || typeof item.id !== "string" || typeof item.threadId !== "string") continue;
    const exists = await env.DB.prepare("SELECT id FROM outreach_emails WHERE gmail_message_id = ?").bind(item.id).first();
    if (exists) continue;
    const message = await fetchGmailMessage(env, item.id, "metadata");
    const sentAt = Math.floor(Number(message.internalDate || 0) / 1000);
    const repliedAt = await threadReplyAt(env, message.threadId, sentAt);
    if (await storeGmailMessage(env, message, "gmail", repliedAt)) imported += 1;
  }
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare("UPDATE google_accounts SET last_synced = ? WHERE id = 1").bind(now).run();
  return {
    imported,
    nextPageToken: typeof page.nextPageToken === "string" ? page.nextPageToken : null,
    lastSynced: now,
  };
}

export async function listSentMail(db, env, limit = 100) {
  const safeLimit = Math.max(1, Math.min(Number.isInteger(limit) ? limit : 100, 100));
  const rows = await db.prepare(
    "SELECT id, thread_id, sent_at, source, summary_ciphertext, tracking_token_hash, opened_at, replied_at, experiment_id, experiment_variant "
    + "FROM outreach_emails WHERE send_state = 'sent' ORDER BY sent_at DESC, id DESC LIMIT ?",
  ).bind(safeLimit).all();
  const emails = [];
  for (const row of rows.results || []) {
    const summary = await unseal(env, row.summary_ciphertext);
    emails.push({
      id: row.id,
      threadId: row.thread_id,
      sentAt: row.sent_at,
      source: row.source,
      to: summary.to || "",
      from: summary.from || "",
      subject: summary.subject || "(no subject)",
      snippet: summary.snippet || "",
      tracked: Boolean(row.tracking_token_hash),
      openedAt: row.opened_at || null,
      repliedAt: row.replied_at || null,
      experimentId: row.experiment_id || null,
      experimentVariant: row.experiment_variant || null,
    });
  }
  return emails;
}

export async function emailSummary(db) {
  const row = await db.prepare(
    "SELECT COUNT(*) AS sent, SUM(CASE WHEN tracking_token_hash IS NOT NULL THEN 1 ELSE 0 END) AS tracked, "
    + "SUM(CASE WHEN opened_at IS NOT NULL THEN 1 ELSE 0 END) AS opened FROM outreach_emails WHERE send_state = 'sent'",
  ).first();
  return { sent: Number(row?.sent || 0), tracked: Number(row?.tracked || 0), opened: Number(row?.opened || 0) };
}

export async function exportSentMailPage(env, cursor = "") {
  let boundary = null;
  if (cursor) {
    if (typeof cursor !== "string" || cursor.length > 256) fail(400, "Invalid export cursor.");
    const bytes = fromB64url(cursor);
    if (!bytes) fail(400, "Invalid export cursor.");
    const value = decoder.decode(bytes);
    const split = value.indexOf("\n");
    const sentAt = Number(value.slice(0, split));
    const id = value.slice(split + 1);
    if (split < 1 || !Number.isSafeInteger(sentAt) || sentAt <= 0 || !/^[A-Za-z0-9_-]{16,80}$/.test(id)) fail(400, "Invalid export cursor.");
    boundary = { sentAt, id };
  }
  const query = boundary
    ? "SELECT id, gmail_message_id, thread_id, sent_at, source, summary_ciphertext, tracking_token_hash, opened_at, replied_at "
      + "FROM outreach_emails WHERE send_state = 'sent' AND (sent_at < ? OR (sent_at = ? AND id < ?)) ORDER BY sent_at DESC, id DESC LIMIT 21"
    : "SELECT id, gmail_message_id, thread_id, sent_at, source, summary_ciphertext, tracking_token_hash, opened_at, replied_at "
      + "FROM outreach_emails WHERE send_state = 'sent' ORDER BY sent_at DESC, id DESC LIMIT 21";
  const rows = boundary
    ? await env.DB.prepare(query).bind(boundary.sentAt, boundary.sentAt, boundary.id).all()
    : await env.DB.prepare(query).all();
  const page = (rows.results || []).slice(0, 20);
  const emails = [];
  for (const row of page) {
    const summary = await unseal(env, row.summary_ciphertext);
    let content = summary.body || "";
    let contentType = content ? "full" : "preview";
    if (!content && row.gmail_message_id) {
      try {
        content = plainTextFromPayload((await fetchGmailMessage(env, row.gmail_message_id, "full")).payload).slice(0, 30000);
        if (content) contentType = "full";
      } catch { /* Keep the saved preview if Gmail is temporarily unavailable. */ }
    }
    emails.push({
      sentAt: row.sent_at,
      to: summary.to || "",
      from: summary.from || "",
      subject: summary.subject || "(no subject)",
      content: content || summary.snippet || "",
      contentType,
      tracked: Boolean(row.tracking_token_hash),
      openedAt: row.opened_at || null,
      repliedAt: row.replied_at || null,
    });
  }
  const last = page[page.length - 1];
  const nextCursor = rows.results?.length > 20 && last
    ? b64url(encoder.encode(String(last.sent_at) + "\n" + last.id))
    : null;
  return { emails, nextCursor, stats: await emailSummary(env.DB) };
}

export async function listPendingSends(db, env) {
  const rows = await db.prepare(
    "SELECT id, summary_ciphertext, created FROM outreach_emails "
    + "WHERE send_state = 'sending' ORDER BY created DESC LIMIT 20",
  ).all();
  const pending = [];
  for (const row of rows.results || []) {
    const summary = await unseal(env, row.summary_ciphertext);
    pending.push({
      id: row.id,
      to: summary.to || "",
      subject: summary.subject || "(no subject)",
      created: row.created,
    });
  }
  return pending;
}

export async function sentMailDetail(env, id) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{16,80}$/.test(id)) fail(400, "Invalid email.");
  const row = await env.DB.prepare(
    "SELECT id, gmail_message_id, sent_at, source, summary_ciphertext, tracking_token_hash, opened_at, replied_at "
    + "FROM outreach_emails WHERE id = ? AND send_state = 'sent'",
  ).bind(id).first();
  if (!row) fail(404, "Email not found.");
  const summary = await unseal(env, row.summary_ciphertext);
  const message = await fetchGmailMessage(env, row.gmail_message_id, "full");
  return {
    id: row.id,
    sentAt: row.sent_at,
    source: row.source,
    to: summary.to || "",
    from: summary.from || "",
    subject: summary.subject || "(no subject)",
    body: plainTextFromPayload(message.payload),
    tracked: Boolean(row.tracking_token_hash),
    openedAt: row.opened_at || null,
    repliedAt: row.replied_at || null,
  };
}

function htmlEscape(value) {
  return value.replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

function base64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64Lines(value) {
  const encoded = base64(encoder.encode(value));
  return encoded.match(/.{1,76}/g)?.join("\r\n") || "";
}

function encodeMimeText(value) {
  return "=?UTF-8?B?" + base64(encoder.encode(value)) + "?=";
}

function buildMimeMessage({ id, host, from, to, subject, body, openUrl, unsubscribeUrl }) {
  const boundary = "ping_" + b64url(randomBytes(18));
  const safeSubject = /^[\x20-\x7e]*$/.test(subject) ? subject : encodeMimeText(subject);
  const textBody = body + "\n\nIf you do not want another email from me, unsubscribe here: " + unsubscribeUrl;
  const htmlBody = "<div style=\"font-family:Arial,sans-serif;white-space:pre-wrap\">" + htmlEscape(body) + "</div>"
    + "<p style=\"font:12px Arial,sans-serif;color:#66716b\">If you do not want another email from me, "
    + "<a href=\"" + unsubscribeUrl + "\">unsubscribe</a>.</p>"
    + "<img src=\"" + openUrl + "\" width=\"1\" height=\"1\" alt=\"\" style=\"display:none!important\" />";
  return [
    "From: " + from,
    "To: " + to,
    "Subject: " + safeSubject,
    "Date: " + new Date().toUTCString(),
    "Message-ID: <" + id + "@" + host + ">",
    "List-Unsubscribe: <" + unsubscribeUrl + ">",
    "List-Unsubscribe-Post: List-Unsubscribe=One-Click",
    "MIME-Version: 1.0",
    "Content-Type: multipart/alternative; boundary=\"" + boundary + "\"",
    "",
    "--" + boundary,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(textBody),
    "--" + boundary,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(htmlBody),
    "--" + boundary + "--",
    "",
  ].join("\r\n");
}

function validEmail(value) {
  return typeof value === "string"
    && value.length <= 254
    && /^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(value);
}

async function createTrackedGmailDraft(env, body, request) {
  if (!validEmail(body.to)) fail(400, "Enter one valid recipient email.");
  if (typeof body.subject !== "string" || !body.subject.trim() || body.subject.length > 220 || /[\r\n]/.test(body.subject)) fail(400, "Enter a valid subject.");
  if (typeof body.body !== "string" || !body.body.trim() || body.body.length > 12000) fail(400, "Enter a message under 12,000 characters.");
  const account = await accountRow(env.DB);
  if (!account) fail(409, "Connect Google first.");
  const origin = request?.url;
  let publicUrl;
  try { publicUrl = new URL(origin); } catch { fail(503, "Tracked Gmail drafts need PING’s public HTTPS address. Deploy PING before creating one."); }
  if (publicUrl.protocol !== "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(publicUrl.hostname)) {
    fail(503, "Tracked Gmail drafts need PING’s public HTTPS address. Deploy PING before creating one.");
  }
  const id = randomId();
  const token = b64url(randomBytes(32));
  const tokenHash = hex(await sha256(token));
  const openUrl = new URL("/api/track/open/" + id, publicUrl);
  openUrl.searchParams.set("t", token);
  const boundary = "ping_" + b64url(randomBytes(18));
  const safeSubject = /^[\x20-\x7e]*$/.test(body.subject) ? body.subject : encodeMimeText(body.subject);
  const htmlBody = "<div style=\"font-family:Arial,sans-serif;white-space:pre-wrap\">" + htmlEscape(body.body) + "</div>"
    + "<img src=\"" + htmlEscape(openUrl.toString()) + "\" width=\"1\" height=\"1\" alt=\"\" style=\"display:none!important\">";
  const mime = [
    "To: " + body.to.trim(),
    "Subject: " + safeSubject,
    "MIME-Version: 1.0",
    "Content-Type: multipart/alternative; boundary=\"" + boundary + "\"",
    "",
    "--" + boundary,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(body.body),
    "--" + boundary,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    base64Lines(htmlBody),
    "--" + boundary + "--",
    "",
  ].join("\r\n");
  const draft = await googleJson(env, GMAIL_API, "/users/me/drafts", { method: "POST", body: JSON.stringify({ message: { raw: b64url(encoder.encode(mime)) } }) });
  if (typeof draft.id !== "string") fail(502, "Google did not confirm draft creation. Check Gmail Drafts before retrying.");
  const now = Math.floor(Date.now() / 1000);
  const summaryCiphertext = await seal(env, {
    from: account.email,
    to: body.to.trim().toLowerCase(),
    subject: body.subject.trim(),
    snippet: body.body.trim().slice(0, 500),
    body: body.body.trim(),
  });
  try {
    await env.DB.prepare(
      "INSERT INTO tracked_gmail_drafts (id, gmail_draft_id, tracking_token_hash, summary_ciphertext, created) VALUES (?, ?, ?, ?, ?)",
    ).bind(id, draft.id, tokenHash, summaryCiphertext, now).run();
  } catch {
    fail(503, "Gmail created the draft, but PING could not register its tracking record. Do not send it as tracked; delete it or create a new draft after fixing the database.");
  }
  return { id: draft.id, status: "drafted", tracked: true };
}

export async function createGmailDraft(env, body, request) {
  return createTrackedGmailDraft(env, body, request);
}

export async function createGmailDraftBatch(env, body, request) {
  if (!Array.isArray(body.drafts) || body.drafts.length < 1 || body.drafts.length > 30) {
    fail(400, "Prepare between 1 and 30 Gmail drafts at a time.");
  }
  const created = [];
  const failed = [];
  for (const [index, draft] of body.drafts.entries()) {
    try {
      const result = await createTrackedGmailDraft(env, draft, request);
      created.push({ to: draft.to, id: result.id });
    } catch (error) {
      failed.push({ to: typeof draft?.to === "string" ? draft.to : "", message: error?.message || "Draft could not be created." });
      if (error?.status >= 500) break;
    }
    if (index < body.drafts.length - 1 && failed.length) break;
  }
  return { created, failed, tracked: true };
}

function trackedMarker(payload) {
  const stack = [{ part: payload, depth: 1 }];
  let visited = 0;
  while (stack.length && visited < MAX_MIME_PARTS) {
    const { part, depth } = stack.pop();
    if (!part || typeof part !== "object" || Array.isArray(part)) continue;
    visited += 1;
    const encoded = typeof part.body?.data === "string" && part.body.data.length <= MAX_ENCODED_BODY_CHARS ? part.body.data : "";
    const data = encoded ? decodeMessageData(encoded) : "";
    const match = /\/api\/track\/open\/([A-Za-z0-9_-]{16,80})\?t=([A-Za-z0-9_-]{32,100})/.exec(data);
    if (match) return { id: match[1], token: match[2] };
    if (depth < MAX_MIME_DEPTH && Array.isArray(part.parts)) {
      const remaining = MAX_MIME_PARTS - visited - stack.length;
      const count = Math.min(part.parts.length, Math.max(0, remaining));
      for (let index = count - 1; index >= 0; index -= 1) stack.push({ part: part.parts[index], depth: depth + 1 });
    }
  }
  return null;
}

async function matchTrackedDraft(env, payload) {
  const marker = trackedMarker(payload);
  if (!marker) return null;
  const draft = await env.DB.prepare(
    "SELECT id, tracking_token_hash, summary_ciphertext FROM tracked_gmail_drafts WHERE id = ?",
  ).bind(marker.id).first();
  if (!draft || hex(await sha256(marker.token)) !== draft.tracking_token_hash) return null;
  return draft;
}

export async function sendTrackedEmail(request, env, body) {
  if (/\{\{[^}]+\}\}/.test(String(body.subject || "") + String(body.body || ""))) fail(400, "Replace all template fields before sending.");
  if (!validEmail(body.to)) fail(400, "Enter one valid recipient email.");
  if (typeof body.subject !== "string" || !body.subject.trim() || body.subject.length > 220 || /[\r\n]/.test(body.subject)) {
    fail(400, "Enter a subject under 220 characters.");
  }
  if (typeof body.body !== "string" || !body.body.trim() || body.body.length > 12000) {
    fail(400, "Write a message under 12,000 characters.");
  }
  const account = await accountRow(env.DB);
  if (!account) fail(409, "Connect Gmail before sending.");
  const experiment = await validateExperimentTag(env, body.experimentId, body.experimentVariant);
  const normalized = body.to.trim().toLowerCase();
  const recipientHash = hex(await hashRecipient(env, normalized));
  const suppressed = await env.DB.prepare("SELECT 1 AS found FROM email_suppressions WHERE email_hash = ?")
    .bind(recipientHash).first();
  if (suppressed) fail(409, "This address is on your do-not-contact list.");
  const url = new URL(request.url);
  if (url.protocol !== "https:" || ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    fail(400, "Send from your public HTTPS PING address so recipients can open tracking and unsubscribe links.");
  }

  const id = randomId();
  const trackingToken = b64url(randomBytes(32));
  const unsubscribeToken = b64url(randomBytes(32));
  const trackingHash = hex(await sha256(trackingToken));
  const unsubscribeHash = hex(await sha256(unsubscribeToken));
  const now = Math.floor(Date.now() / 1000);
  const summaryCiphertext = await seal(env, {
    from: account.email,
    to: normalized,
    subject: body.subject.trim(),
    snippet: body.body.trim().slice(0, 500),
    body: body.body.trim(),
  });
  await env.DB.prepare(
    "INSERT INTO outreach_emails (id, gmail_message_id, thread_id, sent_at, source, summary_ciphertext, "
    + "tracking_token_hash, opened_at, replied_at, send_state, created, experiment_id, experiment_variant) "
    + "VALUES (?, ?, ?, ?, 'ping', ?, ?, NULL, NULL, 'sending', ?, ?, ?)",
  ).bind(id, "pending-" + id, id, now, summaryCiphertext, trackingHash, now, experiment.id, experiment.variant).run();
  await env.DB.prepare(
    "INSERT INTO unsubscribe_tokens (token_hash, email_hash, created, used) VALUES (?, ?, ?, 0)",
  ).bind(unsubscribeHash, recipientHash, now).run();

  const openUrl = url.origin + "/api/track/open/" + id + "?t=" + trackingToken;
  const unsubscribeUrl = url.origin + "/unsubscribe/" + unsubscribeToken;
  const mime = buildMimeMessage({
    id,
    host: url.host,
    from: account.email,
    to: normalized,
    subject: body.subject.trim(),
    body: body.body.trim(),
    openUrl,
    unsubscribeUrl,
  });
  const raw = b64url(encoder.encode(mime));
  let gmailAccepted = false;
  try {
    const sent = await googleJson(env, GMAIL_API, "/users/me/messages/send", {
      method: "POST",
      body: JSON.stringify({ raw }),
    });
    if (typeof sent.id !== "string" || typeof sent.threadId !== "string") {
      fail(502, "Google did not confirm that the email was sent.");
    }
    gmailAccepted = true;
    const finalSummary = await seal(env, {
      from: account.email,
      to: normalized,
      subject: body.subject.trim(),
      snippet: body.body.trim().slice(0, 500),
      body: body.body.trim(),
    });
    await env.DB.prepare(
      "UPDATE outreach_emails SET gmail_message_id = ?, thread_id = ?, summary_ciphertext = ?, sent_at = ?, send_state = 'sent' "
      + "WHERE id = ? AND send_state = 'sending'",
    ).bind(sent.id, sent.threadId, finalSummary, now, id).run();
    return { id, to: normalized, subject: body.subject.trim(), sentAt: now, tracked: true };
  } catch (error) {
    if (gmailAccepted || error?.status >= 500) {
      fail(503, "Gmail could not confirm the result. Check the Sent folder before trying again.");
    }
    await env.DB.prepare("UPDATE outreach_emails SET send_state = 'failed' WHERE id = ? AND send_state = 'sending'")
      .bind(id).run();
    if (error?.status) throw error;
    fail(502, "Gmail could not send this email. Check the connection and try again.");
  }
}

export async function recordOpenPixel(env, id, token, shouldRecord = true, onTrackedDraftOpen = null) {
  if (shouldRecord && typeof id === "string" && /^[A-Za-z0-9_-]{16,80}$/.test(id)
    && typeof token === "string" && /^[A-Za-z0-9_-]{32,100}$/.test(token)) {
    const tokenHash = hex(await sha256(token));
    const now = Math.floor(Date.now() / 1000);
    const result = await env.DB.prepare(
      "UPDATE outreach_emails SET opened_at = COALESCE(opened_at, ?) "
      + "WHERE id = ? AND tracking_token_hash = ? AND source = 'ping' AND send_state = 'sent' AND opened_at IS NULL",
    ).bind(now, id, tokenHash).run();
    if (!Number(result?.meta?.changes || 0)) {
      // A recipient can open a message before the 15-minute Gmail sync sees it.
      // Queue the pixel time on its draft, then discard it if it predates sending.
      const staged = await env.DB.prepare(
        "UPDATE tracked_gmail_drafts SET opened_at = COALESCE(opened_at, ?) WHERE id = ? AND tracking_token_hash = ? AND opened_at IS NULL",
      ).bind(now, id, tokenHash).run();
      if (Number(staged?.meta?.changes || 0) > 0 && typeof onTrackedDraftOpen === "function") onTrackedDraftOpen();
    }
  }
  const gif = Uint8Array.from(atob("R0lGODlhAQABAPAAAP///wAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw=="), (char) => char.charCodeAt(0));
  return new Response(gif, {
    status: 200,
    headers: {
      "Content-Type": "image/gif",
      "Content-Length": String(gif.length),
      "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
      Pragma: "no-cache",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow, noarchive",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function unsubscribeHtml(token, complete = false) {
  const title = complete ? "You are unsubscribed" : "Stop future emails";
  const copy = complete
    ? "This address has been added to the sender’s do-not-contact list."
    : "Confirm once to stop future messages from this PING account.";
  const form = complete ? "" : "<form method=\"post\" action=\"/unsubscribe/" + token + "\"><button type=\"submit\">Unsubscribe</button></form>";
  return new Response(
    "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>"
      + title + "</title><link rel=\"stylesheet\" href=\"/unsubscribe.css\"><main><h1>"
      + title + "</h1><p>" + copy + "</p>" + form + "</main></html>",
    {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store, max-age=0",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy": "default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
      },
    },
  );
}

export async function handleUnsubscribe(request, env, token) {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{32,100}$/.test(token)) {
    return new Response("Not found.", { status: 404, headers: { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" } });
  }
  const tokenHash = hex(await sha256(token));
  const row = await env.DB.prepare("SELECT email_hash, used FROM unsubscribe_tokens WHERE token_hash = ?")
    .bind(tokenHash).first();
  if (!row) return new Response("This unsubscribe link is no longer available.", { status: 404, headers: { "Cache-Control": "no-store" } });
  if (request.method === "GET") return unsubscribeHtml(token, Number(row.used) === 1);
  if (request.method !== "POST") {
    return new Response("Method not allowed.", { status: 405, headers: { Allow: "GET, POST", "Cache-Control": "no-store" } });
  }
  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > 1024) return new Response("Request is too large.", { status: 413, headers: { "Cache-Control": "no-store" } });
  await env.DB.prepare(
    "INSERT OR IGNORE INTO email_suppressions (email_hash, created, source) VALUES (?, ?, 'unsubscribe')",
  ).bind(row.email_hash, Math.floor(Date.now() / 1000)).run();
  await env.DB.prepare("UPDATE unsubscribe_tokens SET used = 1 WHERE token_hash = ?").bind(tokenHash).run();
  return unsubscribeHtml(token, true);
}

export async function suppressEmail(env, value) {
  if (!validEmail(value)) fail(400, "Enter one valid email address.");
  await env.DB.prepare(
    "INSERT OR IGNORE INTO email_suppressions (email_hash, created, source) VALUES (?, ?, 'owner')",
  ).bind(hex(await hashRecipient(env, value.trim().toLowerCase())), Math.floor(Date.now() / 1000)).run();
  return { suppressed: true };
}

export async function syncRecentSentMail(env) {
  const account = await accountRow(env.DB);
  if (!account) return { checked: 0, imported: 0 };
  const trackedDraftRows = await env.DB.prepare(
    "SELECT id, tracking_token_hash, summary_ciphertext, created, opened_at FROM tracked_gmail_drafts WHERE created >= ? ORDER BY created ASC LIMIT 100",
  ).bind(Math.floor(Date.now() / 1000) - 90 * 86400).all();
  const trackedDrafts = trackedDraftRows.results || [];
  await env.DB.prepare("DELETE FROM tracked_gmail_drafts WHERE created < ?")
    .bind(Math.floor(Date.now() / 1000) - 90 * 86400).run();
  const params = new URLSearchParams({ q: "in:sent newer_than:30d", maxResults: "50" });
  if (account.recent_sync_cursor) params.set("pageToken", account.recent_sync_cursor);
  let page;
  try {
    page = await googleJson(env, GMAIL_API, "/users/me/messages?" + params.toString());
  } catch (error) {
    if (!account.recent_sync_cursor || error?.status !== 502) throw error;
    params.delete("pageToken");
    page = await googleJson(env, GMAIL_API, "/users/me/messages?" + params.toString());
  }
  let imported = 0;
  let checked = 0;
  for (const item of (Array.isArray(page.messages) ? page.messages : []).slice(0, 50)) {
    if (!item || typeof item.id !== "string" || typeof item.threadId !== "string") continue;
    const row = await env.DB.prepare(
      "SELECT id FROM outreach_emails WHERE gmail_message_id = ?",
    ).bind(item.id).first();
    const message = await fetchGmailMessage(env, item.id, "metadata");
    const sentAt = Math.floor(Number(message.internalDate || 0) / 1000);
    const repliedAt = await threadReplyAt(env, message.threadId, sentAt);
    let trackedDraft = null;
    if (trackedDrafts.length && sentAt > 0 && trackedDrafts.some((draft) => Number(draft.created) <= sentAt)) {
      const full = await fetchGmailMessage(env, item.id, "full");
      const marker = await matchTrackedDraft(env, full.payload);
      if (marker && Number(trackedDrafts.find((draft) => draft.id === marker.id)?.created) <= sentAt) {
        trackedDraft = trackedDrafts.find((draft) => draft.id === marker.id) || null;
        if (trackedDraft) {
          const headers = full.payload?.headers || message.payload?.headers || [];
          const summaryCiphertext = await seal(env, {
            from: headerValue(headers, "From"),
            to: headerValue(headers, "To"),
            subject: headerValue(headers, "Subject") || "(no subject)",
            snippet: typeof full.snippet === "string" ? full.snippet.slice(0, 500) : "",
            body: plainTextFromPayload(full.payload).slice(0, 12000),
          });
          const openedAt = Number(trackedDraft.opened_at) >= sentAt ? trackedDraft.opened_at : null;
          await env.DB.prepare(
            "INSERT INTO outreach_emails (id, gmail_message_id, thread_id, sent_at, source, summary_ciphertext, tracking_token_hash, opened_at, replied_at, send_state, created) "
            + "VALUES (?, ?, ?, ?, 'ping', ?, ?, ?, ?, 'sent', ?) "
            + "ON CONFLICT(gmail_message_id) DO UPDATE SET thread_id = excluded.thread_id, sent_at = excluded.sent_at, "
            + "source = 'ping', summary_ciphertext = excluded.summary_ciphertext, tracking_token_hash = excluded.tracking_token_hash, "
            + "opened_at = COALESCE(outreach_emails.opened_at, excluded.opened_at), replied_at = COALESCE(outreach_emails.replied_at, excluded.replied_at)",
          ).bind(trackedDraft.id, full.id, full.threadId, sentAt, summaryCiphertext, trackedDraft.tracking_token_hash, openedAt, repliedAt, Math.floor(Date.now() / 1000)).run();
          await env.DB.prepare("DELETE FROM tracked_gmail_drafts WHERE id = ?").bind(trackedDraft.id).run();
          if (!row) imported += 1;
        }
      }
    }
    if (!trackedDraft && !row && await storeGmailMessage(env, message, "gmail", repliedAt)) imported += 1;
    if (row && repliedAt) {
      await env.DB.prepare("UPDATE outreach_emails SET replied_at = COALESCE(replied_at, ?) WHERE id = ?")
        .bind(repliedAt, row.id).run();
    }
    checked += 1;
  }
  const nextCursor = typeof page.nextPageToken === "string" ? page.nextPageToken : null;
  await env.DB.prepare("UPDATE google_accounts SET last_synced = ?, recent_sync_cursor = ? WHERE id = 1")
    .bind(Math.floor(Date.now() / 1000), nextCursor).run();
  return { checked, imported };
}
