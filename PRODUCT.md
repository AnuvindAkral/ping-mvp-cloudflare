# PING product decisions

## Initial user
An individual who sends carefully personalized professional outreach and wants to create more useful conversations without managing a heavy CRM. The first user is the builder. Do not optimize for teams, sales automation or mass outreach yet.

## Signature experience
- Connection page: human-first introduction, suggested times, choice of short chat, work, ideas, coffee, or message. Optional portfolio and public project notes later; never force browsing a portfolio before booking.
- Time protection: transparent scheduling policy, calendar reconciliation and manual overrides. Future energy preferences are user-configured, not inferred from private event titles.
- Conversation details (current): recipient can add an optional meeting title, agenda, and secure link/deck; coffee bookings include a place name or Google Maps link. These details travel with the invitation so both people know what they are meeting about.
- Relationship loop: booking -> meeting outcome -> next action -> follow-up. Capture explicit outcomes instead of assuming a booking means a successful meeting.
- Outreach lab (future): tag controlled campaigns, compare positive-reply and held-meeting rates, retain denominators and avoid claiming winners from tiny samples.

## PING outreach tracker
The next release turns PING into a single-owner outreach workspace that anyone can self-host. Each deployment belongs to one person and their own Cloudflare account; people do not share a hosted mailbox or database. The owner may connect one Google account at a time and replace it at any time.

P0: keep public booking, protect a private inbox, sync the owner's Gmail Sent history, send one tracked message at a time through Gmail, show estimated opens and thread replies, use Google Calendar free/busy when offering slots, add accepted bookings to the owner's calendar, and invite the guest. Keep account tokens encrypted and private. Keep booking and email data in the owner's D1 database. Check email syntax and public domain mail-routing DNS at booking; enforce no more than two future active reservations per normalized guest email.

The Sent history import includes messages sent before PING was connected, but those messages cannot have PING open tracking added retroactively. Open tracking is available only for messages sent through PING and is an estimate: image blocking, caching and privacy proxies can hide or simulate a load. Do not use open status as proof that a person read a message.

Google Calendar invitations add the event to the owner's primary calendar and invite the guest. The guest's calendar is controlled by their own Google settings; PING does not access the guest's Google account and cannot force auto-add. Do not offer an .ics download; use the actual Google invitation.

- Guest email is checked for syntax and for public MX (or implicit address) records on the domain. This catches many domain typos, but cannot prove that the individual mailbox exists. Do not send a verification code; the guest receives the actual calendar invitation after booking.
- Allow at most two upcoming booked reservations per normalized email address. Enforce the cap in the booking insert itself; canceled and past meetings do not count. Keep the cap distinct from the host's per-day capacity.
- Encrypt guest-provided agenda, title, links, and location at rest. Send these details to Google Calendar only as required to create or update the invitation.

Each self-hosted user supplies a Google OAuth client for their own deployment. The app requests only Gmail message read/send access and access to the owner's calendar events/free-busy. The project does not include shared credentials or an AI service. Keep sending one-to-one; no bulk campaign sender is in scope.

## Priority
P0: booking trust, Gmail OAuth, Sent history and thread sync, tracked one-to-one sends, calendar availability and invites, secure storage, account replacement, abuse resistance, and reliable cancellation. P1: recipient experience, recovery links, outcomes, and contextual follow-up. P2: attributed outreach and measured experiments. P3: multi-user SaaS only after demand validation.

## Validation hypotheses (targets, not results)
- Median guest time to reserve a slot under 45 seconds in a moderated test.
- Zero overlapping PING reservations in stress tests; zero silently failed external calendar writes.
- Track held meetings and actionable opportunities per 10 comparable outreach messages. Run randomized variants with a common audience and fixed follow-up window; a small batch is exploratory only.
- Measure whether recipient-facing personalization improves booking completion without lowering positive reply rate; compare booking link vs simple reply-first CTA.
- Ask five consenting recipients where they hesitated, whether the page felt personal, and whether the suggested slots reduced effort.
