import { readJsonCapped } from "./http-json.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const MAX_GOOGLE_RESPONSE_BYTES = 2 * 1024 * 1024;
const GOOGLE_AUTH = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GOOGLE_REVOKE = "https://oauth2.googleapis.com/revoke";
const GOOGLE_USERINFO = "https://openidconnect.googleapis.com/v1/userinfo";

export const GOOGLE_SCOPES = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.send",
  "https://www.googleapis.com/auth/gmail.compose",
  "https://www.googleapis.com/auth/calendar.events.owned",
  "https://www.googleapis.com/auth/calendar.freebusy",
];

export class GoogleError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function fail(status, message) {
  throw new GoogleError(status, message);
}

export function b64url(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

export function fromB64url(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

export function hex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sha256(value) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

export function randomBytes(size = 32) {
  return crypto.getRandomValues(new Uint8Array(size));
}

export function randomId() {
  return b64url(randomBytes(24));
}

async function encryptionKey(env) {
  const secret = env.PING_DATA_ENCRYPTION_KEY;
  if (typeof secret !== "string" || !/^[a-fA-F0-9]{64}$/.test(secret)) {
    fail(503, "Private data encryption is not configured.");
  }
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) bytes[i] = Number.parseInt(secret.slice(i * 2, i * 2 + 2), 16);
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function hashRecipient(env, value) {
  const secret = env.PING_DATA_ENCRYPTION_KEY;
  if (typeof secret !== "string" || !/^[a-fA-F0-9]{64}$/.test(secret)) {
    fail(503, "Private data encryption is not configured.");
  }
  const keyMaterial = await crypto.subtle.digest("SHA-256", encoder.encode("PING/email-suppression/v1:" + secret));
  const key = await crypto.subtle.importKey("raw", keyMaterial, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(value)));
}

export async function seal(env, value) {
  const key = await encryptionKey(env);
  const iv = randomBytes(12);
  const cipher = new Uint8Array(await crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    key,
    encoder.encode(JSON.stringify(value)),
  ));
  return b64url(iv) + "." + b64url(cipher);
}

export async function unseal(env, value) {
  const parts = typeof value === "string" ? value.split(".") : [];
  const iv = fromB64url(parts[0]);
  const cipher = fromB64url(parts[1]);
  if (parts.length !== 2 || !iv || iv.length !== 12 || !cipher) fail(503, "Private data could not be read.");
  try {
    const key = await encryptionKey(env);
    const clear = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, cipher);
    return JSON.parse(decoder.decode(clear));
  } catch (error) {
    if (error instanceof GoogleError) throw error;
    fail(503, "Private data could not be read. Check the encryption key.");
  }
}

export function googleConfigured(env) {
  return typeof env.PING_GOOGLE_CLIENT_ID === "string"
    && env.PING_GOOGLE_CLIENT_ID.length > 8
    && typeof env.PING_GOOGLE_CLIENT_SECRET === "string"
    && env.PING_GOOGLE_CLIENT_SECRET.length > 8
    && typeof env.PING_DATA_ENCRYPTION_KEY === "string"
    && /^[a-fA-F0-9]{64}$/.test(env.PING_DATA_ENCRYPTION_KEY);
}

export async function accountRow(db) {
  return db.prepare("SELECT email, token_ciphertext, token_expires, connected_at, history_id, last_synced, recent_sync_cursor FROM google_accounts WHERE id = 1").first();
}

export async function googleStatus(db, env) {
  const account = await accountRow(db);
  return {
    configured: googleConfigured(env),
    connected: Boolean(account),
    email: account?.email || "",
    connectedAt: account?.connected_at || null,
    lastSynced: account?.last_synced || null,
  };
}

export function redirectUri(request) {
  const current = new URL(request.url);
  if (current.protocol !== "https:" && current.hostname !== "127.0.0.1" && current.hostname !== "localhost") {
    fail(400, "Google sign-in requires a secure connection.");
  }
  return new URL("/api/google/callback", current.origin).href;
}

async function jsonResponse(response, fallback) {
  const value = await readJsonCapped(response, MAX_GOOGLE_RESPONSE_BYTES);
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) fail(503, fallback);
    if (response.status === 429 || response.status >= 500) fail(503, fallback);
    fail(502, fallback);
  }
  if (response.status === 204) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(502, fallback);
  return value;
}

export async function tokenPost(body, message) {
  let response;
  try {
    response = await fetch(GOOGLE_TOKEN, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: body.toString(),
    });
  } catch {
    fail(503, message);
  }
  return jsonResponse(response, message);
}

