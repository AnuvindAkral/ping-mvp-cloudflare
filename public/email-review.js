// Local English wording checks. Findings are plain text suggestions, never HTML
// or a claim about who wrote an email. The caller decides which edits to make.
const MAX_SUBJECT_CHARS = 1000;
const MAX_BODY_CHARS = 50000;

const PHRASES = [
  {
    id: "generic-opener",
    pattern: /\b(?:i hope (?:this (?:email|message) finds you well|you(?:['’]re| are) (?:doing )?well)|hope (?:this (?:email|message) finds you well|you(?:['’]re| are) (?:doing )?well))\b/i,
    title: "Start with the reason for your note",
    detail: "This opener is familiar but does not explain why you chose this person. Consider starting with a relevant detail you can verify.",
  },
  {
    id: "reaching-out",
    pattern: /\b(?:i am|i['’]m|we are|we['’]re) reaching out(?: to you)?\b/i,
    title: "Get to the point sooner",
    detail: "The reader already knows you are contacting them. Try starting with what you noticed or what you are asking.",
  },
  {
    id: "leverage",
    pattern: /\bleverag(?:e|es|ed|ing)\b/i,
    title: "Use a more familiar verb",
    detail: "If you mean use, say use. If you mean something more specific, name the action.",
  },
  {
    id: "in-order-to",
    pattern: /\bin order to\b/i,
    title: "Use the shorter phrase",
    detail: "In most sentences, to says the same thing in fewer words.",
    replacement: "to",
  },
  {
    id: "point-in-time",
    pattern: /\bat this point in time\b/i,
    title: "Say now",
    detail: "Now is a shorter way to express the same time.",
    replacement: "now",
  },
  {
    id: "in-the-event",
    pattern: /\bin the event that\b/i,
    title: "Say if",
    detail: "If keeps the condition clear without the extra words.",
    replacement: "if",
  },
  {
    id: "synergy",
    pattern: /\bsynerg(?:y|ies|istic)\b/i,
    title: "Name the benefit",
    detail: "Explain what each person could contribute or what you could work on together. A concrete benefit is easier to assess.",
  },
  {
    id: "hype",
    pattern: /\b(?:game[ -]chang(?:ing|er)|revolutionary|cutting[ -]edge|world[ -]class|unparalleled|groundbreaking)\b/i,
    title: "Replace the claim with evidence",
    detail: "A short example or a result you can support gives the reader more to work with than a superlative.",
  },
  {
    id: "generic-praise",
    pattern: /\b(?:incredibly|deeply|truly|genuinely) (?:impressed|inspired|excited|passionate)\b/i,
    title: "Make the praise specific",
    detail: "If the praise matters, name the particular work and what caught your attention. Keep only details that are true.",
  },
  {
    id: "unlock-potential",
    pattern: /\b(?:unlock(?:ing)? (?:the |your |our )?(?:full )?potential|take (?:\w+\s+){0,4}to the next level)\b/i,
    title: "Describe the actual outcome",
    detail: "Say what would improve, for whom, and how. Avoid promising results you cannot support.",
  },
  {
    id: "touch-base",
    pattern: /\b(?:touch(?:ing)? base|circle back|circling back|just checking in|just following up)\b/i,
    title: "Give the follow-up a reason",
    detail: "Mention the earlier question or add one useful update. Make it easy to reply without rereading the full thread.",
  },
  {
    id: "filler-transition",
    pattern: /\b(?:it is worth noting(?: that)?|it's worth noting(?: that)?|in today's (?:fast[ -]paced|ever[ -]evolving|digital) (?:world|landscape))\b/i,
    title: "Remove the setup phrase",
    detail: "Try stating the useful point directly. Keep this wording only if it adds meaning in context.",
  },
];

