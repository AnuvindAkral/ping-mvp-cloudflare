# PING

PING is a small, self-hosted outreach and meeting workspace. It keeps one person's sent mail, replies, estimated opens, booking page, and calendar availability together.

Each installation runs in its owner's Cloudflare account, uses a private D1 database, and connects to that owner's Google account. There is no shared PING mailbox, AI service, paid scheduling service, or Python server in this deployment.

## What it does

- Imports sent-message history from Gmail and checks recent Sent mail for new messages and thread replies.
- Sends a personalized email to one recipient at a time from Gmail.
- Adds an open-tracking image and unsubscribe link to messages sent through PING. Tracked Gmail drafts can also be sent from Gmail desktop or mobile; PING matches them to Sent mail during sync. Open readings are estimates; image blockers, privacy proxies, and caching can hide or simulate a load.
- Shows sent, tracked, and first-open-signal counts in the private dashboard, checks for new signals about every 30 seconds while it is open, and exports email history to CSV. PING cannot measure how long someone reads a message.
- Prepares up to 30 personalized tracked Gmail drafts at a time from active contacts. Edit each recipient, subject, and body in Gmail; the connected Google account or one of its configured send-as identities supplies the sender address.
- Checks Google Calendar free/busy before offering or confirming booking times.
- Adds a private event to the host's primary calendar and emails the guest an invitation. For video meetings, PING asks Google Calendar to create a Meet link.
- Lets guests suggest a different time and share a coffee place, Maps link, agenda, or deck. PING emails the connected owner immediately; reply `APPROVE` or `DECLINE` on the first line from that Gmail account. PING checks its Sent folder within five minutes. Approval checks calendar availability and booking limits before Google Calendar sends the guest an invitation. Requests are not bookings.
- Emails both host and guest a reminder about 24 hours and one hour before a booking when there is enough notice. Rescheduling replaces pending reminders; cancellation stops them.
- Lets guests add a meeting title, agenda, optional HTTPS link/deck, and for coffee, a place name or Google Maps link. These details are encrypted in D1 and added to the Google Calendar invitation.
- Limits each normalized email address to two future active reservations; guests can reschedule or cancel either reservation.
- Provides guest rescheduling and cancellation, manual busy blocks, private meeting notes, and simple booking outcomes.
- Provides a simple two-version email experiment: randomly split active contacts, review the assigned drafts, then compare sent, estimated-open, and reply counts. It reports directional counts, not a statistically proven winner.
- Encrypts Google tokens, email summaries, and Calendar busy windows in D1. Browser screens never receive Google access or refresh tokens.
- Keeps each deployment to one owner and one connected Google account at a time. Switching accounts clears the old mail and calendar cache; do-not-contact entries are retained.

PING cannot add open tracking to old messages. It does not access a guest's Google account or control whether the guest's calendar automatically adds an invitation. It sends a normal Google Calendar invitation; the guest's Google Calendar invitation settings decide whether it appears automatically or waits for acceptance. PING does not create or download calendar files.

## Local development and checks

Requirements: Node.js 22.18 or newer.

    npm ci
    npm start

Open **http://127.0.0.1:8787/admin**. Keep the terminal open while using PING. On macOS you can also double-click `Start PING.command` in this folder. Opening `public/index.html` directly will not run the app.

The first start creates a random admin password and encryption key in the ignored `.dev.vars` file, with owner-only file permissions, and applies every local database migration. Later starts preserve the same secrets and data. No Cloudflare account is needed for this local workspace.

On macOS, copy your local sign-in password with:

    npm run password -- --copy

On other systems, `npm run password` displays it in your own terminal. Keep it private. Your local data is in `.cloudflare/state`; back up that folder together with `.dev.vars` to preserve access to encrypted contacts and drafts.

Run checks separately:

    npm test
    npm run build

The test suite runs with Node's built-in runner and SQLite; it does not need a Cloudflare account or real Google credentials. Google and Turnstile requests are mocked. The local development server is for local use only. Do not bind it to a public address.

To connect a local Google account, create a Google OAuth client as described below and add `PING_GOOGLE_CLIENT_ID` and `PING_GOOGLE_CLIENT_SECRET` to the ignored `.dev.vars` file, then restart PING. Register `http://127.0.0.1:8787/api/google/callback` as its redirect URI. The setup already generated your encryption key; preserve that key. Never commit `.dev.vars`.