export async function googleJson(env, base, path, init = {}) {
  const accessToken = await getAccessToken(env);
  const { allowNotFound = false, ...requestInit } = init;
  let response;
  try {
    response = await fetch(base + path, {
      ...requestInit,
      redirect: "manual",
      headers: {
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers || {}),
        Authorization: "Bearer " + accessToken,
      },
    });
  } catch {
    fail(503, "Google is temporarily unavailable. Try again shortly.");
  }
  if (allowNotFound && response.status === 404) return {};
  return jsonResponse(response, "Google could not complete that request. Reconnect the account or check its permissions.");
}

export async function googleJsonWithToken(accessToken, url, init = {}) {
  let response;
  try {
    response = await fetch(url, {
      ...init,
      redirect: "manual",
      headers: { Accept: "application/json", Authorization: "Bearer " + accessToken, ...(init.headers || {}) },
    });
  } catch {
    fail(503, "Google is temporarily unavailable. Try again shortly.");
  }
  return jsonResponse(response, "Google sign-in could not read the connected account.");
}

async function googleUserInfo(accessToken) {
  return googleJsonWithToken(accessToken, GOOGLE_USERINFO);
}

async function revokeToken(token) {
  if (!token) return;
  try {
    await fetch(GOOGLE_REVOKE, {
      method: "POST",
      redirect: "manual",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }).toString(),
    });
  } catch {
    // Local deletion remains effective if Google's revocation endpoint is unavailable.
  }
}