function words(value) {
  return value.match(/[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu) || [];
}

function finding(id, category, title, detail, extra = {}) {
  return { id, category, field: category === "subject" ? "subject" : "body", title, detail, ...extra };
}

function matchCase(value, example) {
  if (example === example.toUpperCase()) return value.toUpperCase();
  return /^[A-Z]/.test(example) ? value[0].toUpperCase() + value.slice(1) : value;
}

export function reviewEmail(input = {}) {
  const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const rawSubject = typeof source.subject === "string" ? source.subject : "";
  const rawBody = typeof source.body === "string" ? source.body : "";
  const subject = rawSubject.slice(0, MAX_SUBJECT_CHARS).trim();
  const body = rawBody.slice(0, MAX_BODY_CHARS).trim();
  const wordCount = words(body).length;
  const findings = [];
  const truncated = rawSubject.length > MAX_SUBJECT_CHARS || rawBody.length > MAX_BODY_CHARS;

  if (!subject) {
    findings.push(finding("missing-subject", "subject", "Add a subject", "Give the recipient a short, accurate reason to open this email."));
  } else {
    if (subject.length > 70 || words(subject).length > 10) {
      findings.push(finding("long-subject", "subject", "Shorten the subject", "Try keeping the main topic within about 70 characters so it is easier to scan on a phone."));
    }
    if (/^(?:quick question|hello|hi|opportunity|checking in|following up)[.!?]*$/i.test(subject)) {
      findings.push(finding("generic-subject", "subject", "Make the subject more specific", "Name the work, role, or earlier conversation. Use details that match the message.", { excerpt: subject }));
    }
    const letters = subject.replace(/[^a-z]/gi, "");
    if (letters.length > 10 && letters === letters.toUpperCase()) {
      findings.push(finding("caps-subject", "subject", "Use ordinary capitalization", "A subject in all capitals can feel forceful. Keep capitals for names and abbreviations."));
    }
  }

  if (!body) {
    findings.push(finding("missing-body", "clarity", "Write your note", "Include why you chose this person, the useful context, and one next step."));
  } else {
    const placeholderPattern = /\{\{[^}\n]{1,80}\}\}|\[(?:first[ _]?name|last[ _]?name|name|company|role|recipient|insert[^\]\n]{0,60})\]/i;
    const subjectPlaceholder = subject.match(placeholderPattern);
    const placeholder = subjectPlaceholder || body.match(placeholderPattern);
    if (placeholder) {
      findings.push(finding("placeholder", "clarity", "Replace the placeholder", "Check the name and details before sending. Do not leave a template field in the message.", { field: subjectPlaceholder ? "subject" : "body", excerpt: placeholder[0] }));
    }
    if (wordCount > 180) {
      findings.push(finding("long-body", "clarity", "Look for a shorter first note", `This draft has ${wordCount} words. For an initial email, consider keeping only the relevant context and one request. Longer replies may need the detail.`));
    }
    const longParagraph = body.split(/\n\s*\n/).find((part) => words(part).length > 90);
    if (longParagraph) {
      findings.push(finding("long-paragraph", "clarity", "Break up the dense paragraph", "Give each paragraph one job: context, reason to talk, or next step. A few short paragraphs are easier to scan."));
    }

    const prose = body.replace(/https?:\/\/\S+/gi, "link").replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, "address");
    const longSentence = body.split(/[.!?]+(?:\s|$)/).find((sentence) => words(sentence).length > 35);
    if (longSentence) {
      findings.push(finding("long-sentence", "clarity", "Split the longest sentence", "This sentence has more than 35 words. Try separating the context from the request.", { excerpt: longSentence.trim().slice(0, 160) }));
    }
    const questionCount = (prose.match(/\?/g) || []).length;
    if (questionCount > 1) {
      findings.push(finding("multiple-questions", "clarity", "Choose one main question", `There are ${questionCount} question marks. If they ask for different actions, choose the most useful one for a first reply.`));
    }

    const vagueAsk = body.match(/\b(?:let me know (?:your thoughts|what you think)|(?:i(?:['’]d| would)|we(?:['’]d| would)) love to (?:connect|chat)|pick your brain)\b/i);
    if (vagueAsk) {
      findings.push(finding("vague-ask", "clarity", "Make the next step easy to answer", "Ask one specific question or suggest a brief conversation with a clear purpose. Avoid making the reader work out what you need.", { excerpt: vagueAsk[0] }));
    } else if (wordCount >= 15 && !/\?|\b(?:please|reply|respond|open to|available for|(?:would|could|can|will) you|let me know|interested in|may i)\b/i.test(prose)) {
      findings.push(finding("next-step", "clarity", "Check the next step", "I did not find a common request phrase or question. If you want a reply, make the action clear; an update may not need one."));
    }

    for (const phrase of PHRASES) {
      let match = body.match(phrase.pattern);
      if (!match) continue;
      let replacement = phrase.replacement;
      if (phrase.id === "generic-opener") {
        const fullOpener = body.match(new RegExp("^" + phrase.pattern.source + "(?:[.!](?=\\s|$)|$)\\s*", "i"));
        if (fullOpener) {
          match = fullOpener;
          replacement = "";
        }
      } else if (phrase.id === "leverage") {
        const verbPhrase = body.match(/\bto leverage\b/i);
        if (verbPhrase) {
          match = verbPhrase;
          replacement = "to use";
        }
      }
      findings.push(finding(phrase.id, "wording", phrase.title, phrase.detail, {
        excerpt: match[0],
        ...(typeof replacement === "string" ? { replacement: replacement ? matchCase(replacement, match[0]) : "" } : {}),
      }));
    }
  }

  if (truncated) {
    findings.unshift(finding("review-limit", "clarity", "Only part of this draft was reviewed", "The review checks the first 1,000 subject characters and 50,000 body characters. Shorten the draft to review it in full."));
  }
  const status = !subject && !body ? "empty" : findings.length ? "review" : "clear";
  let summary = "No common wording issues found. Check the facts and tone before sending.";
  if (status === "empty") summary = "Add a subject and message to check your draft.";
  else if (findings.length) summary = "Consider these edits, then check the details yourself.";
  return {
    status,
    summary,
    wordCount,
    readingSeconds: Math.ceil(wordCount / 200 * 60),
    subjectCharacters: subject.length,
    truncated,
    findings,
    privacy: "English wording checks run in your browser. Your draft is not sent to an AI service.",
  };
}
