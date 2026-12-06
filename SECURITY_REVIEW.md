# PING security and launch review

**Status: Incomplete.** This is a source review and account-configuration check, not a security clearance. No confirmed unauthorized data access was established. The booking race and production routing fixes are deployed. On 2026-12-06, the connected Cloudflare user's two-factor authentication was enabled, but account-wide enforcement and Cloudflare Access for the admin paths were not enabled. Production Worker secret binding names were checked without reading values; all six required bindings are present.

## Scope

Reviewed the Worker/API, login and OAuth, D1 queries and migrations, Gmail/Calendar calls, email tracking and unsubscribe, browser rendering, Cloudflare configuration, static site metadata, tests and setup notes. The review was source-first. No attack traffic was sent to the live service, and no production database rows or secrets were read.

The app is a single-owner Worker with D1. It does not implement GraphQL, SAML, Microsoft/Apple login, app-level 2FA, checkout/payments, file uploads, WebSockets, templates that execute code, XML parsing, or multi-tenant row-level security. Those examples do not currently identify reachable PING attack surfaces.

## Controls visible in source

- Admin API routes require a signed session tied to an unexpired D1 session row. The cookie is `Secure`, `HttpOnly`, `SameSite=Strict`, host-only, and expires after 12 hours. Mutating POSTs require the exact request origin.
- Guest management links use random 256-bit bearer tokens; D1 stores their SHA-256 hashes. Public booking and message forms require Turnstile, and the Worker enforces body-size and field bounds.
- SQL uses prepared statements and bound values. Browser content from contacts, bookings and email is rendered with DOM text APIs, not `innerHTML`.
- OAuth state is hashed, short-lived, one-use and tied to the initiating session; PKCE uses S256. Google tokens, Gmail summaries and Calendar busy ranges are AES-GCM encrypted. Provider responses are size-bounded.
- Open tracking stores only a token hash and the first estimated image-open time; it does not store visitor IP or user-agent. Unsubscribe GET is read-only; opt-out POST records a keyed recipient hash.
- Request limits and Turnstile fail closed when bindings/configuration are missing. Cloudflare rate-limit bindings are approximate per-location controls, not a strict global request ceiling.
- Worker request logs are disabled. This avoids retaining URL parameters that can contain OAuth codes/state or email tracking and unsubscribe bearer tokens. Keep them disabled unless logs are configured to redact those values.

## Findings and changes in this working copy

1. **Stale concurrent reschedule could overwrite a newer choice.** The update checked the booking token and availability but did not assert the original start time still matched the row read earlier. A second in-flight reschedule with the same valid guest link could therefore replace the first result. The conditional update now includes the expected original start time, so only the first write can succeed. The regression test passes and the fix is deployed.
2. **The website was missing launch basics.** Added a custom 404 page, favicon, terms page, hostname-specific `robots.txt` and `sitemap.xml`, and a compressed 1200 × 630 social preview image. The SEO hostname and image URL in `public/index.html` must be changed when self-hosters deploy under another hostname.
3. **Visitor analytics had not been set up.** A Cloudflare Web Analytics site was created for the current Worker hostname. The source asks before loading its performance beacon and offers a privacy choice in the footer. Analytics records page-load performance only; it does not measure time on page, individual email opens, or booking conversion events. A confirmed booking is already saved in the owner's booking data. This code is deployed.
4. **No simple health endpoint existed.** Added `/healthz`, which performs a bounded `SELECT 1` and returns no application data, plus a passing regression test. It is deployed and routed to the Worker. The live fetch check was declined because the endpoint is intentionally disallowed by `robots.txt`.
5. **The style policy allowed inline CSS.** Removed inline CSS from the unsubscribe page, moved its small presentation rules into a same-origin stylesheet, and removed `style-src 'unsafe-inline'` from the Worker, static asset, and unsubscribe response policies. The resulting policies allow same-origin styles only where needed. The production build succeeded and this version is deployed.
6. **Static asset settings sent the homepage and Worker-only paths to 404s.** Changed HTML path handling to the default canonical routing, and routed API, unsubscribe, health, and site-discovery paths through the Worker. The corrected homepage and sitemap were verified on the live workers.dev hostname.

## Account and data risks still open

- Cloudflare API inspection on 2026-12-06 showed two-factor authentication enabled for the signed-in user, while account-wide enforcement was disabled. Cloudflare Access is not enabled for this account, so the admin sign-in page is publicly reachable; private admin data still requires the application password and signed session. Protecting only the admin paths with Access requires Zero Trust onboarding.
- The production Worker has the six required secret binding names (`PING_ADMIN_PASSWORD`, Turnstile site and secret keys, Google client ID and secret, and the data encryption key). Only binding names were inspected; values were not fetched or printed. This confirms presence, not correctness or successful OAuth/Turnstile operation.
- Booking names, email addresses, notes and visitor messages are ordinary D1 values, not app-encrypted. Restrict Cloudflare account access and avoid putting sensitive details in booking notes.
- D1 Time Travel provides up to seven days of point-in-time recovery on the Workers Free plan for supported production storage. The current database storage version and retention were not checked. The PING encryption key is separate; back it up securely or encrypted records may become unreadable after a key loss.
- Native Worker rate limiting is approximate and resets by Cloudflare location. It reduces abuse but does not guarantee a strict global DDoS or quota ceiling. Cloudflare's network-level protections and account settings were not audited.
- A user-facing choice is now in place for Web Analytics. Cloudflare describes its beacon as using timing metrics and not personal data or cross-site tracking. Each clone must create its own Web Analytics site and replace the public beacon identifier in `public/app.js`; that identifier is intended to be public and is not an API credential.
- Search Console verification, external uptime alerts, domain email SPF/DKIM, account-level backups/restore readiness, Google production OAuth verification, and current Worker/D1 binding values require owner-side setup or verification. The repository cannot prove those account settings.
- There is no checkout or payment path. PING sends one reviewed message per action; it is not an automated bulk campaign sender. Email opens are estimates and do not show reading duration or what a recipient viewed.

## Validation status

The latest local run passed all 93 tests and the Cloudflare production build; `git diff --check` passed. Release commit `ffcaebb` is on GitHub. Cloudflare deployment `ebe654fc-8c4c-49ae-a4d6-9c72f0ba0151` serves version `9a016d05-b6dc-48de-bb8c-beb4f3d725f6` to 100% of traffic. The live guest booking steps and public admin sign-in page were inspected in a browser without creating a booking. The production database reported one connected Google account row and three confirmed bookings, without disclosing their contents. Real booking, Google invitation, OAuth refresh, Turnstile, and notification flows were not exercised against production. Independent review, formal coverage ledger and report validators remain incomplete. No conclusion here proves that the deployed service cannot be hacked or that there are no data leaks.

The source review is recorded in this file. Re-run the tests, build, rendered browser checks and account review after the changes are executed in the required isolated environment.
