import { reviewEmail } from "./email-review.js";
import { emailHistoryCsv } from "./email-history-csv.js";
import { templates, parseContacts, personalize } from "./outreach-templates.js";

const app = document.querySelector("#app");
const ANALYTICS_TOKEN = "a471c31d04a049ee810c325b3b4826f8";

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
  setupAnalyticsChoices();
  document.title = hostName + " · PING";
  document.body.classList.add("guest-app");
  app.replaceChildren();
  const layout = el("div", undefined, "layout guest-layout");
  const intro = el("section", undefined, "guest-story");
  const form = el("section", undefined, "panel booking-card");
  add(app, layout);
  add(layout, intro, form);
  const storyCopy = el("div", undefined, "guest-story-copy");
  add(storyCopy,
    el("p", hostName, "guest-host"),
    el("h1", info.pageTitle || "Choose a time that works for you."),
    el("p", info.pageIntro || "Pick a quick chat, a work conversation, an ideas session, or coffee. I’ll send the calendar invite to your email."),
  );
  add(intro, storyCopy);
  const storyImage = el("img", undefined, "guest-story-art");
  storyImage.src = "/booking-cafe.webp";
  storyImage.alt = "A sunny café table with coffee and an open notebook showing a route.";
  storyImage.loading = "lazy";
  storyImage.decoding = "async";
  add(intro, storyImage);

  let kind = null;
  let chosen = null;
  let proposed = null;
  let requestNumber = 0;
  let activeWidget = null;
  let challengeToken = "";
  const choices = el("div", undefined, "choices");
  const top = el("div", undefined, "booking-topline");
  top.append(el("span", "No account needed", "quiet-label"));
  const progress = el("ol", undefined, "booking-progress");
  progress.setAttribute("aria-label", "Booking progress");
  ["Conversation", "A time", "Your details"].forEach((label, index) => {
    const item = el("li", undefined, index === 0 ? "current" : "");
    item.append(el("span", label));
    progress.append(item);
  });
  const stepOne = el("section", undefined, "booking-step step-one");
  add(stepOne, el("h2", "What would you like to talk about?"), choices);
  const messageInstead = btn("Send a note instead", () => pick("message"), "text-button note-instead");
  const body = el("div", undefined, "booking-body");
  add(form, top, progress, stepOne, messageInstead, body);
  const updateProgress = (active) => {
    for (const [index, item] of [...progress.children].entries()) {
      item.classList.toggle("current", index === active);
      item.classList.toggle("complete", index < active);
      if (index === active) item.setAttribute("aria-current", "step");
      else item.removeAttribute("aria-current");
    }
  };
  const pick = (nextKind) => {
    if (activeWidget && window.turnstile) window.turnstile.remove(activeWidget);
    activeWidget = null;
    challengeToken = "";
    kind = nextKind;
    chosen = null;
    proposed = null;
    for (const choice of choices.children) {
      const selected = choice.dataset.kind === kind;
      choice.classList.toggle("selected", selected);
      choice.setAttribute("aria-pressed", String(selected));
    }
    messageInstead.hidden = kind === "message";
    stepOne.hidden = kind === "message";
    progress.hidden = kind === "message";
    updateProgress(0);
    draw();
  };
  for (const [type, [title, minutes]] of Object.entries(info.types)) {
    const choice = btn("", () => pick(type), "meeting-type");
    choice.dataset.kind = type;
    choice.append(el("span", title, "meeting-type-title"), el("small", `${minutes} min`));
    choices.append(choice);
  }

  async function draw() {
    body.replaceChildren();
    const formKind = kind;
    if (!kind) {
      updateProgress(0);
      return;
    }
    let channel = null;
    let day = null;
    let slotList = null;
    let selection = null;
    const details = el("section", undefined, "booking-step guest-details");
    const error = el("p", "", "error");
    error.setAttribute("role", "status");
    if (kind !== "message") {
      updateProgress(chosen ? 2 : 1);
      const timeStep = el("section", undefined, "booking-step time-step");
      add(timeStep, el("h2", "Choose a time"),
        el("p", "Times are shown in your local time. Availability is checked against the host’s calendar.", "muted"));
      body.append(timeStep);
      const formats = el("fieldset", undefined, "format-picker");
      formats.append(el("legend", "How should you meet?"));
      const formatChoices = el("div", undefined, "format-options");
      formats.append(formatChoices);
      const formatsAvailable = kind === "coffee"
        ? [["in-person", "In person", "Pick a nearby spot together"]]
        : [["video", "Video", "Meet link in your invite"], ["phone", "Phone", "Swap details by email"]];
      channel = { value: formatsAvailable[0][0] };
      for (const [value, title, detail] of formatsAvailable) {
        const format = btn("", () => {
          channel.value = value;
          for (const option of formatChoices.children) {
            const selected = option === format;
            option.classList.toggle("selected", selected);
            option.setAttribute("aria-pressed", String(selected));
          }
        }, "format-option" + (value === channel.value ? " selected" : ""));
        format.setAttribute("aria-pressed", String(value === channel.value));
        format.append(el("span", title), el("small", detail));
        formatChoices.append(format);
      }
      body.append(formats);
      const dateSlot = el("div", undefined, "date-slot-layout");
      const dateBlock = el("div", undefined, "date-block");
      add(dateSlot, dateBlock);
      const dateLabel = el("label", "Choose a day", "date-label");
      day = el("input");
      day.type = "date";
      day.value = dayStr(new Date(), info.zone);
      dateLabel.append(day);
      dateBlock.append(dateLabel);
      day.min = day.value;
      day.max = dayStr(new Date(Date.now() + (info.horizon - 1) * 86400000), info.zone);
      const suggested = el("div", undefined, "suggested");
      dateBlock.append(suggested);
      const currentKind = kind;
      api(`/api/suggested?${new URLSearchParams({ kind })}`).then((result) => {
        if (!suggested.isConnected || kind !== currentKind) return;
        suggested.replaceChildren(el("p", "Suggested times", "suggested-label"));
        for (const item of result.suggested) {
          const date = new Date(item.start * 1000);
          const quick = btn("", () => { day.value = item.day; load(item.start); }, "quick-time");
          quick.append(el("span", date.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" })),
            el("small", date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })));
          suggested.append(quick);
        }
      }).catch(() => {});
      const visitorZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      dateBlock.append(el("p", `Times shown in ${visitorZone}`, "timezone-note"));
      const timesBlock = el("div", undefined, "times-block");
      dateSlot.append(timesBlock);
      timesBlock.append(el("p", "Available times", "times-label"));
      slotList = el("div", undefined, "slots guest-slots");
      const moreSlots = el("details", undefined, "more-slots");
      const moreSummary = el("summary");
      const moreList = el("div", undefined, "slots guest-slots more-times");
      moreSlots.append(moreSummary, moreList);
      selection = el("p", "Choose an opening to continue.", "selection-note");
      selection.setAttribute("aria-live", "polite");
      add(timesBlock, slotList, moreSlots, selection);
      body.append(dateSlot);
      const alternate = el("details", undefined, "custom-time");
      alternate.append(el("summary", "Need another time? Suggest one"));
      const proposedInput = field(alternate, "Your suggested date and time", "datetime-local");
      proposedInput.required = false;
      const earliest = new Date(Date.now() + 3660000);
      earliest.setSeconds(0, 0);
      proposedInput.min = `${earliest.getFullYear()}-${String(earliest.getMonth() + 1).padStart(2, "0")}-${String(earliest.getDate()).padStart(2, "0")}T${String(earliest.getHours()).padStart(2, "0")}:${String(earliest.getMinutes()).padStart(2, "0")}`;
      alternate.append(el("p", `Shown in ${visitorZone}. This is a request; ${hostName} will check availability before confirming.`, "fine-print"));
      const propose = btn("Continue with this time", () => {
        const timestamp = Math.floor(new Date(proposedInput.value).getTime() / 1000);
        if (!proposedInput.value || !Number.isSafeInteger(timestamp) || !proposedInput.checkValidity()) { selection.textContent = "Choose a date and time at least an hour from now."; return; }
        proposed = timestamp;
        chosen = null;
        selection.textContent = "Ready to suggest: " + fmt(timestamp) + ". The host will review it after you send the request.";
        details.hidden = false;
        submit.textContent = "Send time request";
        updateProgress(2);
        details.scrollIntoView({ block: "nearest", behavior: "smooth" });
        name.focus({ preventScroll: true });
        beginChallenge();
      }, "secondary");
      alternate.append(propose);
      body.append(alternate);
      const load = async (preferred = null) => {
        chosen = null;
        proposed = null;
        details.hidden = true;
        const currentRequest = ++requestNumber;
        slotList.replaceChildren(el("p", "Checking the calendar…", "slot-loading"));
        moreList.replaceChildren();
        moreSlots.hidden = true;
        moreSlots.open = false;
        selection.textContent = "Choose an opening to continue.";
        try {
          const result = await api(`/api/slots?${new URLSearchParams({ day: day.value, kind })}`);
          if (currentRequest !== requestNumber || !slotList.isConnected) return;
          slotList.replaceChildren();
          if (!result.slots.length) slotList.append(el("p", "No times on this day. Try another date.", "empty-slots"));
          if (result.slots.length > 6) {
            moreSlots.hidden = false;
            moreSummary.textContent = `Show ${result.slots.length - 6} more times`;
          }
          const allChoices = [];
          result.slots.forEach((timestamp, index) => {
            const date = new Date(timestamp * 1000);
            const choice = btn(date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }), () => {
              chosen = timestamp;
              proposed = null;
              submit.textContent = "Book this time";
              selection.textContent = `${date.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })} at ${date.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })} · ${visitorZone}`;
              for (const child of allChoices) {
                const selected = child === choice;
                child.classList.toggle("selected", selected);
                child.setAttribute("aria-pressed", String(selected));
              }
              details.hidden = false;
              updateProgress(2);
              details.scrollIntoView({ block: "nearest", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
              name.focus({ preventScroll: true });
              beginChallenge();
            });
            choice.setAttribute("aria-pressed", "false");
            allChoices.push(choice);
            (index < 6 ? slotList : moreList).append(choice);
            if (timestamp === preferred) {
              if (index >= 6) moreSlots.open = true;
              choice.click();
            }
          });
        } catch (problem) {
          slotList.replaceChildren(el("p", problem.message, "error"));
        }
      };
      day.onchange = () => load();
      load();
    } else {
      requestNumber += 1;
      updateProgress(0);
      body.append(el("p", "Send a note to " + hostName + ".", "muted"));
    }

    details.hidden = kind !== "message";
    add(details, el("h2", kind === "message" ? "Leave a note for " + hostName + "." : "A couple of details"),
      kind === "message" ? el("p", "A name and email is all the host needs to reply.", "muted") : el("p", "Just the basics. Your details stay private to the host.", "muted"));
    if (kind === "message") details.append(btn("Book a meeting instead", () => pick("work"), "text-button note-instead"));
    const detailsFields = el("div", undefined, "details-fields");
    const name = field(detailsFields, "Your name (required)", "text");
    const email = field(detailsFields, "Email address (required)", "email");
    name.required = true;
    name.autocomplete = "name";
    email.required = true;
    email.autocomplete = "email";
    email.inputMode = "email";
    email.spellcheck = false;
    email.maxLength = 254;
    email.pattern = "[^\\s@]+@[^\\s@]+\\.[^\\s@]+";
    details.append(detailsFields);
    const emailStatus = el("p", "Required to book.", "email-status");
    emailStatus.id = "booking-email-status";
    emailStatus.setAttribute("role", "status");
    emailStatus.setAttribute("aria-live", "polite");
    email.setAttribute("aria-describedby", emailStatus.id);
    email.setAttribute("aria-invalid", "true");
    const retryEmailCheck = btn("Try again", () => {
      lastCheckedDomain = "";
      updateEmailStatus();
    }, "email-retry");
    retryEmailCheck.hidden = true;
    const emailHint = el("p", kind === "message"
      ? "A reply will go to this address."
      : "Your Google Calendar invitation will go to this address.", "fine-print email-hint");
    emailHint.id = "booking-email-hint";
    email.setAttribute("aria-describedby", `${emailStatus.id} ${emailHint.id}`);
    email.closest("label").append(emailStatus, retryEmailCheck, emailHint);
    let locationLabel = null;
    let locationUrl = null;
    if (kind === "coffee") {
      locationLabel = field(details, "Coffee place", "text");
      locationLabel.placeholder = "A café or convenient meeting spot";
      locationLabel.maxLength = 160;
      locationUrl = field(details, "Google Maps link (optional)", "url");
      locationUrl.placeholder = "https://maps.google.com/…";
      locationUrl.autocomplete = "url";
      details.append(el("p", "Add a place name or paste a Google Maps link. It will appear in the calendar invitation.", "fine-print"));
    }
    const meetingContext = el("details", undefined, "optional-note");
    meetingContext.append(el("summary", "Add an agenda or link (optional)"));
    const meetingTitle = field(meetingContext, "Meeting title", "text", ({ quick: "Quick chat", work: "Work & opportunities", ideas: "Ideas & collaboration", coffee: "Coffee in person" })[kind]);
    meetingTitle.maxLength = 120;
    const agenda = field(meetingContext, "What would you like to discuss?", "textarea");
    agenda.maxLength = 1500;
    agenda.placeholder = "A few lines help the host come prepared.";
    const resourceUrl = field(meetingContext, "Link or deck to share", "url");
    resourceUrl.placeholder = "https://…";
    resourceUrl.autocomplete = "url";
    meetingContext.hidden = kind === "message";
    details.append(meetingContext);
    const optional = el("details", undefined, "optional-note");
    optional.open = kind === "message";
    optional.append(el("summary", kind === "message" ? "Write your message" : "Add a note for the host (optional)"));
    const notes = field(optional, kind === "message" ? "Message" : "Anything useful to know?", "textarea");
    notes.required = kind === "message";
    details.append(optional);
    const challengeState = el("p", "Complete the spam check before sending.", "muted");
    details.append(challengeState);
    body.append(details);
    let challengeLoading = false;
    const beginChallenge = () => {
      if (activeWidget || challengeLoading) return;
      challengeLoading = true;
      challengeState.textContent = "Loading the spam check…";
      mountChallenge(details, info.siteKey, formKind === "message" ? "message" : "booking",
        (token) => { challengeToken = token; challengeState.textContent = token ? "Spam check complete." : "Complete the spam check before sending."; },
        (message) => { error.textContent = message; })
        .then((widget) => {
          if (!details.isConnected || details.hidden || kind !== formKind) {
            if (widget && window.turnstile) window.turnstile.remove(widget);
            return;
          }
          activeWidget = widget;
        })
        .catch((problem) => { error.textContent = problem.message; })
        .finally(() => { challengeLoading = false; });
    };
    let submitting = false;
    let emailCheckTimer = null;
    let emailCheckSequence = 0;
    let lastCheckedDomain = "";
    let emailDomainState = "required";
    const emailDomainCache = new Map();
    const submit = btn(kind === "message" ? "Send note" : "Book this time", async () => {
      error.textContent = "";
      submitting = true;
      syncSubmitState();
      try {
        if (!name.value.trim() || !email.value.trim()) throw new Error("Enter your name and email address to reserve a meeting.");
        if (!email.validity.valid) throw new Error("Enter a valid email address.");
        if (kind === "message" && !notes.value.trim()) throw new Error("Write a short note first.");
        const payload = { name: name.value, email: email.value, notes: notes.value, turnstileToken: challengeToken };
        if (!challengeToken) throw new Error("Complete the spam check first.");
        if (kind === "message") {
          await api("/api/message", payload);
          if (activeWidget && window.turnstile) window.turnstile.remove(activeWidget);
          activeWidget = null;
          body.replaceChildren(el("h2", "Thanks for your note."), el("p", hostName + " has it and can reply to your email."));
          return;
        }
        if (!chosen && !proposed) throw new Error("Choose an available time or suggest another.");
        if (proposed) {
          await api("/api/meeting-requests", {
            ...payload, kind, start: proposed, channel: channel.value,
            meetingTitle: meetingTitle.value, agenda: agenda.value, resourceUrl: resourceUrl.value,
            locationLabel: locationLabel?.value || "", locationUrl: locationUrl?.value || "",
          });
          if (activeWidget && window.turnstile) window.turnstile.remove(activeWidget);
          activeWidget = null;
          body.replaceChildren(el("h2", "Time suggested."),
            el("p", `${hostName} will check ${fmt(proposed)} and send a calendar invitation if the time works. This request has not booked a meeting yet.`, "confirmation-note"));
          return;
        }
        const booking = await api("/api/book", {
          ...payload, kind, start: chosen, channel: channel.value,
          meetingTitle: meetingTitle.value, agenda: agenda.value, resourceUrl: resourceUrl.value,
          locationLabel: locationLabel?.value || "", locationUrl: locationUrl?.value || "",
        });
        if (activeWidget && window.turnstile) window.turnstile.remove(activeWidget);
        activeWidget = null;
        body.replaceChildren(
          el("h2", "You’re booked."),
          el("p", `${fmt(booking.start)} – ${fmt(booking.end)}`, "confirmed-time"),
          el("p", booking.calendarSync === "synced" ? "Your Google Calendar invitation is on its way to your email." : booking.calendarSync === "failed" ? "Your time is held, but the host’s calendar needs an update. Please contact the host." : "Your time is held. The host will follow up with the calendar invitation.", "confirmation-note"),
        );
        if (booking.meetLink) {
          const meet = el("a", "Open Google Meet");
          meet.href = booking.meetLink;
          meet.target = "_blank";
          meet.rel = "noopener noreferrer";
          meet.className = "meet-action";
          body.append(meet);
        }
        const manageLink = el("a", "Need to change the plan? Reschedule or cancel");
        manageLink.href = `/manage#${encodeURIComponent(booking.id)}:${encodeURIComponent(booking.token)}`;
        manageLink.className = "manage-action";
        body.append(manageLink);
        if (booking.additionalBookingAvailable) {
          body.append(btn("Book one more meeting", () => pick(kind), "text-button manage-action"));
        }
      } catch (problem) {
        error.textContent = problem.message;
        if (activeWidget && window.turnstile) {
          window.turnstile.reset(activeWidget);
          challengeToken = "";
        }
      } finally {
        submitting = false;
        syncSubmitState();
      }
    }, "primary");
    const updateEmailStatus = () => {
      const value = email.value.trim();
      const formatValid = Boolean(value) && email.validity.valid && value.length <= 254;
      if (!formatValid) {
        clearTimeout(emailCheckTimer);
        emailCheckSequence += 1;
        lastCheckedDomain = "";
        emailDomainState = value ? "invalid" : "required";
        retryEmailCheck.hidden = true;
        emailStatus.dataset.state = emailDomainState;
        emailStatus.textContent = value ? "Enter a complete email address." : "Required to book.";
        email.classList.toggle("email-invalid", Boolean(value));
        email.classList.remove("email-valid");
        email.setAttribute("aria-invalid", "true");
        syncSubmitState();
        return;
      }
      const domain = value.slice(value.lastIndexOf("@") + 1).toLowerCase();
      if (domain === lastCheckedDomain && ["checking", "routable", "no-route", "unavailable"].includes(emailDomainState)) return;
      lastCheckedDomain = domain;
      const cached = emailDomainCache.get(domain);
      if (cached !== undefined) {
        emailDomainState = cached ? "routable" : "no-route";
        showEmailDomainStatus();
        return;
      }
      emailDomainState = "checking";
      retryEmailCheck.hidden = true;
      showEmailDomainStatus();
      const sequence = ++emailCheckSequence;
      clearTimeout(emailCheckTimer);
      emailCheckTimer = setTimeout(async () => {
        try {
          const checked = await api(`/api/email-domain?domain=${encodeURIComponent(domain)}`);
          if (sequence !== emailCheckSequence || domain !== email.value.trim().slice(email.value.trim().lastIndexOf("@") + 1).toLowerCase()) return;
          emailDomainCache.set(domain, checked.routable === true);
          emailDomainState = checked.routable ? "routable" : "no-route";
          showEmailDomainStatus();
        } catch {
          if (sequence !== emailCheckSequence) return;
          emailDomainState = "unavailable";
          retryEmailCheck.hidden = false;
          showEmailDomainStatus();
        }
      }, 450);
    };
    const showEmailDomainStatus = () => {
      emailStatus.dataset.state = emailDomainState;
      emailStatus.textContent = emailDomainState === "checking"
        ? "Checking whether this domain can receive email…"
        : emailDomainState === "routable"
          ? "Email domain has mail-routing DNS. PING can’t confirm this specific inbox without emailing it."
          : emailDomainState === "no-route"
            ? "This domain has no public mail-routing DNS. Check for a typo."
            : emailDomainState === "unavailable"
              ? "Couldn’t check this email domain. Try again."
              : emailDomainState === "invalid" ? "Enter a complete email address." : "Required to book.";
      const routeConfirmed = emailDomainState === "routable";
      email.classList.toggle("email-invalid", emailDomainState === "no-route");
      email.classList.toggle("email-valid", routeConfirmed);
      email.setAttribute("aria-invalid", String(!routeConfirmed));
      syncSubmitState();
    };
    const syncSubmitState = () => {
      if (!submit) return;
      submit.disabled = submitting || !name.value.trim() || !email.value.trim() || !email.validity.valid || email.value.trim().length > 254 || emailDomainState !== "routable" || (kind === "message" && !notes.value.trim());
    };
    email.addEventListener("input", updateEmailStatus);
    email.addEventListener("change", updateEmailStatus);
    email.addEventListener("blur", updateEmailStatus);
    name.addEventListener("input", syncSubmitState);
    notes.addEventListener("input", syncSubmitState);
    syncSubmitState();
    if (kind === "message") beginChallenge();
    details.append(submit, error,
      el("p", "Your information is used only to arrange this conversation. Booking protection by Cloudflare.", "fine-print consent-note"));
  }
  pick(kind);
}

