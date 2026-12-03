const app = document.querySelector("#app");

const el = (tag, text, cls) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
};
const add = (parent, ...children) => (parent.append(...children), parent);
const field = (parent, label, type, value = "") => {
  const wrapper = el("label", label);
  const input = el(type === "textarea" ? "textarea" : "input");
  if (type !== "textarea") input.type = type;
  input.value = value;
  wrapper.append(input);
  parent.append(wrapper);
  return input;
};
const select = (parent, label, options) => {
  const wrapper = el("label", label);
  const control = el("select");
  for (const [value, text] of options) {
    const option = el("option", text);
    option.value = value;
    control.append(option);
  }
  wrapper.append(control);
  parent.append(wrapper);
  return control;
};
const btn = (text, handler, cls) => {
  const button = el("button", text, cls);
  button.type = "button";
  button.onclick = handler;
  return button;
};

async function api(path, data) {
  const options = { credentials: "same-origin", cache: "no-store", headers: { Accept: "application/json" } };
  if (data !== undefined) {
    options.method = "POST";
    options.headers["Content-Type"] = "application/json";
    options.body = JSON.stringify(data);
  }
  const response = await fetch(path, options);
  const body = response.status === 204 ? {} : await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || "Request failed.");
    error.status = response.status;
    throw error;
  }
  return body;
}

const fmt = (timestamp) => new Date(timestamp * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const localDay = (date, zone) => new Intl.DateTimeFormat("en-CA", {
  timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit",
}).formatToParts(date).filter((part) => ["year", "month", "day"].includes(part.type))
  .reduce((out, part) => (out[part.type] = part.value, out), {});
const dayStr = (date, zone) => {
  const parts = localDay(date, zone);
  return `${parts.year}-${parts.month}-${parts.day}`;
};

function ics(booking) {
  const icsDate = (timestamp) => new Date(timestamp * 1000).toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "");
  const text = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//PING//Cloudflare MVP//EN", "BEGIN:VEVENT",
    `UID:${booking.id}@ping.local`, `DTSTAMP:${icsDate(Date.now() / 1000)}`,
    `DTSTART:${icsDate(booking.start)}`, `DTEND:${icsDate(booking.end)}`,
    "SUMMARY:Conversation with the host", "DESCRIPTION:Contact the host to arrange meeting details.",
    "END:VEVENT", "END:VCALENDAR", "",
  ].join("\r\n");
  const link = el("a");
  link.href = URL.createObjectURL(new Blob([text], { type: "text/calendar" }));
  link.download = "ping-meeting.ics";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function waitForTurnstile() {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      if (window.turnstile) {
        clearInterval(timer);
        resolve(window.turnstile);
      } else if (Date.now() - started > 10000) {
        clearInterval(timer);
        reject(new Error("Spam protection did not load. Check your connection and try again."));
      }
    }, 100);
  });
}

async function mountChallenge(parent, siteKey, action, onToken, onError) {
  if (!siteKey) throw new Error("Spam protection is not configured.");
  const slot = el("div", undefined, "turnstile-slot");
  parent.append(slot);
  const turnstile = await waitForTurnstile();
  if (!slot.isConnected) return null;
  return turnstile.render(slot, {
    sitekey: siteKey,
    action,
    callback: onToken,
    "expired-callback": () => onToken(""),
    "error-callback": () => {
      onToken("");
      onError("Spam protection could not be verified. Reload the check and try again.");
    },
    theme: "light",
  });
}

function showTopError(message) {
  app.replaceChildren(el("p", message, "error"));
}

