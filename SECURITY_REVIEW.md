# PING security review

**Status:** Preliminary source review only; the requested full security audit is incomplete. No confirmed exploit was established by the preliminary review, but this is not a security clearance or a claim that the live service cannot be hacked. The app is deployed on Cloudflare and its unauthenticated admin dashboard route returned an authentication error. Production Google OAuth authorization remains pending.

## Scope and method

Reviewed `src/`, `public/`, D1 migrations, Cloudflare configuration, package manifests, tests, and setup documentation. The review focused on public and admin API boundaries, guest booking capabilities, OAuth/PKCE, Gmail and Calendar data handling, browser rendering, SQL, request limits, secrets, and deployment configuration.

The security checklist included authentication, authorization/IDOR, SQL injection, XSS, CSRF, CORS, OAuth state binding, secret handling, data exposure, and resource-abuse paths. It was based on the [Claude-BugHunter](https://github.com/elementalsouls/Claude-BugHunter) security classes and [Alibaba OpenCode Review](https://github.com/alibaba/open-code-review) delegated review rules. OpenCode Review's CLI selected source files and resolved its review rules; the host model performed the source analysis. Its separate native LLM scan mode was not used.

No live endpoints, Cloudflare control-plane operations, Gmail/Calendar APIs, production accounts, or attack traffic were used for this review.

## Controls verified in source

| Area | Result |
| --- | --- |
| Admin access | Admin routes require a 32+ character Cloudflare secret, a random HMAC-signed session, and a live D1 session row. The cookie is `Secure`, `HttpOnly`, host-only, `SameSite=Strict`, and expires after 12 hours. Logout revokes the current session. |
| Guest booking access | Booking management uses a random 256-bit bearer token; D1 stores only its SHA-256 hash. Guest endpoints return booking time and type, not names, email, notes, or token hashes. Slot collision checks run again in conditional D1 writes. |
| CSRF and CORS | POST API requests require an exact same-origin `Origin`. No permissive CORS headers are returned. |
| OAuth and credentials | OAuth state is random, hashed in D1, one-time, short-lived, and tied to the initiating admin session. PKCE uses S256. Google tokens, the PKCE verifier, Gmail summaries, and Calendar busy ranges are encrypted with AES-GCM. Browser responses do not contain provider tokens. |
| API and database input | JSON bodies are streamed and capped at 16 KiB. Request fields are validated, and SQL values use bound parameters. Error responses omit stack traces and exception text. |
| Browser output | Dynamic user and mail text is rendered through DOM `textContent`; app code has no `innerHTML`, `document.write`, or `eval`. Static assets and API responses use a restrictive CSP and framing protection. |
| Abuse controls | Booking and message submission fail closed when Turnstile is missing or invalid. Production rejects Turnstile's demo keys. All read, write, authentication, admin, and email request limiters are declared in `cloudflare.config.ts`; the Worker now also fails closed if a limiter binding is missing. |
| Provider response handling | Google JSON responses are streamed with a 2 MiB cap, Turnstile responses with a 16 KiB cap, and Gmail MIME traversal is bounded to 128 parts and 24 levels. Oversized or malformed bodies fail without returning provider content. |
| Email opt-out | Tracking stores only a hash of the random token and does not store visitor IP or user-agent. HEAD requests do not record opens. Unsubscribe GET is read-only; POST records a keyed recipient hash. Do-not-contact records and previously issued opt-out links remain usable after account changes or disconnect. |
| Cloudflare storage | Booking/contact fields are available only through the admin-protected Worker APIs. Cloudflare documents D1 encryption at rest and TLS in transit. PING additionally encrypts Google tokens, mail summaries, and Calendar busy ranges. Booking and visitor-message fields are not application-encrypted inside D1. |

## Checks run

- Earlier workspace run: **71 tests passed** and the build passed before this review's final outreach changes. Current verification must be recorded in the run-specific report, because those earlier results do not cover later edits.
- Gitleaks: **no leaks found** in the project scan.
- `npm audit --audit-level=high`: **passed**, with 0 reported vulnerabilities.
- OpenCode Review: delegated file selection and rule resolution completed for Worker, OAuth, mail, Calendar, browser, configuration, migrations, and tests. No native scan was run through an external model provider.

## Remaining validation and hardening

- Production D1 migrations and Worker deployment completed. The Cloudflare dashboard settings, binding values, Turnstile hostname/action, TLS behavior, secret rotation, and observability configuration still need owner-side verification; code and deployment success do not prove these are configured as intended.
- No public browser session, live Google OAuth, Gmail send, Calendar invitation, or production-D1 test was performed. Google classifies Gmail read access as restricted; each self-hosted owner needs their own OAuth project and may need Google's verification and security assessment before broad distribution. See the setup notes in `README.md`.
- Booking names, email addresses, notes, and visitor messages are stored as ordinary D1 values. Cloudflare's D1 encryption protects provider storage, while app-level encryption is currently applied only to Google tokens, mail summaries, and Calendar busy ranges. Restrict Cloudflare account access and avoid sensitive visitor notes.
- Google API response bounds reduce malformed or unusually large provider data exposure. Full Gmail message bodies are fetched on demand and returned to the authenticated owner over HTTPS; PING does not persist those bodies in D1.
- Cloudflare's Worker rate limiting is an abuse control rather than a global, exact quota. Check current [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [D1 limits and pricing](https://developers.cloudflare.com/d1/platform/limits/) before opening a public instance.
- No complete OS sandbox with explicit CPU, memory, process, file-size, disk, and wall-clock caps was available for this pass. The local tests and build completed, but they are ordinary workspace checks rather than isolated penetration-test evidence. No live service or Python development server was started.

No source-grounded exploit was confirmed in this pass. That result applies only to the reviewed source and test fixtures; it does not establish that deployed secrets, account permissions, or runtime settings are correct.

See the dated run report under `/Users/anuvindmac/Documents/DIY Setup/security-reviews/` for current scope, blockers, and findings. The full audit could not meet its required OS-isolated execution controls, so target-controlled test/build execution was not used as security evidence.
