import { fail, hashRecipient, hex, randomId, seal, unseal } from "./google-crypto.js";
import { validateExperimentTag } from "./experiments.js";

const CONTACT_LIMIT = 500;
const DRAFT_LIMIT = 100;
const STATUSES = new Set(["active", "replied", "closed"]);

function textField(value, label, max, multiline = false) {
  if (typeof value !== "string" || value.length > max || (multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/).test(value)) {
    fail(400, `Enter a valid ${label}.`);
  }
  return value.trim();
}

function emailField(value, optional = false) {
  const email = textField(value ?? "", "email address", 254).toLowerCase();
  if (optional && !email) return "";
  if (!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/.test(email)) {
    fail(400, "Enter one valid email address.");
  }
  return email;
}

function validId(id) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{16,80}$/.test(id)) fail(400, "Invalid record.");
  return id;
}

async function contactValue(env, row) {
  return { ...await unseal(env, row.details_ciphertext), id: row.id, status: row.status,
    followUpAt: row.follow_up_at, createdAt: row.created, updatedAt: row.updated };
}

async function draftValue(env, row) {
  return { ...await unseal(env, row.content_ciphertext), id: row.id, createdAt: row.created, updatedAt: row.updated };
}

export async function listContacts(env) {
  const rows = await env.DB.prepare("SELECT id, details_ciphertext, status, follow_up_at, created, updated FROM workspace_contacts ORDER BY updated DESC, id LIMIT ?")
    .bind(CONTACT_LIMIT).all();
  return Promise.all((rows.results || []).map((row) => contactValue(env, row)));
}

export async function saveContact(env, input) {
  if (input.id !== undefined) validId(input.id);
  const email = emailField(input.email);
  const name = textField(input.name ?? "", "name", 100);
  const company = textField(input.company ?? "", "company", 120);
  const context = textField(input.context ?? "", "context", 3000, true);
  const status = input.status ?? "active";
  const followUpAt = input.followUpAt ?? null;
  if (!STATUSES.has(status)) fail(400, "Choose an active, replied, or closed status.");
  if (followUpAt !== null && (!Number.isSafeInteger(followUpAt) || followUpAt < 0 || followUpAt > 4102444800)) {
    fail(400, "Choose a valid follow-up date.");
  }
  const emailHash = hex(await hashRecipient(env, email));
  const existing = await env.DB.prepare("SELECT id, details_ciphertext, status, follow_up_at, created, updated FROM workspace_contacts WHERE email_hash = ?")
    .bind(emailHash).first();
  // Repeated capture from Sent must not erase names, notes, or follow-up work.
  if (input.id === undefined && existing) return { contact: await contactValue(env, existing), existing: true };
  const now = Math.floor(Date.now() / 1000);
  const content = await seal(env, { name, email, company, context });
  const effectiveFollowUp = status === "closed" ? null : followUpAt;
  let id;
  if (input.id !== undefined) {
    id = validId(input.id);
    if (existing && existing.id !== id) fail(409, "This email address is already in People.");
    const result = await env.DB.prepare("UPDATE workspace_contacts SET email_hash = ?, details_ciphertext = ?, status = ?, follow_up_at = ?, updated = ? WHERE id = ?")
      .bind(emailHash, content, status, effectiveFollowUp, now, id).run();
    if (Number(result.meta?.changes || 0) !== 1) fail(404, "Person not found.");
  } else {
    id = randomId();
    const result = await env.DB.prepare("INSERT INTO workspace_contacts (id, email_hash, details_ciphertext, status, follow_up_at, created, updated) SELECT ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM workspace_contacts) < ? ON CONFLICT(email_hash) DO NOTHING")
      .bind(id, emailHash, content, status, effectiveFollowUp, now, now, CONTACT_LIMIT).run();
    if (Number(result.meta?.changes || 0) !== 1) {
      const duplicate = await env.DB.prepare("SELECT id, details_ciphertext, status, follow_up_at, created, updated FROM workspace_contacts WHERE email_hash = ?")
        .bind(emailHash).first();
      if (duplicate) return { contact: await contactValue(env, duplicate), existing: true };
      fail(409, "People is full (500 records). Export your workspace before removing old records.");
    }
  }
  const row = await env.DB.prepare("SELECT id, details_ciphertext, status, follow_up_at, created, updated FROM workspace_contacts WHERE id = ?").bind(id).first();
  return { contact: await contactValue(env, row) };
}