async function publicPage() {
  const info = await api("/api/info");
  const hostName = info.hostName || "PING host";
  const initials = hostName.split(/\s+/).filter(Boolean).slice(0, 2).map((part) => part[0]).join("").toUpperCase().slice(0, 2);
  document.title = hostName + " · PING";
  app.replaceChildren();
  const layout = el("div", undefined, "layout");
  const intro = el("section", undefined, "panel");
  const form = el("section", undefined, "panel");
  add(app, layout);
  add(layout, intro, form);
  add(intro,
    el("div", initials || "P", "avatar"),
    el("p", hostName, "eyebrow"),
    el("h1", info.pageTitle || "Make room for a good conversation."),
    el("p", info.pageIntro || "An opportunity, an idea, or just something interesting. Let’s make time for it."),
    el("div", "Your contact details stay in the host’s private PING deployment. When Google Calendar is connected, bookings are added to the host’s calendar and an invitation is emailed to you. Turnstile checks submissions; this page has no analytics.", "notice"),
  );

  let kind = "work";
  let chosen = null;
  let requestNumber = 0;
  let activeWidget = null;
  let challengeToken = "";
  const choices = el("div", undefined, "choices");
  add(form, el("h2", "How would you like to connect?"), choices);
  const body = el("div");
  form.append(body);
  const pick = (nextKind) => {
    if (activeWidget && window.turnstile) window.turnstile.remove(activeWidget);
    activeWidget = null;
    challengeToken = "";
    kind = nextKind;
    chosen = null;
    for (const choice of choices.children) choice.classList.toggle("selected", choice.dataset.kind === kind);
    draw();
  };
  for (const [type, [title, minutes]] of Object.entries(info.types)) {
    const choice = btn(title, () => pick(type));
    choice.dataset.kind = type;
    choice.append(el("small", `${minutes} minutes`));
    choices.append(choice);
  }
  const messageChoice = btn("Just a message", () => pick("message"));
  messageChoice.dataset.kind = "message";
  choices.append(messageChoice);

  async function draw() {
    body.replaceChildren();
    let channel = null;
    let day = null;
    let slotList = null;
    let selection = null;
    const error = el("p", "", "error");
    if (kind !== "message") {
      channel = select(body, "Meeting format", kind === "coffee"
        ? [["in-person", "In person · location to agree"]]
        : [["video", "Video call · link to agree"], ["phone", "Phone / voice chat · details to agree"]]);
      day = field(body, `Date (${info.zone})`, "date", dayStr(new Date(), info.zone));
      day.min = day.value;
      day.max = dayStr(new Date(Date.now() + (info.horizon - 1) * 86400000), info.zone);
      const suggested = el("div", undefined, "suggested");
      body.append(suggested);
      const currentKind = kind;
      api(`/api/suggested?${new URLSearchParams({ kind })}`).then((result) => {
        if (!suggested.isConnected || kind !== currentKind) return;
        suggested.replaceChildren(el("p", "FIRST AVAILABLE · NEXT THREE DAYS", "eyebrow"));
        for (const item of result.suggested) {
          suggested.append(btn(fmt(item.start), () => { day.value = item.day; load(item.start); }));
        }
      }).catch(() => {});
      const visitorZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      body.append(el("p", `Times are displayed in ${visitorZone}. Dates use the host’s time zone.`, "muted"));
      slotList = el("div", undefined, "slots");
      selection = el("p", "Choose a time.", "muted");
      add(body, slotList, selection);
      const load = async (preferred = null) => {
        chosen = null;
        const currentRequest = ++requestNumber;
        slotList.replaceChildren(el("p", "Checking…"));
        selection.textContent = "Choose a time.";
        try {
          const result = await api(`/api/slots?${new URLSearchParams({ day: day.value, kind })}`);
          if (currentRequest !== requestNumber || !slotList.isConnected) return;
          slotList.replaceChildren();
          if (!result.slots.length) slotList.append(el("p", "No slots available. Try another date."));
          for (const timestamp of result.slots) {
            const choice = btn(fmt(timestamp), () => {
              chosen = timestamp;
              selection.textContent = `Selected: ${fmt(timestamp)}`;
              for (const child of slotList.children) child.classList.toggle("selected", child === choice);
            });
            slotList.append(choice);
            if (timestamp === preferred) choice.click();
          }
        } catch (problem) {
          slotList.replaceChildren(el("p", problem.message, "error"));
        }
      };
      day.onchange = () => load();
      load();
    } else {
      requestNumber += 1;
      body.append(el("p", "No meeting required. Send a note.", "muted"));
    }

    const name = field(body, "Your name", "text");
    const email = field(body, "Email", "email");
    const notes = field(body, "What should we talk about?", "textarea");
    const challengeState = el("p", "Complete the spam check before sending.", "muted");
    body.append(challengeState);
    try {
      activeWidget = await mountChallenge(body, info.siteKey, kind === "message" ? "message" : "booking",
        (token) => { challengeToken = token; challengeState.textContent = token ? "Spam check complete." : "Complete the spam check before sending."; },
        (message) => { error.textContent = message; });
    } catch (problem) {
      error.textContent = problem.message;
    }
    const submit = btn(kind === "message" ? "Send message" : "Reserve this time", async () => {
      error.textContent = "";
      submit.disabled = true;
      try {
        const payload = { name: name.value, email: email.value, notes: notes.value, turnstileToken: challengeToken };
        if (!challengeToken) throw new Error("Complete the spam check first.");
        if (kind === "message") {
          await api("/api/message", payload);
          body.replaceChildren(el("h2", "Message saved"), el("p", "Your message is in the private inbox."));
          return;
        }
        if (!chosen) throw new Error("Choose an available time first.");
        const booking = await api("/api/book", { ...payload, kind, start: chosen, channel: channel.value });
        body.replaceChildren(
          el("h2", "Time reserved"),
          el("p", `${fmt(booking.start)} – ${fmt(booking.end)}`),
          el("p", booking.calendarSync === "synced" ? "A Google Calendar invitation was sent to your email." : booking.calendarSync === "failed" ? "Your time is reserved, but the host’s calendar could not be updated." : "Your time is reserved. The host can connect a calendar to send an invitation.", "notice"),
          btn("Add to your calendar (.ics)", () => ics(booking)),
        );
        if (booking.meetLink) {
          const meet = el("a", "Open Google Meet");
          meet.href = booking.meetLink;
          meet.target = "_blank";
          meet.rel = "noopener noreferrer";
          body.append(meet);
        }
        body.append(btn("Cancel reservation", async () => {
          try {
            const cancelled = await api("/api/cancel", { id: booking.id, token: booking.token });
            body.replaceChildren(el("h2", "Reservation cancelled"),
              el("p", cancelled.calendarSync === "failed"
                ? "Your reservation is cancelled, but the host’s calendar could not be updated. Please contact the host."
                : cancelled.calendarSync === "removed" ? "The host’s calendar invitation was removed."
                  : "Your reservation is cancelled."));
          } catch (problem) {
            body.append(el("p", problem.message, "error"));
          }
        }));
        const manageLink = el("a", "Save this private manage / reschedule link");
        manageLink.href = `/manage#${encodeURIComponent(booking.id)}:${encodeURIComponent(booking.token)}`;
        body.append(manageLink);
      } catch (problem) {
        error.textContent = problem.message;
        if (activeWidget && window.turnstile) {
          window.turnstile.reset(activeWidget);
          challengeToken = "";
        }
      } finally {
        submit.disabled = false;
      }
    }, "primary");
    add(body, submit, error);
  }
  pick(kind);
}