export async function startGoogleOAuth(request, env, sessionHash) {
  if (!googleConfigured(env)) fail(503, "Add the Google OAuth client and encryption key in Cloudflare settings first.");
  const state = b64url(randomBytes(32));
  const verifier = b64url(randomBytes(48));
  const challenge = b64url(await sha256(verifier));
  const now = Math.floor(Date.now() / 1000);
  await env.DB.prepare("DELETE FROM oauth_states WHERE expires <= ?").bind(now).run();
  await env.DB.prepare(
    "INSERT INTO oauth_states (state_hash, admin_session_hash, verifier_ciphertext, created, expires) VALUES (?, ?, ?, ?, ?)",
  ).bind(hex(await sha256(state)), sessionHash, await seal(env, { verifier }), now, now + 600).run();
  const url = new URL(GOOGLE_AUTH);
  url.searchParams.set("client_id", env.PING_GOOGLE_CLIENT_ID);
  url.searchParams.set("redirect_uri", redirectUri(request));
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", GOOGLE_SCOPES.join(" "));
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("prompt", "consent select_account");
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return new Response(JSON.stringify({ url: url.href }), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

async function exchangeUserInfo(accessToken) {
  const profile = await googleUserInfo(accessToken);
  if (typeof profile.email !== "string" || profile.email.length > 254 || profile.email_verified !== true) {
    fail(502, "Google did not confirm the account email.");
  }
  const gmailProfile = await googleJsonWithToken(
    accessToken,
    "https://gmail.googleapis.com/gmail/v1/users/me/profile",
  );
  return { email: profile.email, historyId: typeof gmailProfile.historyId === "string" ? gmailProfile.historyId : null };
}

function redirectAdmin(query) {
  return new Response(null, {
    status: 303,
    headers: {
      Location: "/admin?google=" + encodeURIComponent(query),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
    },
  });
}

export async function finishGoogleOAuth(request, env, context) {
  const url = new URL(request.url);
  const state = url.searchParams.get("state") || "";
  if (!/^[A-Za-z0-9_-]{40,100}$/.test(state)) return redirectAdmin("expired");
  const now = Math.floor(Date.now() / 1000);
  const stateHash = hex(await sha256(state));
  const oauth = await env.DB.prepare(
    "SELECT admin_session_hash, verifier_ciphertext, expires FROM oauth_states WHERE state_hash = ?",
  ).bind(stateHash).first();
  await env.DB.prepare("DELETE FROM oauth_states WHERE state_hash = ?").bind(stateHash).run();
  if (!oauth || oauth.expires <= now) return redirectAdmin("expired");
  const session = await env.DB.prepare("SELECT expires FROM admin_sessions WHERE id_hash = ? AND expires > ?")
    .bind(oauth.admin_session_hash, now).first();
  if (!session) return redirectAdmin("sign-in");
  if (url.searchParams.has("error")) return redirectAdmin("denied");
  const code = url.searchParams.get("code") || "";
  if (!code || code.length > 4096 || !googleConfigured(env)) return redirectAdmin("failed");

  try {
    const verifierData = await unseal(env, oauth.verifier_ciphertext);
    const token = await tokenPost(new URLSearchParams({
      client_id: env.PING_GOOGLE_CLIENT_ID,
      client_secret: env.PING_GOOGLE_CLIENT_SECRET,
      code,
      code_verifier: verifierData.verifier,
      grant_type: "authorization_code",
      redirect_uri: redirectUri(request),
    }), "Google sign-in could not be completed. Check the OAuth client and redirect URL.");
    if (typeof token.access_token !== "string" || !Number.isFinite(Number(token.expires_in))) {
      fail(502, "Google sign-in returned an incomplete response.");
    }
    const profile = await exchangeUserInfo(token.access_token);
    const old = await accountRow(env.DB);
    let refreshToken = typeof token.refresh_token === "string" ? token.refresh_token : "";
    if (!refreshToken && old?.email.toLowerCase() === profile.email.toLowerCase()) {
      const oldTokens = await unseal(env, old.token_ciphertext);
      refreshToken = oldTokens.refreshToken || "";
    }
    if (!refreshToken) fail(400, "Google did not grant background access. Revoke the existing PING permission in Google Account settings, then connect again.");
    const switched = Boolean(old && old.email.toLowerCase() !== profile.email.toLowerCase());
    if (switched) {
      await env.DB.prepare("DELETE FROM outreach_emails").run();
      await env.DB.prepare("DELETE FROM calendar_busy_cache").run();
      await env.DB.prepare("UPDATE bookings SET calendar_event_id = NULL, calendar_sync_status = 'not_connected', calendar_sync_updated = ?")
        .bind(now).run();
    }
    const sealed = await seal(env, { accessToken: token.access_token, refreshToken });
    await env.DB.prepare(
      "INSERT INTO google_accounts (id, email, token_ciphertext, token_expires, connected_at, history_id, last_synced, recent_sync_cursor) "
      + "VALUES (1, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET email = excluded.email, "
      + "token_ciphertext = excluded.token_ciphertext, token_expires = excluded.token_expires, "
      + "connected_at = excluded.connected_at, history_id = excluded.history_id, "
      + "last_synced = excluded.last_synced, recent_sync_cursor = excluded.recent_sync_cursor",
    ).bind(
      profile.email,
      sealed,
      now + Number(token.expires_in),
      old?.email.toLowerCase() === profile.email.toLowerCase() ? old.connected_at : now,
      profile.historyId,
      switched ? null : old?.last_synced || null,
      switched ? null : old?.recent_sync_cursor || null,
    ).run();
    if (switched && old) {
      const oldTokens = await unseal(env, old.token_ciphertext);
      const revoke = revokeToken(oldTokens.refreshToken);
      if (context?.waitUntil) context.waitUntil(revoke);
      else await revoke;
    }
    return redirectAdmin("connected");
  } catch (error) {
    return redirectAdmin(error instanceof GoogleError && error.status === 400 ? "permissions" : "failed");
  }
}

export async function getAccessToken(env) {
  if (!googleConfigured(env)) fail(503, "Google is not configured for this PING deployment.");
  const account = await accountRow(env.DB);
  if (!account) fail(409, "Connect a Google account in Settings first.");
  const tokens = await unseal(env, account.token_ciphertext);
  const now = Math.floor(Date.now() / 1000);
  if (typeof tokens.accessToken === "string" && account.token_expires > now + 90) return tokens.accessToken;
  if (!tokens.refreshToken) fail(401, "Reconnect your Google account in Settings.");
  const refreshed = await tokenPost(new URLSearchParams({
    client_id: env.PING_GOOGLE_CLIENT_ID,
    client_secret: env.PING_GOOGLE_CLIENT_SECRET,
    refresh_token: tokens.refreshToken,
    grant_type: "refresh_token",
  }), "Your Google connection needs attention. Reconnect it in Settings.");
  if (typeof refreshed.access_token !== "string" || !Number.isFinite(Number(refreshed.expires_in))) {
    fail(401, "Reconnect your Google account in Settings.");
  }
  const updated = await seal(env, { accessToken: refreshed.access_token, refreshToken: tokens.refreshToken });
  await env.DB.prepare("UPDATE google_accounts SET token_ciphertext = ?, token_expires = ? WHERE id = 1")
    .bind(updated, now + Number(refreshed.expires_in)).run();
  return refreshed.access_token;
}

export async function disconnectGoogle(env, context) {
  const old = await accountRow(env.DB);
  if (old) {
    const tokens = await unseal(env, old.token_ciphertext);
    await env.DB.prepare("DELETE FROM google_accounts WHERE id = 1").run();
    await env.DB.prepare("DELETE FROM outreach_emails").run();
    await env.DB.prepare("DELETE FROM calendar_busy_cache").run();
    await env.DB.prepare("UPDATE bookings SET calendar_event_id = NULL, calendar_sync_status = 'not_connected', calendar_sync_updated = ?")
      .bind(Math.floor(Date.now() / 1000)).run();
    const revoke = revokeToken(tokens.refreshToken);
    if (context?.waitUntil) context.waitUntil(revoke);
    else await revoke;
  }
  return { connected: false };
}