export async function archiveContact(env, input) {
  const result = await env.DB.prepare("UPDATE workspace_contacts SET status = 'closed', follow_up_at = NULL, updated = ? WHERE id = ?")
    .bind(Math.floor(Date.now() / 1000), validId(input.id)).run();
  if (Number(result.meta?.changes || 0) !== 1) fail(404, "Person not found.");
  return { ok: true };
}

export async function deleteContact(env, input) {
  const result = await env.DB.prepare("DELETE FROM workspace_contacts WHERE id = ?").bind(validId(input.id)).run();
  if (Number(result.meta?.changes || 0) !== 1) fail(404, "Person not found.");
  return { ok: true };
}

export async function listDrafts(env) {
  const rows = await env.DB.prepare("SELECT id, content_ciphertext, created, updated FROM workspace_drafts ORDER BY updated DESC, id LIMIT ?")
    .bind(DRAFT_LIMIT).all();
  return Promise.all((rows.results || []).map((row) => draftValue(env, row)));
}

export async function saveDraft(env, input) {
  const to = emailField(input.to, true);
  const subject = textField(input.subject ?? "", "subject", 220);
  const body = textField(input.body ?? "", "message", 12000, true);
  const experiment = await validateExperimentTag(env, input.experimentId, input.experimentVariant);
  if (!to && !subject && !body) fail(400, "Write something before saving a draft.");
  const now = Math.floor(Date.now() / 1000);
  const content = await seal(env, { to, subject, body, experimentId: experiment.id, experimentVariant: experiment.variant });
  let id;
  if (input.id !== undefined) {
    id = validId(input.id);
    const result = await env.DB.prepare("UPDATE workspace_drafts SET content_ciphertext = ?, updated = ? WHERE id = ?")
      .bind(content, now, id).run();
    if (Number(result.meta?.changes || 0) !== 1) fail(404, "Draft not found.");
  } else {
    id = randomId();
    const result = await env.DB.prepare("INSERT INTO workspace_drafts (id, content_ciphertext, created, updated) SELECT ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM workspace_drafts) < ?")
      .bind(id, content, now, now, DRAFT_LIMIT).run();
    if (Number(result.meta?.changes || 0) !== 1) fail(409, "Drafts is full (100 drafts). Remove a draft before saving another.");
  }
  const row = await env.DB.prepare("SELECT id, content_ciphertext, created, updated FROM workspace_drafts WHERE id = ?").bind(id).first();
  return { draft: await draftValue(env, row) };
}

export async function deleteDraft(env, input) {
  const result = await env.DB.prepare("DELETE FROM workspace_drafts WHERE id = ?").bind(validId(input.id)).run();
  if (Number(result.meta?.changes || 0) !== 1) fail(404, "Draft not found.");
  return { ok: true };
}

export function outreachSummary(contacts, drafts) {
  const now = Math.floor(Date.now() / 1000);
  return {
    contacts: contacts.length,
    active: contacts.filter((contact) => contact.status === "active").length,
    replied: contacts.filter((contact) => contact.status === "replied").length,
    closed: contacts.filter((contact) => contact.status === "closed").length,
    followUpsDue: contacts.filter((contact) => contact.status !== "closed" && contact.followUpAt !== null && contact.followUpAt <= now).length,
    drafts: drafts.length,
  };
}

export async function exportWorkspace(env) {
  const [contacts, drafts] = await Promise.all([listContacts(env), listDrafts(env)]);
  return { formatVersion: 1, exportedAt: new Date().toISOString(), contacts, drafts };
}
