import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import { spawnSync } from "node:child_process";

export const projectRoot = fileURLToPath(new URL("../", import.meta.url));
export const cfBin = resolve(projectRoot, "node_modules/cf/bin/cf");
export const localDatabaseId = "00000000-0000-4000-8000-000000000001";

export function setupLocal() {
  if (!existsSync(cfBin)) throw new Error("Install dependencies with npm ci, then run npm start again.");
  const secretsPath = resolve(projectRoot, ".dev.vars");
  if (existsSync(secretsPath) && !lstatSync(secretsPath).isFile()) {
    throw new Error(".dev.vars must be a regular file in this project.");
  }
  let contents = existsSync(secretsPath) ? readFileSync(secretsPath, "utf8") : "# Local-only PING secrets. Do not share or commit this file.\n";
  const values = parseEnv(contents);
  const additions = {};
  if (!values.PING_ADMIN_PASSWORD || values.PING_ADMIN_PASSWORD.startsWith("replace-with-")) {
    additions.PING_ADMIN_PASSWORD = randomBytes(36).toString("base64url");
  } else if (values.PING_ADMIN_PASSWORD.length < 32) {
    throw new Error("PING_ADMIN_PASSWORD in .dev.vars must have at least 32 characters.");
  }
  if (!values.PING_DATA_ENCRYPTION_KEY) additions.PING_DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  else if (!/^[a-fA-F0-9]{64}$/.test(values.PING_DATA_ENCRYPTION_KEY)) {
    throw new Error("PING_DATA_ENCRYPTION_KEY in .dev.vars must be 64 hex characters. Preserve an existing valid key to keep stored data readable.");
  }
  if (!values.PING_TURNSTILE_SITE_KEY) additions.PING_TURNSTILE_SITE_KEY = "1x00000000000000000000AA";
  if (!values.PING_TURNSTILE_SECRET_KEY) additions.PING_TURNSTILE_SECRET_KEY = "1x0000000000000000000000000000000AA";
  for (const [key, value] of Object.entries(additions)) {
    contents = contents.replace(new RegExp(`^${key}=.*\\r?\\n?`, "gm"), "");
    contents = contents.trimEnd() + `\n${key}=${value}\n`;
  }
  if (!existsSync(secretsPath)) writeFileSync(secretsPath, contents, { mode: 0o600, flag: "wx" });
  else if (Object.keys(additions).length) writeFileSync(secretsPath, contents, { mode: 0o600 });
  chmodSync(secretsPath, 0o600);

  const migration = spawnSync(process.execPath, [cfBin, "d1", "migrations", "apply", localDatabaseId,
    "--local", "--mode", "development", "--dir", "migrations"], { cwd: projectRoot, stdio: "inherit" });
  if (migration.error) throw migration.error;
  if (migration.status !== 0) throw new Error("Local database setup failed. No production database was changed.");
  console.log("Local data is stored in .cloudflare/state. Keep .dev.vars backed up with it.");
  console.log("Your private admin password is the PING_ADMIN_PASSWORD value in .dev.vars.");
  console.log("Google connection: " + (values.PING_GOOGLE_CLIENT_ID && values.PING_GOOGLE_CLIENT_SECRET
    ? "credentials are present; connect the account in Settings."
    : "add your OAuth client ID and secret to .dev.vars to connect Gmail and Calendar."));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { setupLocal(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