function setupAnalyticsChoices() {
  const control = document.querySelector("#privacy-choices");
  let banner;
  const preference = () => {
    try { return localStorage.getItem("ping-analytics-choice") || ""; }
    catch { return ""; }
  };
  const loadAnalytics = () => {
    if (preference() !== "yes" || document.querySelector("script[data-ping-analytics]")) return;
    const script = document.createElement("script");
    script.src = "https://static.cloudflareinsights.com/beacon.min.js";
    script.async = true;
    script.dataset.pingAnalytics = "true";
    script.dataset.cfBeacon = JSON.stringify({ token: ANALYTICS_TOKEN });
    document.head.append(script);
  };
  const close = () => { banner?.remove(); banner = null; };
  const choose = (value) => {
    try { localStorage.setItem("ping-analytics-choice", value); }
    catch { /* If preferences cannot be saved, keep analytics off. */ }
    close();
    loadAnalytics();
  };
  const open = () => {
    if (banner?.isConnected) return;
    banner = el("section", undefined, "analytics-choice");
    banner.setAttribute("role", "region");
    banner.setAttribute("aria-label", "Privacy choices");
    const copy = el("div", undefined, "analytics-choice-copy");
    copy.append(el("strong", "Page statistics"), el("p", "Allow basic page performance stats? Cloudflare measures page loads only. It does not use personal data or follow you across sites.", "fine-print"));
    const actions = el("div", undefined, "analytics-choice-actions");
    actions.append(btn("Allow stats", () => choose("yes"), "primary compact"), btn("No thanks", () => choose("no"), "secondary compact"));
    banner.append(copy, actions);
    document.body.append(banner);
  };
  if (control) {
    control.hidden = false;
    control.onclick = open;
  }
  if (preference() === "yes") loadAnalytics();
  else if (!preference()) open();
}

