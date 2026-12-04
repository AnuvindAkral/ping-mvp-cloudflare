# PING MCP and email tracking

## Current behavior

- PING can prepare up to 30 personalized, separately tracked Gmail drafts from the first 30 active contacts. You can edit and send them in Gmail on desktop or phone.
- PING matches each draft to Gmail Sent during its scheduled sync. It keeps the message content encrypted in D1 and shows sent, tracked, reply, and first-open-signal counts in the admin dashboard.
- A valid tracked Gmail draft image request triggers a rate-limited Gmail Sent sync. The dashboard checks for new signals every 15 seconds while it is open. Desktop notifications require the owner to opt in and the dashboard to remain open.
- The email CSV export is paginated and includes recipient, sender, subject, content or available preview, send time, tracking status, first open signal, and reply time.

The connected Gmail account controls the sender address. Gmail permits the default account and sender identities configured in that account; PING cannot impersonate an arbitrary From address. Keep the tiny PING tracking image when editing a draft. If it is removed, that message will not be tracked.

An open is the first request PING receives for a per-message image. Gmail and other providers may fetch images through proxies, sometimes before a person opens a message. A client may also block the image. The timestamp is therefore a useful follow-up hint, not proof that a person read the message. Pixel requests cannot measure time spent reading. Arbitrary emails composed directly in Gmail do not get a unique PING marker; the portable starting point is to prepare a PING draft and then send it from Gmail.

## MCP direction

Build a remote, Streamable HTTP MCP server on Cloudflare Workers so clients that support remote MCP can connect to a PING instance. Keep the tool server separate from the admin browser session and Google OAuth tokens. Cloudflare's current remote MCP guidance recommends OAuth 2.1 authorization for authenticated servers; an unauthenticated public MCP server would let strangers use every exposed tool. See [Cloudflare remote MCP servers](https://developers.cloudflare.com/agents/model-context-protocol/guides/remote-mcp-server/) and [authorization](https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/).

Suggested first tools:

1. `prepare_tracked_drafts` — take a bounded recipient list (up to 30) and approved template; return draft IDs and any skipped rows. Never send as a side effect.
2. `send_tracked_email` — show the exact recipient, sender account, subject, and body, then send only after the MCP client has presented an explicit confirmation. Require an idempotency key and enforce PING's per-minute and daily send caps.
3. `search_sent_email` and `get_sent_email` — return only the connected owner's messages and tracking timestamps. Do not return Google tokens or raw tracking tokens.
4. `email_stats` and `export_email_history` — expose counts and bounded cursor pages; keep message content encrypted at rest.
5. Later, `find_meeting_times` and `create_meeting` — keep scheduling tools separately scoped so a mail-only agent cannot change calendars.

Use OAuth scopes such as `email:draft`, `email:send`, `email:read`, and `calendar:write`, with a consent screen that explains the specific access. Each self-hosted PING should authorize its own Gmail account and issue its own MCP grants. Do not put a shared PING admin password, Google refresh token, or all-powerful static bearer token in an LLM connector. Keep send confirmation visible to the person using the client; the model must not be able to grant itself approval.

## Notification options

- **Now:** dashboard polling with an opt-in browser notification while the PING page is open. This is simple and inexpensive, but the browser may throttle background timers.
- **Next:** Web Push with a per-install VAPID key, an explicit browser subscription, encrypted subscription records, and unsubscribe/revoke controls. It can notify when the dashboard is closed without a paid push vendor, though browser push services still deliver the notification and open pixels remain inherently approximate.
- **Alternative:** a Durable Object WebSocket can deliver signals quickly to connected dashboards. It does not notify a closed browser and is more involved to operate.

Do not promise “the moment they read it.” Promise only “PING received an image request at this time,” and label notification timestamps as estimates.

## Limits to keep visible

- Gmail read receipts are not an equivalent replacement for tracking pixels on personal Gmail; Workspace read receipts depend on administrator policy and recipient action. See [Google's read-receipt guidance](https://support.google.com/mail/answer/9413651?hl=en-3).
- A Gmail compose add-on can add a tracking marker to messages composed in Gmail on supported surfaces, but Google documents mobile compose restrictions for add-ons. See [Gmail compose add-ons](https://developers.google.com/workspace/add-ons/gmail/extending-compose-ui) and [Workspace add-on restrictions](https://developers.google.com/workspace/add-ons/guides/workspace-restrictions).
- Cloudflare free plans have quotas and product limits that can change. “Free” does not mean unlimited or guaranteed indefinitely. Check current [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) before increasing sync or notification frequency.