The local workspace supports contacts, follow-up dates, saved drafts, and private writing review. Tracked Gmail drafts and sending tracked emails require the public HTTPS Cloudflare deployment below; recipients cannot reach tracking links on your computer's loopback address.

## Host your own PING on Cloudflare

This app uses Workers for the pages and API, D1 for private data, Turnstile for public form abuse protection, and a five-minute Cron Trigger for Sent mail, meeting decisions, and reminders. Current Cloudflare Free quotas include 100,000 Worker requests per day, 5 million D1 rows read per day, 100,000 rows written per day, and 5 GB of D1 storage across the account, with a 500 MB limit per database. When an account exceeds a free quota, affected requests may stop until the limit resets. These quotas can change; check the current [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [D1 pricing and limits](https://developers.cloudflare.com/d1/platform/pricing/) before deployment. Each owner needs their own Cloudflare account and D1 database.

1. Clone this repository, install dependencies, and sign in to Cloudflare with the current cf CLI.

        git clone https://github.com/AnuvindAkral/ping-mvp-cloudflare.git
        cd ping-mvp-cloudflare
        npm install
        cf auth login

2. Create a D1 database named ping-mvp. Copy the database ID returned by Cloudflare.

        cf d1 create --name ping-mvp

3. Add the returned ID to the DB binding in cloudflare.config.ts. Set `PING_PUBLIC_ORIGIN` there to your Worker’s HTTPS origin so decline notices send guests back to your own booking page.

        DB: bindings.d1({ name: "ping-mvp", id: "<YOUR_DATABASE_ID>" }),

4. Apply all migrations before deploying.

        cf d1 migrations apply <YOUR_DATABASE_ID> --dir migrations

5. Create a Turnstile widget and allow the exact workers.dev hostname Cloudflare assigns to this Worker.

6. Create a Google Cloud project for this PING installation. Enable the Gmail API and Google Calendar API, configure the OAuth consent screen, and create an OAuth client for a web application.
   - Add the Worker origin as an authorized JavaScript origin.
   - Add the exact callback URL as an authorized redirect URI: https://<YOUR_WORKER_HOST>/api/google/callback
   - Keep this OAuth client private to your installation. Do not reuse a shared app credential for every person who self-hosts PING.

7. Generate a new admin password and encryption key. Store all production values in a JSON secrets file outside this repository. Keep a secure backup of the encryption key; if it is lost or changed, PING cannot decrypt stored data.

        openssl rand -base64 48
        openssl rand -hex 32

   Use this JSON shape, replacing every placeholder. The encryption key must be exactly 64 hexadecimal characters.

        {
          "PING_ADMIN_PASSWORD": "<NEW_RANDOM_ADMIN_PASSWORD>",
          "PING_TURNSTILE_SITE_KEY": "<TURNSTILE_SITE_KEY>",
          "PING_TURNSTILE_SECRET_KEY": "<TURNSTILE_SECRET_KEY>",
          "PING_GOOGLE_CLIENT_ID": "<GOOGLE_OAUTH_CLIENT_ID>",
          "PING_GOOGLE_CLIENT_SECRET": "<GOOGLE_OAUTH_CLIENT_SECRET>",
          "PING_DATA_ENCRYPTION_KEY": "<64_HEX_CHARACTER_KEY>"
        }

8. Deploy with the secrets file. Do not use the sample Turnstile test keys in production.

        cf deploy --secrets-file /secure/path/ping-secrets.json

9. Visit the Worker URL, open /admin, sign in with the new password, connect Google, import Sent history, and confirm calendar settings. The Google consent screen must include the authorized redirect URL exactly.

Before sharing the booking page, open Settings and replace the default host name, headline, and introduction. The public privacy notice is at /privacy on the same Worker hostname; add that URL to the Google consent-screen privacy policy field.

The guest page includes a custom 404 page, favicon, robots.txt, sitemap.xml, and an Open Graph social preview image. Its `og:url` and `og:image` in `public/index.html` use this repository's current Worker address; update them if you deploy to another hostname. `robots.txt` and `sitemap.xml` are generated from the request hostname.

Cloudflare Web Analytics is available on the free plan. The current deployment has a Web Analytics site configured for its Worker hostname. The guest page asks visitors before loading its page-performance beacon; Cloudflare describes the beacon as collecting timing metrics and not tracking visitors across sites or using personal data. Each self-hosted deployment should create its own Web Analytics site and replace `ANALYTICS_TOKEN` in `public/app.js` with that site's public beacon token. It is a public site identifier, not an API credential. The dashboard records bookings as the booking conversion; the performance beacon does not track time on the page or email opens.

## Google OAuth and Gmail scope

PING asks for Gmail read access to import Sent history and detect thread replies, Gmail send access for one-to-one messages, and Calendar free/busy plus primary-calendar event access. The message body is fetched only when the owner opens a message. The app requests offline access so scheduled sync can run without an open browser.

Google classifies Gmail read access as a restricted scope. A self-hosted user must configure their own OAuth consent screen and credentials. Google may limit test-mode users and may require production verification and a security assessment before an OAuth app is offered broadly. See Google's [scope table](https://developers.google.com/workspace/gmail/api/auth/scopes), [OAuth verification guidance](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification), and [web-server OAuth flow](https://developers.google.com/identity/protocols/oauth2/web-server).

If an OAuth project stays in Testing, Google refresh tokens for these mail and calendar scopes expire after seven days, so the owner must reconnect regularly. For personal use, Google may allow an unverified app with a warning and a user cap. Making one shared OAuth app available to the public can require Google verification and an annual third-party security assessment because Gmail read access is restricted. Each PING host uses their own OAuth project; this repository does not include shared Google credentials. See Google's [OAuth token behavior](https://developers.google.com/identity/protocols/oauth2) and [restricted-scope verification](https://developers.google.com/identity/protocols/oauth2/production-readiness/restricted-scope-verification).

## Privacy and safe use

- One person connects one Google account to one PING deployment. Do not share a deployment with other people's mailboxes.
- Imported messages cannot be measured for opens retroactively. Tracking applies only to new PING sends and is not proof that someone read the message.
- PING sends one message per action. It is not a bulk campaign sender.
- Google Calendar invitations are sent to the guest's email; the guest's own Google settings control whether the event is added automatically.
- Gmail decisions are accepted only from the connected account's Sent folder, with an exact reply command and request ID. Incoming mail claiming to be the owner cannot approve a request. If Google is disconnected or mail delivery fails, pending requests remain visible in the private Meetings dashboard.
- Booking checks email syntax and public mail-routing DNS for the domain (the part after `@`), then sends the Google Calendar invitation to that address. This does not prove the individual mailbox exists. There is no email-code step or calendar file to download; each address can hold up to two upcoming bookings.
- Unsubscribe GET requests only show a confirmation page. A POST records the opt-out. Existing unsubscribe links stay active after Google account changes or disconnects, and opt-outs are retained across account changes.
- Google access tokens, message summaries, and calendar busy windows are encrypted in D1. Keep PING_DATA_ENCRYPTION_KEY private and backed up separately.
- Guest-provided meeting title, agenda, link, and location are also encrypted in D1. Guest name, email, and the original free-form note remain in the existing booking fields.
- Never commit .dev.vars, Cloudflare secrets, personal email, or a local database. The repository ignores development secrets and SQLite files.
- To erase an installation's data, delete its D1 database from Cloudflare. Disconnecting Google clears synced mail and calendar cache but keeps bookings, do-not-contact entries, and existing unsubscribe links so recipients can still opt out.
- D1 Time Travel automatically keeps point-in-time history for up to seven days on the Workers Free plan when the database uses the supported production storage subsystem. This is separate from the PING encryption key: store that key in a secure password manager and make a protected backup. A database restore does not restore a lost key. Verify your database's current storage version and retention from Cloudflare before relying on recovery.
- The Cloudflare Workers dashboard provides request and error metrics. Worker invocation logs stay disabled in this build because URLs can contain one-time OAuth parameters and email-tracking bearer tokens; do not enable raw request logging without confirming those values are redacted. A separate uptime alert and Google Search Console property still require owner-side setup and hostname verification.

## Security review

Read SECURITY_REVIEW.md for the security scope, review process, and current verification results. No code review or automated scan can guarantee that an internet-facing application has no vulnerabilities.

## License

MIT. See LICENSE.
