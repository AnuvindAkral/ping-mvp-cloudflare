import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { parseEnv } from 'node:util';

// Run once for this owner's deployment. Never print secret values.
const directory = '.cloudflare/private';
const destination = directory + '/production.json';
if (existsSync(destination)) {
  console.log('Production secrets already exist; preserved.');
} else {
  const local = parseEnv(readFileSync('.dev.vars', 'utf8'));
  if (!local.PING_GOOGLE_CLIENT_ID || !local.PING_GOOGLE_CLIENT_SECRET) throw new Error('Google client configuration is missing.');
  const widget = JSON.parse(execFileSync('./node_modules/.bin/cf', ['turnstile', 'widgets', 'create', '--name', 'PING production', '--domains', 'ping-mvp.anuvindakral.workers.dev', '--widget-mode', 'managed'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  const result = widget.result || widget;
  if (!result.sitekey || !result.secret) throw new Error('Widget creation did not return credentials.');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(destination, JSON.stringify({
    PING_ADMIN_PASSWORD: randomBytes(48).toString('base64url'),
    PING_DATA_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
    PING_GOOGLE_CLIENT_ID: local.PING_GOOGLE_CLIENT_ID,
    PING_GOOGLE_CLIENT_SECRET: local.PING_GOOGLE_CLIENT_SECRET,
    PING_TURNSTILE_SITE_KEY: result.sitekey,
    PING_TURNSTILE_SECRET_KEY: result.secret,
  }), { mode: 0o600, flag: 'wx' });
  console.log('Production secrets created with owner-only permissions.');
}