async function adminPage() {
  document.body.classList.add("private-app");
  const headerTag = document.querySelector(".tag");
  if (headerTag) headerTag.textContent = "Private workspace";
  try {
    await dashboard();
    return;
  } catch (problem) {
    if (problem.status !== 401) {
      showTopError(problem.message);
      return;
    }
  }
  app.replaceChildren();
  const panel = el("section", undefined, "panel auth-panel");
  app.append(panel);
  add(panel, el("p", "PING / PRIVATE", "eyebrow"), el("h1", "Your workspace."),
    el("p", "Sign in to manage your outreach and meetings.", "muted"));
  const password = field(panel, "Admin password", "password");
  password.autocomplete = "current-password";
  password.minLength = 32;
  const error = el("p", "", "error");
  add(panel, btn("Sign in", async () => {
    error.textContent = "";
    try {
      await api("/api/auth/login", { password: password.value });
      password.value = "";
      await dashboard();
    } catch (problem) {
      password.value = "";
      error.textContent = problem.message;
    }
  }, "primary"), error, el("p", "Your password is stored as a Cloudflare secret.", "fine-print"));
}

async function dashboard() {
  const data = await api("/api/admin/dashboard");
  const headerTag = document.querySelector(".tag");
  if (headerTag) headerTag.textContent = data.google.connected ? data.google.email : "Private workspace";
  app.replaceChildren();
  const shell = el("div", undefined, "dashboard");
  const sidebar = el("aside", undefined, "dash-side");
  const main = el("section", undefined, "dash-main");
  const topbar = el("div", undefined, "dash-top");
  const content = el("div", undefined, "dash-content");
  add(shell, sidebar, main);
  add(main, topbar, content);
  app.append(shell);

  const views = ["Overview", "Emails", "Meetings", "Availability", "Settings"];
  let view = "Overview";
  let importCursor = "";
  let selectedEmail = "";
  let bannerText = new URLSearchParams(location.search).get("google") || "";
  const nav = el("nav", undefined, "dash-nav");
  sidebar.append(el("a", "ping.", "side-logo"), el("p", "WORKSPACE", "side-label"));
  for (const item of views) {
    const button = btn(item, () => { view = item; selectedEmail = ""; draw(); }, "nav-item");
    button.dataset.view = item;
    nav.append(button);
  }
  sidebar.append(nav);
  const sideStatus = el("div", undefined, "side-status");
  sidebar.append(sideStatus);

  function panel(title, subtitle = "") {
    const box = el("section", undefined, "panel dash-panel");
    const heading = el("div", undefined, "panel-heading");
    heading.append(el("h2", title));
    if (subtitle) heading.append(el("p", subtitle, "muted"));
    box.append(heading);
    return box;
  }

  function pill(label, status = "") {
    return el("span", label, "pill" + (status ? " " + status : ""));
  }

  function emailState(email) {
    if (email.repliedAt) return ["Reply received", "good"];
    if (email.openedAt) return ["Opened · estimate", "warm"];
    if (email.tracked) return ["Sent with PING", "plain"];
    return ["Imported · no open data", "plain"];
  }

  function emailRow(email) {
    const row = btn("", async () => {
      selectedEmail = email.id;
      view = "Emails";
      draw();
      try {
        const detail = await api("/api/admin/emails/" + encodeURIComponent(email.id));
        if (selectedEmail === email.id) showDetail(detail);
      } catch (problem) { bannerText = problem.message; draw(); }
    }, "email-row");
    const copy = el("div", undefined, "email-copy");
    copy.append(el("strong", email.subject || "(no subject)"),
      el("span", email.to || "Recipient unavailable"),
      el("p", email.snippet || "No preview text.", "muted"));
    const meta = el("div", undefined, "email-meta");
    const status = emailState(email);
    meta.append(pill(status[0], status[1]), el("time", fmt(email.sentAt)));
    if (email.openedAt) meta.append(el("small", "Opened " + fmt(email.openedAt)));
    if (email.repliedAt) meta.append(el("small", "Reply " + fmt(email.repliedAt)));
    row.append(copy, meta);
    return row;
  }

  function meetingRow(booking) {
    const row = el("article", undefined, "meeting-row");
    const stamp = new Date(booking.start * 1000);
    const when = el("div", undefined, "meeting-time");
    when.append(el("strong", stamp.toLocaleDateString(undefined, { month: "short", day: "numeric" })),
      el("span", stamp.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })));
    const person = el("div", undefined, "meeting-copy");
    person.append(el("strong", booking.name + " · " + (booking.kind || "meeting")),
      el("span", booking.email + " · " + (booking.channel || "")));
    const synced = booking.calendar_sync_status === "synced";
    const failed = booking.calendar_sync_status === "failed";
    row.append(when, person, pill(synced ? "Calendar synced" : failed ? "Needs calendar sync"
      : data.google.connected ? "Not on calendar" : "Calendar off", synced ? "good" : failed ? "warm" : "plain"));
    if (failed && data.google.connected) {
      row.append(btn("Retry", async () => {
        try {
          await api("/api/admin/bookings/" + encodeURIComponent(booking.id) + "/calendar-sync", {});
          await refresh();
        } catch (problem) { bannerText = problem.message; draw(); }
      }, "text-button"));
    }
    return row;
  }

  function draw() {
    content.replaceChildren();
    topbar.replaceChildren();
    const mobile = el("div", undefined, "mobile-nav-label");
    mobile.append(el("span", "PING"), el("span", view));
    topbar.append(mobile, btn("Sign out", async () => {
      try { await api("/api/auth/logout", {}); location.href = "/admin"; }
      catch (problem) { bannerText = problem.message; draw(); }
    }, "text-button"));
    for (const item of nav.children) {
      const chosen = item.dataset.view === view;
      item.classList.toggle("active", chosen);
      item.setAttribute("aria-current", chosen ? "page" : "false");
    }
    sideStatus.replaceChildren(
      el("span", data.google.connected ? "Google connected" : "Google not connected", "side-status-title"),
      el("span", data.google.connected ? data.google.email : "Connect Gmail and Calendar in Settings.", "side-status-copy"));
    if (bannerText) {
      const messages = {
        connected: "Google account connected.",
        denied: "Google access was not granted.",
        expired: "Google sign-in expired. Try again.",
        "sign-in": "Sign in again, then connect Google.",
      };
      content.append(el("div", messages[bannerText] || bannerText, "notice-banner"));
      bannerText = "";
      history.replaceState(null, "", "/admin");
    }
    if (!data.google.connected) {
      const banner = el("div", undefined, "connect-banner");
      const text = el("div");
      text.append(el("strong", "Connect Google to sync mail and meetings."),
        el("p", "Your account stays in this PING deployment.", "muted"));
      banner.append(text, btn("Open settings", () => { view = "Settings"; draw(); }, "secondary"));
      content.append(banner);
    }
    if (view === "Overview") drawOverview();
    else if (view === "Emails" && selectedEmail) return;
    else if (view === "Emails") drawEmails();
    else if (view === "Meetings") drawMeetings();
    else if (view === "Availability") drawAvailability();
    else drawSettings();
  }

  function heading(kicker, title, detail, actions = []) {
    const row = el("div", undefined, "section-heading");
    const copy = el("div");
    copy.append(el("p", kicker, "eyebrow"), el("h1", title));
    if (detail) copy.append(el("p", detail, "muted"));
    const controls = el("div", undefined, "heading-actions");
    controls.append(...actions);
    row.append(copy, controls);
    content.append(row);
  }

  function drawOverview() {
    heading("YOUR WORKSPACE", "Outreach, kept in view.", "Email activity and meetings from your connected account.");
    const sent = data.emails || [];
    const upcoming = (data.bookings || []).filter((b) => b.status === "booked" && b.start >= Date.now() / 1000);
    const metrics = el("div", undefined, "metric-grid");
    const items = [
      ["Recent emails", String(sent.length), "Latest messages in PING"],
      ["Replies", String(sent.filter((m) => m.repliedAt).length), "Across loaded messages"],
      ["Open estimates", String(sent.filter((m) => m.openedAt).length), "Images can be blocked or prefetched"],
      ["Upcoming meetings", String(upcoming.length), "Confirmed reservations"],
    ];
    for (const [label, value, hint] of items) {
      const card = el("article", undefined, "metric-card");
      card.append(el("span", label, "metric-label"), el("strong", value, "metric-value"), el("small", hint, "metric-hint"));
      metrics.append(card);
    }
    content.append(metrics);
    if ((data.pendingSends || []).length) {
      const warning = panel("Check Gmail before retrying", "PING could not confirm the result of a send.");
      data.pendingSends.forEach((item) => {
        const row = el("div", undefined, "setting-row");
        row.append(el("strong", item.subject), el("span", "To " + item.to + " · started " + fmt(item.created)));
        warning.append(row);
      });
      warning.append(el("p", "Open the Gmail Sent folder before sending again. PING will not repeat a message with an uncertain result.", "fine-print"));
      content.append(warning);
    }
    const grid = el("div", undefined, "content-grid");
    const recent = panel("Recent sent mail", "Imported history and messages sent through PING.");
    if (sent.length) {
      sent.slice(0, 5).forEach((m) => recent.append(emailRow(m)));
      recent.append(btn("Open sent mail", () => { view = "Emails"; draw(); }, "text-button"));
    } else recent.append(el("p", data.google.connected ? "Import your Sent history to start the list." : "Connect Google to import Sent history.", "muted"));
    const next = panel("Next meetings", "Confirmed reservations from your booking page.");
    if (upcoming.length) upcoming.slice(0, 4).forEach((b) => next.append(meetingRow(b)));
    else next.append(el("p", "No upcoming meetings.", "muted"));
    grid.append(recent, next);
    content.append(grid);
    if (data.calendarError) content.append(el("p", "Google Calendar could not load. Try again from Meetings.", "notice-banner"));
    if ((data.messages || []).length) {
      const inbox = panel("Visitor notes", "Messages left on your PING page.");
      data.messages.slice(0, 3).forEach((m) => {
        const row = el("article", undefined, "inbox-row");
        row.append(el("strong", m.name + " · " + m.email), el("p", m.notes), el("small", fmt(m.created), "muted"));
        inbox.append(row);
      });
      content.append(inbox);
    }
  }

  function showDetail(email) {
    content.replaceChildren();
    const box = panel(email.subject || "(no subject)");
    box.append(btn("Back to sent mail", () => { selectedEmail = ""; draw(); }, "text-button"));
    const info = el("div", undefined, "detail-meta");
    const state = emailState(email);
    info.append(el("span", "To " + (email.to || "—")), el("span", fmt(email.sentAt)), pill(state[0], state[1]));
    box.append(info, el("pre", email.body || "Message body is unavailable.", "email-body"));
    box.append(el("p", email.source === "ping"
      ? "Open tracking is an estimate based on an image load."
      : "Imported from Gmail. PING cannot measure opens for this older message.", "fine-print"));
    content.append(box);
  }

  function drawEmails() {
    heading("EMAILS", "Sent mail", "Messages sent from your connected Gmail account.",
      [btn("Compose", compose, "primary compact"), btn("Sync now", syncRecent, "secondary compact"), btn("Import history", importHistory, "secondary compact")]);
    content.append(el("p", "Only mail sent through PING can have an open estimate. Privacy settings can hide or simulate an image load.", "fine-print"));
    const box = panel("Latest messages", data.emails.length + " loaded");
    if ((data.pendingSends || []).length) {
      const warning = el("div", "A send needs checking. Look in Gmail Sent before trying again.", "notice-banner");
      box.append(warning);
    }
    if (data.emails.length) data.emails.forEach((m) => box.append(emailRow(m)));
    else box.append(el("p", data.google.connected ? "Import your Sent history or write your first message." : "Connect Google to begin.", "muted"));
    content.append(box);
  }

  async function importHistory() {
    if (!data.google.connected) { view = "Settings"; draw(); return; }
    bannerText = "Importing Sent history…";
    draw();
    try {
      let pages = 0;
      let more = true;
      while (more && pages < 3) {
        const result = await api("/api/admin/google/sync", { pageToken: importCursor });
        importCursor = result.nextPageToken || "";
        more = Boolean(importCursor);
        pages += 1;
      }
      bannerText = importCursor ? "Imported a batch. Choose Import history again to continue." : "Sent history is up to date.";
      await refresh();
    } catch (problem) { bannerText = problem.message; draw(); }
  }

  async function syncRecent() {
    if (!data.google.connected) { view = "Settings"; draw(); return; }
    bannerText = "Checking recent Sent mail…";
    draw();
    try {
      const result = await api("/api/admin/google/sync-recent", {});
      bannerText = "Checked " + result.checked + " messages. " + result.imported + " new messages added.";
      await refresh();
    } catch (problem) { bannerText = problem.message; draw(); }
  }

  function compose() {
    if (!data.google.connected) { view = "Settings"; draw(); return; }
    const dialog = el("dialog", undefined, "composer");
    const form = el("form", undefined, "compose-form");
    form.append(el("p", "NEW MESSAGE", "eyebrow"), el("h2", "Write to one person"));
    const to = field(form, "Recipient", "email");
    to.autocomplete = "email";
    to.required = true;
    const subject = field(form, "Subject", "text");
    subject.maxLength = 220;
    subject.required = true;
    const body = field(form, "Message", "textarea");
    body.maxLength = 12000;
    body.required = true;
    body.rows = 9;
    form.append(el("p", "PING adds an open-estimate image and an unsubscribe link. Gmail sends the message.", "fine-print"));
    const error = el("p", "", "error");
    const actions = el("div", undefined, "row end");
    actions.append(btn("Cancel", () => dialog.close(), "secondary"),
      btn("Send message", async () => {
        error.textContent = "";
        try {
          const result = await api("/api/admin/emails", { to: to.value, subject: subject.value, body: body.value });
          dialog.close();
          selectedEmail = "";
          view = "Emails";
          bannerText = "Message sent to " + result.to + ".";
          await refresh();
        } catch (problem) {
          error.textContent = problem.message;
          if (problem.status >= 500) {
            try { await refresh(); } catch {}
          }
        }
      }, "primary"));
    form.append(error, actions);
    dialog.append(form);
    document.body.append(dialog);
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    dialog.addEventListener("click", (event) => { if (event.target === dialog) dialog.close(); });
    dialog.showModal();
    to.focus();
  }

  function drawMeetings() {
    heading("MEETINGS", "Keep the handoff clear.", "PING bookings and the next two weeks on your primary calendar.");
    if (!data.google.connected) content.append(el("p", "Connect Google Calendar to check free time, add bookings, and invite guests.", "notice-banner"));
    const upcoming = (data.bookings || []).filter((b) => b.status === "booked" && b.start >= Date.now() / 1000);
    const bookings = panel("PING bookings", upcoming.length + " upcoming");
    if (upcoming.length) upcoming.forEach((b) => bookings.append(meetingRow(b)));
    else bookings.append(el("p", "No upcoming bookings.", "muted"));
    content.append(bookings);
    const cleanup = (data.bookings || []).filter((b) => b.status === "cancelled" && b.calendar_sync_status === "failed");
    if (cleanup.length) {
      const pending = panel("Canceled invitations to remove", "Google did not confirm the calendar update.");
      cleanup.forEach((b) => pending.append(meetingRow(b)));
      content.append(pending);
    }
    if (data.calendarError) content.append(el("p", "Calendar could not be reached. Reconnect Google or retry in a moment.", "notice-banner"));
    const events = panel("Other calendar events");
    const others = (data.calendarEvents || []).filter((event) =>
      !(data.bookings || []).some((b) => b.calendar_event_id && b.calendar_event_id === event.id));
    if (others.length) others.forEach((event) => {
      const row = el("article", undefined, "meeting-row");
      row.append(el("strong", event.summary), el("span", fmt(event.start)));
      events.append(row);
    });
    else events.append(el("p", "No other upcoming events.", "muted"));
    content.append(events);
  }

  function drawAvailability() {
    heading("AVAILABILITY", "Set the hours that work.", "Booking times respect these rules and your connected calendar.");
    const settings = data.settings;
    const box = panel("Booking rules");
    const fields = { zone: field(box, "Host time zone", "text", settings.zone) };
    const grid = el("div", undefined, "form-grid");
    box.append(grid);
    for (const [key, title] of [
      ["start", "Work starts"], ["end", "Work ends"], ["before", "Preparation buffer (min)"],
      ["after", "Recovery buffer (min)"], ["notice", "Minimum notice (min)"],
      ["horizon", "Booking window (days)"], ["limit", "Meetings per day"],
    ]) fields[key] = field(grid, title, ["start", "end"].includes(key) ? "time" : "number", settings[key]);
    const days = el("div", undefined, "days");
    const checks = [];
    ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].forEach((name, index) => {
      const label = el("label", name);
      const check = el("input");
      check.type = "checkbox";
      check.checked = settings.days.includes(index);
      checks.push(check);
      label.prepend(check);
      days.append(label);
    });
    box.append(el("p", "Available on", "field-hint"), days);
    const pause = el("input");
    pause.type = "checkbox";
    pause.checked = settings.paused;
    const pauseLabel = el("label", "Pause all bookings", "switch-label");
    pauseLabel.prepend(pause);
    box.append(pauseLabel);
    const error = el("p", "", "error");
    box.append(btn("Save booking rules", async () => {
      try {
        const update = { days: checks.flatMap((check, index) => check.checked ? [index] : []), paused: pause.checked };
        for (const [key, input] of Object.entries(fields)) update[key] = input.type === "number" ? Number(input.value) : input.value;
        await api("/api/admin/settings", update);
        bannerText = "Booking rules saved.";
        await refresh();
      } catch (problem) { error.textContent = problem.message; }
    }, "primary"), error);
    content.append(box);

    const blocks = panel("Busy time", "Manual holds are added on top of your connected calendar.");
    const start = field(blocks, "From", "datetime-local");
    const end = field(blocks, "Until", "datetime-local");
    const label = field(blocks, "Private label", "text", "Busy");
    const blockError = el("p", "", "error");
    blocks.append(btn("Add busy time", async () => {
      try {
        await api("/api/admin/block", { start: new Date(start.value).getTime() / 1000, end: new Date(end.value).getTime() / 1000, label: label.value });
        bannerText = "Busy time added.";
        await refresh();
      } catch (problem) { blockError.textContent = problem.message; }
    }, "secondary"), blockError);
    for (const block of data.blocks) {
      const row = el("div", undefined, "setting-row");
      row.append(el("strong", block.label), el("span", fmt(block.start) + " – " + fmt(block.end)),
        btn("Remove", async () => {
          try { await api("/api/admin/unblock", { id: block.id }); await refresh(); }
          catch (problem) { blockError.textContent = problem.message; }
        }, "text-button"));
      blocks.append(row);
    }
    content.append(blocks);
  }

  function drawSettings() {
    heading("SETTINGS", "Your account, your data.", "One Google account at a time. You can switch it whenever you need.");
    const profile = panel("Public booking page", "Set the name and introduction guests will see.");
    const hostName = field(profile, "Your name", "text", data.settings.hostName);
    hostName.maxLength = 100;
    const pageTitle = field(profile, "Headline", "text", data.settings.pageTitle);
    pageTitle.maxLength = 120;
    const pageIntro = field(profile, "Introduction", "textarea", data.settings.pageIntro);
    pageIntro.maxLength = 400;
    const profileError = el("p", "", "error");
    profile.append(btn("Save page profile", async () => {
      try {
        await api("/api/admin/settings", {
          hostName: hostName.value, pageTitle: pageTitle.value, pageIntro: pageIntro.value,
        });
        bannerText = "Booking page updated.";
        await refresh();
      } catch (problem) { profileError.textContent = problem.message; }
    }, "secondary"), profileError);
    content.append(profile);

    const google = panel("Google account");
    if (data.google.connected) {
      google.append(pill("Connected", "good"), el("h3", data.google.email, "account-email"));
      google.append(el("p", data.google.lastSynced ? "Last Sent sync " + fmt(data.google.lastSynced) : "Sent history has not been imported yet.", "muted"));
      google.append(el("p", "PING reads Sent mail, sends from this account, checks availability, and creates meeting invitations.", "fine-print"));
      google.append(btn("Switch Google account", connectGoogle, "secondary"), btn("Disconnect Google", disconnectGoogle, "text-button"));
    } else {
      google.append(pill("Not connected", "plain"), el("h3", "Connect your Google account", "account-email"));
      google.append(el("p", data.google.configured ? "Google is ready for this deployment." : "Add your Google OAuth client and encryption key in Cloudflare first.", "muted"));
      const connect = btn("Connect Google", connectGoogle, "primary");
      connect.disabled = !data.google.configured;
      google.append(connect);
    }
    content.append(google);

    const saved = panel("What PING keeps", "Saved in this deployment's D1 database.");
    const items = [
      ["Google tokens", "Encrypted with a Cloudflare secret. Never sent to the browser."],
      ["Email summaries", "Encrypted. Message bodies are fetched from Gmail when opened."],
      ["Open tracking", "An approximate image-load signal for messages sent through PING."],
      ["Calendar", "Busy times are checked before booking; PING-created events are private."],
      ["Account changes", "Synced mail and calendar cache are cleared. Do-not-contact entries stay."],
    ];
    for (const [title, detail] of items) {
      const row = el("div", undefined, "setting-row");
      row.append(el("strong", title), el("span", detail));
      saved.append(row);
    }
    content.append(saved);
    const access = panel("Google access");
    access.append(el("p", "Gmail access is limited to reading and sending mail. Calendar access checks free/busy time and manages events on your primary calendar.", "muted"));
    access.append(el("p", "Each self-hosted PING needs its own Google OAuth client. Google may require app verification for public OAuth use.", "fine-print"));
    content.append(access);
  }

  async function connectGoogle() {
    try {
      const result = await api("/api/admin/google/connect", {});
      const destination = new URL(result.url);
      if (destination.protocol !== "https:" || destination.hostname !== "accounts.google.com") throw new Error("Google sign-in could not be opened.");
      location.assign(destination.href);
    } catch (problem) { bannerText = problem.message; draw(); }
  }

  async function disconnectGoogle() {
    if (!confirm("Disconnect Google? PING will erase synced mail summaries and calendar cache. Existing Google Calendar events stay in your calendar.")) return;
    try {
      await api("/api/admin/google/disconnect", {});
      importCursor = "";
      bannerText = "Google account disconnected.";
      await refresh();
    } catch (problem) { bannerText = problem.message; draw(); }
  }

  async function refresh() {
    const updated = await api("/api/admin/dashboard");
    Object.assign(data, updated);
    draw();
  }

  draw();
}
async function managePage(cancelResult = "") {
  const [rawId, rawToken] = location.hash.slice(1).split(":");
  if (!rawId || !rawToken) throw new Error("Private management link required.");
  const auth = { id: decodeURIComponent(rawId), token: decodeURIComponent(rawToken) };
  const booking = await api("/api/manage", auth);
  const info = await api("/api/info");
  app.replaceChildren();
  const panel = el("section", undefined, "panel");
  app.append(panel);
  add(panel, el("p", "YOUR CONVERSATION", "eyebrow"), el("h1", "Make time work for you."),
    el("p", `${fmt(booking.start)} – ${fmt(booking.end)}`), el("p", booking.status, "muted"));
  if (booking.status !== "booked") {
    if (cancelResult === "failed") panel.append(el("p", "Your reservation is cancelled, but the host’s calendar could not be updated. Please contact the host.", "notice"));
    return;
  }
  const day = field(panel, `New date (${info.zone})`, "date", dayStr(new Date(booking.start * 1000), info.zone));
  const slots = el("div", undefined, "slots");
  const error = el("p", "", "error");
  panel.append(slots, error);
  let chosen = null;
  let sequence = 0;
  const load = async () => {
    chosen = null;
    const current = ++sequence;
    slots.replaceChildren(el("p", "Checking…"));
    try {
      const result = await api("/api/manage/slots", { ...auth, day: day.value });
      if (current !== sequence) return;
      slots.replaceChildren();
      for (const timestamp of result.slots) {
        const button = btn(fmt(timestamp), () => {
          chosen = timestamp;
          for (const child of slots.children) child.classList.toggle("selected", child === button);
        });
        slots.append(button);
      }
      if (!result.slots.length) slots.append(el("p", "No availability on this date."));
    } catch (problem) { error.textContent = problem.message; }
  };
  day.onchange = load;
  await load();
  panel.append(btn("Reschedule", async () => {
    try {
      if (chosen === null) throw new Error("Choose a time.");
      await api("/api/reschedule", { ...auth, start: chosen });
      await managePage();
    } catch (problem) { error.textContent = problem.message; }
  }, "primary"), btn("Download calendar event (.ics)", () => ics(booking)), btn("Cancel reservation", async () => {
    if (!confirm("Cancel this reservation?")) return;
    try { const cancelled = await api("/api/cancel", auth); await managePage(cancelled.calendarSync); }
    catch (problem) { error.textContent = problem.message; }
  }));
}

(async () => {
  try {
    if (location.pathname === "/manage") await managePage();
    else if (location.pathname === "/admin") await adminPage();
    else await publicPage();
  } catch (problem) {
    showTopError(problem.message);
  }
})();