async function adminPage() {
  document.body.classList.add("private-app");
  const headerTag = document.querySelector(".tag");
  if (headerTag) headerTag.textContent = "Private workspace";
  const footerCopy = document.querySelector("footer span");
  if (footerCopy) footerCopy.textContent = "PING · Your private workspace.";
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

  const views = ["Overview", "People", "Drafts", "Emails", "Meetings", "Availability", "Settings"];
  let view = views.find((item) => item.toLowerCase() === location.hash.slice(1)) || "Overview";
  let importCursor = "";
  let selectedEmail = "";
  let bannerText = new URLSearchParams(location.search).get("google") || "";
  const knownOpenSignals = new Set((data.emails || []).filter((email) => email.openedAt).map((email) => email.id));
  let pollBusy = false;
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
    if (email.tracked) return ["No open signal yet", "plain"];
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
    if (email.openedAt) meta.append(el("small", "First open signal " + fmt(email.openedAt)));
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
    person.append(el("strong", booking.meeting_title || (booking.name + " · " + (booking.kind || "meeting"))),
      el("span", booking.email + " · " + (booking.channel || "")));
    if (booking.agenda) person.append(el("p", booking.agenda, "meeting-agenda"));
    if (booking.location_label || booking.location_url) {
      if (booking.location_label) person.append(el("p", booking.location_label, "meeting-agenda"));
      if (booking.location_url) {
        const map = el("a", "Open coffee location in Google Maps");
        map.href = booking.location_url;
        map.target = "_blank";
        map.rel = "noopener noreferrer";
        person.append(map);
      }
    }
    if (booking.resource_url) {
      const resource = el("a", "Open shared link or deck");
      resource.href = booking.resource_url;
      resource.target = "_blank";
      resource.rel = "noopener noreferrer";
      person.append(resource);
    }
    const synced = booking.calendar_sync_status === "synced";
    const failed = booking.calendar_sync_status === "failed";
    row.append(when, person, pill(synced ? "Calendar synced" : failed ? "Needs calendar sync"
      : data.google.connected ? "Not on calendar" : "Calendar off", synced ? "good" : failed ? "warm" : "plain"));
    if (!synced && data.google.connected) {
      row.append(btn(failed ? "Retry invite" : "Add to Calendar", async () => {
        try {
          await api("/api/admin/bookings/" + encodeURIComponent(booking.id) + "/calendar-sync", {});
          await refresh();
        } catch (problem) { bannerText = problem.message; draw(); }
      }, "text-button"));
    }
    return row;
  }

  function draw() {
    history.replaceState(null, "", "/admin#" + view.toLowerCase());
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
    else if (view === "People") drawPeople();
    else if (view === "Drafts") drawDrafts();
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
    heading("YOUR WORKSPACE", "Pick up the conversation.", "People to follow up with, messages in progress, and replies worth reading.",
      [btn("Write an email", () => compose(), "primary compact"), btn("Add a person", () => editContact(), "secondary compact")]);
    const due = (data.contacts || []).filter((p) => p.status === "active" && p.followUpAt && p.followUpAt <= Date.now() / 1000);
    const followups = panel("Follow up", due.length ? due.length + " due" : "Nothing overdue");
    if (due.length) due.sort((a, b) => a.followUpAt - b.followUpAt).forEach((person) => followups.append(contactRow(person)));
    else followups.append(el("p", "Set a follow-up date on a person to keep the next step here. PING never sends a follow-up automatically.", "muted"));
    content.append(followups);
    const sent = data.emails || [];
    const pendingRequests = (data.meetingRequests || []).filter((item) => item.start > Date.now() / 1000);
    if (pendingRequests.length) {
      const waiting = panel("Time requests", `${pendingRequests.length} waiting for you`);
      waiting.append(el("p", "Guests have suggested times. Review them before a calendar invitation is sent.", "muted"),
        btn("Review requests", () => { view = "Meetings"; draw(); }, "primary compact"));
      content.append(waiting);
    }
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
    const tracking = panel("Open tracking");
    tracking.append(el("p", email.openedAt
      ? "First image load: " + fmt(email.openedAt)
      : email.tracked ? "No tracking image has loaded yet. Reading status is unknown."
        : "This message has no PING tracking image. Opens cannot be measured retroactively."));
    tracking.append(el("p", "An image load can come from the recipient, a privacy proxy, or an automated scanner. Blocked images can hide real opens. This does not measure reading time.", "fine-print"));
    box.append(tracking);
    box.append(btn("Track this person", () => editContact({ email: singleRecipient(email.to) }), "secondary"));
    const review = panel("Writing notes", "Patterns to consider next time; these are not an AI detection score.");
    renderWritingReview(review, { subject: email.subject || "", body: email.body || "" });
    content.append(review);
    box.append(el("p", email.source === "ping"
      ? "Open tracking is an estimate based on an image load."
      : "Imported from Gmail. PING cannot measure opens for this older message.", "fine-print"));
    content.append(box);
  }

  function drawEmails() {
    heading("EMAILS", "Sent mail", "Messages sent from your connected Gmail account.",
      [btn("Compose", compose, "primary compact"), btn("Download email data", downloadEmailData, "secondary compact"), btn("Refresh open signals", async () => {
        try { await refresh(); } catch (problem) { bannerText = problem.message; draw(); }
      }, "secondary compact"), btn("Sync now", syncRecent, "secondary compact"), btn("Import history", importHistory, "secondary compact")]);
    if (location.protocol !== "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname)) {
      content.append(el("p", "Open tracking needs a public HTTPS PING address. This local workspace cannot receive image requests from recipients. Deploy PING before sending tracked mail.", "notice-banner"));
    }
    const stats = data.emailStats || { sent: data.emails.length, tracked: 0, opened: 0 };
    const count = panel("Your outreach", `${stats.sent} sent · ${stats.tracked} tracked · ${stats.opened} with an open signal`);
    count.append(el("p", "PING checks for new open signals about every 15 seconds while this dashboard is open. Choose desktop alerts below if you want a notification.", "fine-print"));
    if ("Notification" in window) {
      const alerts = btn(Notification.permission === "granted" ? "Desktop alerts enabled" : "Enable desktop alerts", async () => {
        const permission = await Notification.requestPermission();
        bannerText = permission === "granted" ? "Desktop alerts enabled while this dashboard is open." : "Browser notifications are off. PING will still show new open signals here.";
        draw();
      }, "secondary compact");
      alerts.disabled = Notification.permission === "granted";
      count.append(alerts);
    }
    content.append(count);
    content.append(el("p", "Tracked Gmail drafts can be sent from Gmail on desktop or phone. The timestamp is the first image request PING receives. Image proxies can preload it, and privacy settings can block it; PING cannot measure reading time.", "fine-print"));
    const box = panel("Latest messages", data.emails.length + " loaded");
    if ((data.pendingSends || []).length) {
      const warning = el("div", "A send needs checking. Look in Gmail Sent before trying again.", "notice-banner");
      box.append(warning);
    }
    if (data.emails.length) {
      const search = field(box, "Search recipient or subject", "search");
      const rows = el("div");
      const drawRows = () => {
        const query = search.value.toLowerCase();
        const matches = data.emails.filter((m) => (m.to + " " + m.subject).toLowerCase().includes(query));
        rows.replaceChildren(...matches.map(emailRow));
        if (!matches.length) rows.append(el("p", "No messages match your search.", "muted"));
      };
      search.oninput = drawRows;
      box.append(rows);
      drawRows();
    }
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

  async function downloadEmailData() {
    const collected = [];
    let cursor = "";
    do {
      const query = cursor ? "?cursor=" + encodeURIComponent(cursor) : "";
      const page = await api("/api/admin/emails/export" + query);
      collected.push(...page.emails);
      cursor = page.nextCursor || "";
    } while (cursor);
    const csv = new Blob([emailHistoryCsv(collected)], { type: "text/csv;charset=utf-8" });
    const link = document.createElement("a");
    const objectUrl = URL.createObjectURL(csv);
    link.href = objectUrl;
    link.download = "ping-email-history.csv";
    link.click();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    bannerText = `Downloaded ${collected.length} email records. Content falls back to a preview only when Gmail could not return the full message.`;
    draw();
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

  function singleRecipient(value = "") {
    const text = String(value).trim();
    if (text.includes(",")) return "";
    const address = text.match(/<([^<>\s]+@[^<>\s]+)>$/)?.[1] || text;
    return /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(address) ? address : "";
  }

  function contactRow(person) {
    const row = el("article", undefined, "person-row");
    const copy = el("div", undefined, "person-copy");
    copy.append(el("strong", person.name || person.email), el("span", [person.company, person.email].filter(Boolean).join(" · "), "muted"));
    if (person.context) copy.append(el("p", person.context, "person-context"));
    const actions = el("div", undefined, "row");
    if (person.followUpAt && person.status === "active") actions.append(pill("Follow up " + fmt(person.followUpAt), person.followUpAt <= Date.now() / 1000 ? "warm" : ""));
    actions.append(pill({ active: "In progress", replied: "Replied", closed: "Closed" }[person.status] || "In progress"),
      btn("Write", () => compose({ to: person.email }), "secondary compact"),
      btn("Details", () => editContact(person), "text-button"));
    row.append(copy, actions);
    return row;
  }

  function drawPeople() {
    heading("PEOPLE", "Remember the person.", "Keep the context, the next step, and the people you want to stay in touch with.",
      [btn("Add a person", () => editContact(), "primary compact")]);
    const importer = panel("Import people", "Upload or paste CSV columns: email,name,company,context. Preview before saving.");
    const upload = field(importer, "CSV file", "file");
    upload.accept = ".csv,text/csv";
    const csv = field(importer, "Paste CSV", "textarea");
    const report = el("p", "", "fine-print");
    let prepared = [];
    const saveImport = btn("Save imported people", async () => {
      saveImport.disabled = true;
      let savedCount = 0;
      try {
        for (const person of prepared) { await api("/api/admin/contacts", person); savedCount++; }
        bannerText = `${savedCount} people processed. Existing contacts were preserved.`;
        await refresh();
      } catch (problem) { prepared = prepared.slice(savedCount); report.textContent = `${savedCount} processed. ${problem.message} Preview again to retry; duplicates are preserved.`; }
    }, "primary compact");
    saveImport.disabled = true;
    csv.oninput = () => { prepared = []; saveImport.disabled = true; };
    upload.onchange = async () => {
      prepared = []; saveImport.disabled = true;
      const file = upload.files[0];
      if (!file) return;
      if (file.size > 250000) { report.textContent = "Choose a CSV under 250 KB."; return; }
      csv.value = await file.text();
    };
    importer.append(btn("Preview import", () => {
      try { prepared = parseContacts(csv.value); report.textContent = `${prepared.length} unique people: ` + prepared.slice(0, 10).map(p => p.email).join(", "); saveImport.disabled = !prepared.length; }
      catch (problem) { prepared = []; saveImport.disabled = true; report.textContent = problem.message; }
    }, "secondary compact"), saveImport, report);
    content.append(importer);
    const box = panel("Your contacts", (data.contacts || []).length + " saved");
    const controls = el("div", undefined, "form-grid");
    const search = field(controls, "Search name, company, or email", "search");
    const stage = select(controls, "Show", [["all", "Everyone"], ["due", "Follow-ups due"], ["active", "In progress"], ["replied", "Replied"], ["closed", "Closed"]]);
    const rows = el("div");
    const render = () => {
      const query = search.value.trim().toLowerCase();
      const contacts = (data.contacts || []).filter((p) => [p.name, p.email, p.company, p.context].join(" ").toLowerCase().includes(query))
        .filter((p) => stage.value === "all" || (stage.value === "due" ? p.status === "active" && p.followUpAt && p.followUpAt <= Date.now() / 1000 : p.status === stage.value));
      rows.replaceChildren(...contacts.map(contactRow));
      if (!contacts.length) rows.append(el("p", "No people in this view. Add someone, or change the filters.", "empty-state muted"));
    };
    search.oninput = render;
    stage.onchange = render;
    box.append(controls, rows);
    render();
    content.append(box);
  }

  function editContact(person = {}) {
    const dialog = el("dialog", undefined, "composer");
    const form = el("form", undefined, "compose-form");
    const title = el("h2", person.id ? "Keep the context" : "Add a person");
    title.id = "contact-title";
    dialog.setAttribute("aria-labelledby", title.id);
    form.append(title);
    const name = field(form, "Name", "text", person.name || "");
    name.maxLength = 100;
    const email = field(form, "Email", "email", person.email || "");
    email.required = true;
    const company = field(form, "Company or team", "text", person.company || "");
    company.maxLength = 120;
    const context = field(form, "Context and next step", "textarea", person.context || "");
    context.maxLength = 2000;
    context.placeholder = "Where you met, what you discussed, or why you’re reaching out.";
    const status = select(form, "Status", [["active", "In progress"], ["replied", "Replied"], ["closed", "Closed"]]);
    status.value = person.status || "active";
    const due = field(form, "Follow up on (your local time)", "datetime-local");
    if (person.followUpAt) {
      const date = new Date(person.followUpAt * 1000);
      due.value = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    }
    const history = (data.emails || []).filter((m) => singleRecipient(m.to).toLowerCase() === (person.email || "").toLowerCase());
    if (person.id) {
      form.append(el("p", "Recent outreach · from the latest 100 imported messages", "fine-print"));
      history.slice(0, 5).forEach((m) => form.append(el("p", fmt(m.sentAt) + " — " + m.subject + (m.repliedAt ? " · replied" : ""), "history-line")));
      if (!history.length) form.append(el("p", "No recent imported messages for this address.", "fine-print"));
    }
    const message = el("p", "", "error");
    message.setAttribute("role", "status");
    const actions = el("div", undefined, "row end");
    const save = btn("Save person", async () => {
      if (!form.reportValidity()) return;
      save.disabled = true;
      try {
        const result = await api("/api/admin/contacts", { ...(person.id ? { id: person.id } : {}), name: name.value, email: email.value, company: company.value,
          context: context.value, status: status.value, followUpAt: due.value ? Math.floor(new Date(due.value).getTime() / 1000) : null });
        dialog.close();
        bannerText = result.existing ? "This person is already saved. Open Details to update their notes." : "Person saved.";
        await refresh();
      } catch (problem) { message.textContent = problem.message; }
      finally { save.disabled = false; }
    }, "primary");
    form.onsubmit = (event) => { event.preventDefault(); save.click(); };
    if (person.id) actions.append(btn("Delete", async () => {
      if (!confirm("Delete this person's saved details? Sent emails in Gmail are unaffected.")) return;
      try {
        await api("/api/admin/contacts/delete", { id: person.id });
        dialog.close();
        await refresh();
      } catch (problem) { message.textContent = problem.message; }
    }, "text-button"));
    actions.append(btn("Close", () => dialog.close(), "secondary"), save);
    form.append(el("p", "Follow-ups stay on your dashboard. You choose when to write or send.", "fine-print"), message, actions);
    dialog.append(form);
    document.body.append(dialog);
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    dialog.showModal();
    name.focus();
  }

  function drawDrafts() {
    heading("DRAFTS", "Give the next email a little care.", "Save a thought, check the wording, and return when you’re ready.", [btn("Write an email", () => compose(), "primary compact")]);
    const starters = panel("Starter templates", "Replace every {{field}} with facts you have checked. Each template opens as an editable draft.");
    templates.forEach(template => starters.append(btn(template.name, () => compose(template), "secondary compact")));
    content.append(starters);
    const merge = panel("Personalize for People", "Prepare up to 30 drafts in Gmail at once. Each gets its own tracking image; replace every remaining {{field}} before sending.");
    const chosenTemplate = select(merge, "Template", templates.map((t, i) => [String(i), t.name]));
    const sender = field(merge, "Your sign-off", "text", data.settings.hostName);
    const proof = field(merge, "Your relevant work or evidence", "textarea");
    const role = field(merge, "Role or topic", "text");
    const mergeStatus = el("p", "", "fine-print");
    const generate = btn("Create personalized drafts", async () => {
      generate.disabled = true;
      let count = 0;
      try {
        const template = templates[Number(chosenTemplate.value)];
        for (const person of (data.contacts || []).filter(p => p.status === "active").slice(0, 20)) {
          const values = { ...person, sender: sender.value, proof: proof.value, role: role.value, topic: role.value, update: proof.value };
          await api("/api/admin/drafts", { to: person.email, subject: personalize(template.subject, values), body: personalize(template.body, values) });
          count++;
        }
        bannerText = `${count} drafts created. Review remaining placeholders and facts.`;
        await refresh();
      } catch (problem) { mergeStatus.textContent = `${count} drafts created. ${problem.message}`; }
    }, "secondary compact");
    const gmailBatch = btn("Prepare up to 30 tracked drafts in Gmail", async () => {
      if (!data.google.connected) { mergeStatus.textContent = "Connect Gmail in Settings first."; return; }
      const people = (data.contacts || []).filter(p => p.status === "active").slice(0, 30);
      if (!people.length) { mergeStatus.textContent = "Add or import people first."; return; }
      gmailBatch.disabled = true;
      mergeStatus.textContent = "Creating tracked drafts in Gmail…";
      try {
        const template = templates[Number(chosenTemplate.value)];
        const drafts = people.map((person) => {
          const values = { ...person, sender: sender.value, proof: proof.value, role: role.value, topic: role.value, update: proof.value };
          return { to: person.email, subject: personalize(template.subject, values), body: personalize(template.body, values) };
        });
        const result = await api("/api/admin/google/draft-batch", { drafts });
        const createdCount = result.created.length;
        const failedCount = result.failed.length;
        mergeStatus.textContent = `${createdCount} tracked Gmail draft${createdCount === 1 ? "" : "s"} created${failedCount ? `; ${failedCount} could not be created` : ""}. Open Gmail Drafts, confirm the recipient and sender, then edit the subject and message. Keep the small PING tracking image in the message when editing.`;
        if (createdCount) bannerText = `${createdCount} tracked drafts are ready in Gmail.`;
      } catch (problem) { mergeStatus.textContent = problem.message; }
      finally { gmailBatch.disabled = false; }
    }, "primary compact");
    gmailBatch.disabled = !data.google.connected;
    merge.append(generate, gmailBatch, mergeStatus,
      el("p", "From address is the connected Gmail account (or a sender identity Gmail already allows). PING can’t change Gmail’s sender identity.", "fine-print"));
    content.append(merge);
    const experiments = panel("Compare two versions", "Change one thing at a time. PING splits people evenly and prepares drafts for you to review and send.");
    const expName = field(experiments, "Test name", "text");
    expName.maxLength = 80;
    const hypothesis = field(experiments, "What do you expect to improve?", "text");
    hypothesis.maxLength = 500;
    const variantFields = [];
    for (const variant of ["A", "B"]) {
      const section = el("details", undefined, "writing-review");
      const summary = el("summary", "Version " + variant);
      section.append(summary);
      const subject = field(section, "Subject " + variant, "text");
      subject.maxLength = 220;
      const body = field(section, "Message " + variant, "textarea");
      body.maxLength = 12000;
      body.rows = 5;
      variantFields.push({ variant, subject, body });
      experiments.append(section);
    }
    const experimentStatus = el("p", "", "fine-print");
    const startTest = btn("Prepare A/B drafts", async () => {
      const people = (data.contacts || []).filter(person => person.status === "active").slice();
      if (people.length < 2) { experimentStatus.textContent = "Add at least two active people first."; return; }
      if (people.length > 20) people.length = 20;
      if (!expName.value.trim() || !hypothesis.value.trim() || variantFields.some(v => !v.subject.value.trim() || !v.body.value.trim())) {
        experimentStatus.textContent = "Add a test name, a clear hypothesis, and both complete versions."; return;
      }
      startTest.disabled = true;
      let made = 0;
      try {
        const experiment = await api("/api/admin/experiments", { name: expName.value, hypothesis: hypothesis.value });
        for (let i = people.length - 1; i > 0; i--) {
          const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
          [people[i], people[j]] = [people[j], people[i]];
        }
        for (let i = 0; i < people.length; i++) {
          const variant = variantFields[i % 2];
          const person = people[i];
          const values = { ...person, sender: sender.value, proof: proof.value, role: role.value, topic: role.value, update: proof.value };
          await api("/api/admin/drafts", {
            to: person.email,
            subject: personalize(variant.subject.value, values),
            body: personalize(variant.body.value, values),
            experimentId: experiment.id,
            experimentVariant: variant.variant,
          });
          made++;
        }
        experimentStatus.textContent = `Prepared ${made} drafts. Review and send each one; PING will count sends, estimated opens, and replies.`;
        await refresh();
      } catch (problem) { experimentStatus.textContent = `${made} drafts prepared. ${problem.message}`; }
      finally { startTest.disabled = false; }
    }, "primary compact");
    experiments.append(startTest, experimentStatus,
      el("p", "Use replies as the main signal. Open counts are estimates, and a small list cannot prove a winner. Compare one change and keep the test active until you have enough replies to learn from.", "fine-print"));
    for (const experiment of data.experiments || []) {
      const group = el("article", undefined, "experiment-result");
      group.append(el("strong", experiment.name), el("p", experiment.hypothesis, "muted"));
      for (const variant of ["A", "B"]) {
        const stats = experiment.variants[variant];
        group.append(el("p", `Version ${variant} · ${stats.sent} sent · ${stats.opened} estimated opens · ${stats.replied} replies`));
      }
      if (experiment.status === "active") group.append(btn("Finish test", async () => {
        try { await api("/api/admin/experiments/complete", { id: experiment.id }); await refresh(); }
        catch (problem) { experimentStatus.textContent = problem.message; }
      }, "text-button"));
      else group.append(el("small", "Finished", "fine-print"));
      experiments.append(group);
    }
    content.append(experiments);
    const box = panel("Saved drafts", (data.drafts || []).length + " saved");
    if (!(data.drafts || []).length) box.append(el("p", "No drafts yet. Start with a template above or write a note of your own.", "empty-state muted"));
    for (const draft of data.drafts || []) {
      const row = btn("", () => compose(draft), "email-row");
      const copy = el("div", undefined, "email-copy");
      copy.append(el("strong", draft.subject || "Untitled draft"), el("span", (draft.to || "Recipient to be added") + (draft.experimentVariant ? " · Test " + draft.experimentVariant : "")), el("p", draft.body.slice(0, 140), "muted"));
      row.append(copy, el("time", fmt(draft.updatedAt), "fine-print"));
      box.append(row);
    }
    content.append(box);
  }

  function renderWritingReview(target, values, applySuggestion) {
    const result = reviewEmail(values);
    target.append(el("p", result.wordCount + " words · " + result.readingSeconds + " sec read", "fine-print"));
    if (!result.findings.length) target.append(el("p", values.body.trim() ? "No common wording issues found. Check the facts and make the opening specific to this person." : "Start writing to check length, clarity, and common filler phrases.", "muted"));
    for (const finding of result.findings) {
      const item = el("article", undefined, "writing-note");
      item.append(el("strong", finding.title), el("p", finding.detail));
      if (finding.excerpt) item.append(el("q", finding.excerpt));
      if (applySuggestion && finding.excerpt && typeof finding.replacement === "string") item.append(btn("Use suggestion", () => applySuggestion(finding), "text-button"));
      target.append(item);
    }
  }

  function compose(seed = {}) {
    const dialog = el("dialog", undefined, "composer");
    const form = el("form", undefined, "compose-form");
    form.onsubmit = (event) => event.preventDefault();
    const title = el("h2", "Write to one person");
    title.id = "compose-title";
    dialog.setAttribute("aria-labelledby", title.id);
    form.append(el("p", "YOUR NEXT CONVERSATION", "eyebrow"), title);
    const to = field(form, "Recipient", "email", seed.to || "");
    to.autocomplete = "email";
    to.required = true;
    const subject = field(form, "Subject", "text", seed.subject || "");
    subject.maxLength = 220;
    subject.required = true;
    const body = field(form, "Message", "textarea", seed.body || "");
    body.maxLength = 12000;
    body.required = true;
    body.rows = 9;
    const review = el("details", undefined, "writing-review");
    review.append(el("summary", "Writing check"));
    const notes = el("div");
    review.append(notes, el("p", "Checked on this device. Pattern suggestions, not a prediction of replies or an AI detection score.", "fine-print"));
    const updateReview = () => {
      notes.replaceChildren();
      renderWritingReview(notes, { subject: subject.value, body: body.value }, (finding) => {
        const input = finding.field === "subject" ? subject : body;
        if (!input.value.includes(finding.excerpt)) return;
        input.value = input.value.replace(finding.excerpt, finding.replacement);
        updateReview();
      });
    };
    subject.oninput = updateReview;
    body.oninput = updateReview;
    updateReview();
    form.append(review);
    if (!data.google.connected) form.append(el("p", "Save and review your draft now. Connect Google in Settings when you’re ready to send.", "notice"));
    form.append(el("p", "A tracked Gmail draft carries a unique open-estimate image. Gmail sends it from the connected account; keep the small image in place while editing.", "fine-print"));
    const error = el("p", "", "error");
    error.setAttribute("role", "status");
    let draftId = seed.id || "";
    const values = () => ({ to: to.value, subject: subject.value, body: body.value,
      ...(seed.experimentId ? { experimentId: seed.experimentId, experimentVariant: seed.experimentVariant } : {}) });
    let saved = JSON.stringify(values());
    let busy = false;
    let uncertain = false;
    const close = () => { if (!busy && (saved === JSON.stringify(values()) || confirm("Close without saving your changes?"))) dialog.close(); };
    dialog.addEventListener("cancel", (event) => { event.preventDefault(); close(); });
    const actions = el("div", undefined, "row end");
    const save = btn("Save draft", async () => {
      if (busy) return;
      busy = true;
      save.disabled = true;
      send.disabled = true;
      try {
        const result = await api("/api/admin/drafts", { ...values(), ...(draftId ? { id: draftId } : {}) });
        draftId = result.draft.id;
        saved = JSON.stringify(values());
        error.textContent = "Draft saved.";
        await refresh();
      } catch (problem) { error.textContent = problem.message; }
      finally { busy = false; save.disabled = false; send.disabled = !data.google.connected || uncertain; }
    }, "secondary");
    const send = btn("Send message", async () => {
        if (busy || uncertain || !data.google.connected || !form.reportValidity()) return;
        if (/\{\{[^}]+\}\}/.test(subject.value + body.value)) { error.textContent = "Replace all template fields before sending."; return; }
        busy = true;
        send.disabled = true;
        save.disabled = true;
        error.textContent = "";
        try {
          const result = await api("/api/admin/emails", values());
          let note = "";
          try {
            await api("/api/admin/contacts", { email: to.value, name: "", status: "active" });
            if (draftId) await api("/api/admin/drafts/delete", { id: draftId });
          } catch { note = " The email was sent; saved people or drafts may need refreshing."; }
          dialog.close();
          selectedEmail = "";
          view = "Emails";
          bannerText = "Message sent to " + result.to + "." + note;
          await refresh();
        } catch (problem) {
          error.textContent = problem.message;
          if (!problem.status || problem.status >= 500) {
            uncertain = true;
            error.textContent += " Check Gmail Sent before trying again. This window will not repeat the send.";
            try { await refresh(); } catch {}
          }
        } finally { busy = false; save.disabled = false; send.disabled = !data.google.connected || uncertain; }
      }, "primary");
    send.disabled = !data.google.connected;
    const gmailDraft = btn("Save to Gmail Drafts", async () => {
      if (busy || !form.reportValidity()) return;
      busy = true; gmailDraft.disabled = true; send.disabled = true; save.disabled = true;
      try {
        await api("/api/admin/google/drafts", values());
        error.textContent = "Saved in Gmail Drafts. No email was sent.";
      } catch (problem) { error.textContent = problem.message + " If permission was denied, reconnect Google in Settings to grant draft access. Check Gmail Drafts before retrying."; }
      finally { busy = false; save.disabled = false; send.disabled = !data.google.connected || uncertain; }
    }, "secondary");
    gmailDraft.disabled = !data.google.connected;
    actions.append(btn("Close", close, "text-button"), save, gmailDraft, send);
    if (draftId) form.append(btn("Delete saved draft", async () => {
      if (busy || !confirm("Delete this saved draft?")) return;
      busy = true;
      try { await api("/api/admin/drafts/delete", { id: draftId }); dialog.close(); await refresh(); }
      catch (problem) { error.textContent = problem.message; }
      finally { busy = false; }
    }, "text-button"));
    form.append(error, actions);
    dialog.append(form);
    document.body.append(dialog);
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    dialog.showModal();
    to.focus();
  }

  function drawMeetings() {
    heading("MEETINGS", "Keep the handoff clear.", "PING bookings and the next two weeks on your primary calendar.");
    if (!data.google.connected) content.append(el("p", "Connect Google Calendar to check free time, add bookings, and invite guests.", "notice-banner"));
    const requests = (data.meetingRequests || []).filter((item) => item.start > Date.now() / 1000);
    const proposals = panel("Suggested times", requests.length ? `${requests.length} to review` : "No requests waiting");
    if (!requests.length) proposals.append(el("p", "When a guest suggests another time, it will appear here for you to approve.", "muted"));
    for (const item of requests) {
      const row = el("article", undefined, "meeting-row");
      const copy = el("div", undefined, "meeting-copy");
      copy.append(el("strong", item.meetingTitle || item.kind),
        el("span", `${item.name} · ${item.email}`),
        el("p", `${fmt(item.start)} · ${item.channel}`, "meeting-agenda"));
      if (item.agenda || item.notes) copy.append(el("p", item.agenda || item.notes, "meeting-agenda"));
      if (item.locationLabel) copy.append(el("p", item.locationLabel, "meeting-agenda"));
      if (item.locationUrl) { const link = el("a", "View location"); link.href = item.locationUrl; link.target = "_blank"; link.rel = "noopener noreferrer"; copy.append(link); }
      if (item.resourceUrl) { const link = el("a", "Open shared link"); link.href = item.resourceUrl; link.target = "_blank"; link.rel = "noopener noreferrer"; copy.append(link); }
      const approve = btn("Check and approve", async () => {
        approve.disabled = true;
        try {
          const result = await api(`/api/admin/meeting-requests/${encodeURIComponent(item.id)}/approve`, {});
          bannerText = result.calendarSync === "synced"
            ? "Meeting approved. Google Calendar sent the invitation to the guest."
            : "Meeting approved, but the calendar invitation needs a retry from Meetings.";
          await refresh();
        } catch (problem) { bannerText = problem.message; draw(); }
        finally { approve.disabled = false; }
      }, "secondary compact");
      row.append(copy, approve);
      proposals.append(row);
    }
    content.append(proposals);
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
    // Keep this Sunday-first: the Worker uses Date#getUTCDay() numbering.
    ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].forEach((name, index) => {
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

    const blocks = panel("Away / busy time", "Block sleep, travel, holidays, or any other time you do not want offered. These holds are added on top of your connected calendar.");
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
    const bookingLink = field(profile, "Your public booking link", "url", new URL("/", location.origin).href);
    bookingLink.readOnly = true;
    bookingLink.setAttribute("aria-describedby", "booking-link-help");
    const linkActions = el("div", undefined, "row");
    const linkStatus = el("span", "Put this link in your email signature or outreach CTA.", "fine-print");
    linkStatus.id = "booking-link-help";
    linkActions.append(btn("Copy booking link", async () => {
      try {
        await navigator.clipboard.writeText(bookingLink.value);
        linkStatus.textContent = "Booking link copied.";
      } catch {
        bookingLink.select();
        linkStatus.textContent = "Select and copy the link above.";
      }
    }, "secondary compact"), linkStatus);
    profile.append(linkActions);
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
    access.append(el("p", "Gmail access reads sent mail, creates drafts, and sends messages you choose. Calendar access checks availability and manages invitations on your primary calendar.", "muted"));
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
  setInterval(async () => {
    if (pollBusy || document.visibilityState !== "visible") return;
    pollBusy = true;
    try {
      const result = await api("/api/admin/emails");
      const opened = result.emails.filter((email) => email.openedAt && !knownOpenSignals.has(email.id));
      for (const email of result.emails) if (email.openedAt) knownOpenSignals.add(email.id);
      data.emails = result.emails;
      data.emailStats = result.stats || data.emailStats;
      if (opened.length) {
        const email = opened.sort((a, b) => a.openedAt - b.openedAt)[opened.length - 1];
        const message = `Open signal from ${email.to || "a recipient"} · ${fmt(email.openedAt)}. This is an image request, not proof of reading.`;
        bannerText = message;
        if ("Notification" in window && Notification.permission === "granted") {
          const notification = new Notification("PING open signal", { body: message, tag: "ping-open-" + email.id });
          notification.onclick = () => { window.focus(); view = "Emails"; selectedEmail = ""; draw(); };
        }
        draw();
      }
    } catch {}
    finally { pollBusy = false; }
  }, 15000);
}
async function managePage(cancelResult = "") {
  const [rawId, rawToken] = location.hash.slice(1).split(":");
  if (!rawId || !rawToken) throw new Error("Private management link required.");
  const auth = { id: decodeURIComponent(rawId), token: decodeURIComponent(rawToken) };
  const booking = await api("/api/manage", auth);
  const info = await api("/api/info");
  const actionStatus = typeof cancelResult === "object" ? cancelResult.status : cancelResult;
  const actionCalendar = typeof cancelResult === "object" ? cancelResult.calendarSync : "";
  document.body.classList.add("guest-app");
  const headerTag = document.querySelector(".tag");
  if (headerTag) headerTag.textContent = "Your conversation, on your terms.";
  app.replaceChildren();
  const panel = el("section", undefined, "panel manage-card");
  app.append(panel);
  add(panel, el("h1", actionStatus === "rescheduled" ? "Your new time is set." : "Change your meeting."));
  if (booking.status !== "booked") {
    panel.append(el("p", "This reservation has been cancelled.", "manage-time"));
    if (cancelResult === "failed") panel.append(el("p", "The host’s calendar could not be updated. Please contact the host.", "confirmation-note"));
    else if (cancelResult === "removed") panel.append(el("p", "The calendar invitation has been removed.", "confirmation-note"));
    panel.append(el("a", "Return to the booking page", "manage-action")).href = "/";
    return;
  }
  panel.append(el("p", `${fmt(booking.start)} – ${fmt(booking.end)}`, "manage-time"));
  panel.append(el("p", actionStatus === "rescheduled"
    ? actionCalendar === "synced" ? "Your new time is set. The calendar invitation has been updated."
      : actionCalendar === "failed" ? "Your new time is held, but the host’s calendar could not be updated. Please contact the host."
        : "Your new time is held. Please contact the host to confirm the calendar invitation."
    : "Choose another open time below. The host’s invitation will be updated when you confirm.", "confirmation-note"));
  const day = field(panel, `Choose a new day · ${info.zone}`, "date", dayStr(new Date(booking.start * 1000), info.zone));
  day.min = dayStr(new Date(), info.zone);
  day.max = dayStr(new Date(Date.now() + (info.horizon - 1) * 86400000), info.zone);
  const slots = el("div", undefined, "slots guest-slots manage-slots");
  const error = el("p", "", "error");
  error.setAttribute("role", "status");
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
        const button = btn(new Date(timestamp * 1000).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" }), () => {
          chosen = timestamp;
          for (const child of slots.children) {
            const selected = child === button;
            child.classList.toggle("selected", selected);
            child.setAttribute("aria-pressed", String(selected));
          }
        });
        button.setAttribute("aria-pressed", "false");
        slots.append(button);
      }
      if (!result.slots.length) slots.append(el("p", "No times on this day. Try another date.", "empty-slots"));
    } catch (problem) { error.textContent = problem.message; }
  };
  day.onchange = load;
  await load();
  panel.append(btn("Confirm new time", async () => {
    try {
      if (chosen === null) throw new Error("Choose a time.");
      const updated = await api("/api/reschedule", { ...auth, start: chosen });
      await managePage({ status: "rescheduled", calendarSync: updated.calendarSync });
    } catch (problem) { error.textContent = problem.message; }
  }, "primary"), btn("Cancel reservation", async () => {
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
