import assert from "node:assert/strict";
import test from "node:test";
import { reviewEmail } from "../public/email-review.js";

test("email review handles missing and non-string input without coercing objects", () => {
  for (const input of [undefined, null, [], 12, { subject: {}, body: false }]) {
    const result = reviewEmail(input);
    assert.equal(result.status, "empty");
    assert.equal(result.wordCount, 0);
    assert.equal(result.readingSeconds, 0);
    assert.deepEqual(result.findings.map((item) => item.id), ["missing-subject", "missing-body"]);
  }
});

test("short specific email has no generic wording findings or invented edits", () => {
  const subject = "Question about your Atlas design role";
  const body = "Hi Maya,\n\nI saw your team is hiring a product designer for Atlas. My recent project focused on making onboarding easier for new users.\n\nWould you be open to a 15-minute chat about the role?\n\nThanks,\nSam";
  const result = reviewEmail({ subject, body });
  assert.equal(result.status, "clear");
  assert.deepEqual(result.findings, []);
  assert.ok(result.wordCount > 35);
  assert.ok(result.readingSeconds > 0);
  assert.match(result.summary, /Check the facts/);
  assert.equal(Object.hasOwn(result, "rewrittenBody"), false);
});

test("common filler gets concrete suggestions without claiming AI authorship", () => {
  const result = reviewEmail({
    subject: "Quick question",
    body: "I hope this email finds you well. I'm reaching out to leverage our synergies and unlock your full potential. I would love to connect.",
  });
  const ids = result.findings.map((item) => item.id);
  for (const id of ["generic-subject", "generic-opener", "reaching-out", "leverage", "synergy", "unlock-potential", "vague-ask"]) assert.ok(ids.includes(id), id);
  assert.equal(result.findings.find((item) => item.id === "leverage").replacement, "to use");
  assert.equal(result.findings.some((item) => /AI[- ](?:written|generated)|detected AI/i.test(item.detail + item.title)), false);
});

test("long draft and dense paragraph surface distinct readability suggestions", () => {
  const result = reviewEmail({ subject: "A detailed idea", body: "Useful context ".repeat(110) + "Would you like to discuss it?" });
  const ids = result.findings.map((item) => item.id);
  assert.ok(ids.includes("long-body"));
  assert.ok(ids.includes("long-paragraph"));
  assert.ok(ids.includes("long-sentence"));
  assert.match(result.findings.find((item) => item.id === "long-body").detail, /Longer replies may need/);
});

test("questions in URLs do not count as requests and several asks are qualified", () => {
  const one = reviewEmail({ subject: "Portfolio for Atlas", body: "Here is the project: https://example.org/work?project=atlas&view=one. Would a short conversation be useful?" });
  assert.equal(one.findings.some((item) => item.id === "multiple-questions"), false);
  const many = reviewEmail({ subject: "Portfolio for Atlas", body: "Could you review my work? Can we talk on Friday? Would you introduce me to your manager?" });
  const issue = many.findings.find((item) => item.id === "multiple-questions");
  assert.match(issue.detail, /3 question marks/);
  assert.match(issue.detail, /If they ask for different actions/);
});

test("template fields and subject problems are flagged without matching ordinary brackets", () => {
  const template = reviewEmail({ subject: "A note for {{company}}", body: "Hi [first_name], could you take a look?" });
  assert.ok(template.findings.some((item) => item.id === "placeholder"));
  const normal = reviewEmail({ subject: "Report [draft]", body: "Can you review the [draft] by Friday?" });
  assert.equal(normal.findings.some((item) => item.id === "placeholder"), false);
  const subject = reviewEmail({ subject: "A VERY LONG SUBJECT ABOUT A NEW PRODUCT IDEA THAT TAKES TOO MANY WORDS TO EXPLAIN", body: "Can we talk?" });
  assert.ok(subject.findings.some((item) => item.id === "long-subject"));
  assert.ok(subject.findings.some((item) => item.id === "caps-subject"));
});

test("markup and code in a draft remain ordinary text", () => {
  const body = '<script>globalThis.pingReviewExecuted = true</script>\nLet me know your thoughts. <img src=x onerror="alert(1)">';
  const before = globalThis.pingReviewExecuted;
  const result = reviewEmail({ subject: "Text sample", body });
  assert.equal(globalThis.pingReviewExecuted, before);
  assert.ok(result.findings.some((item) => item.id === "vague-ask"));
  assert.equal(JSON.parse(JSON.stringify(result)).wordCount, result.wordCount);
  assert.equal(body.includes("<script>"), true);
});

test("review is bounded and tells the user when some text was not checked", () => {
  const result = reviewEmail({ subject: "s".repeat(1500), body: "word ".repeat(20000) });
  assert.equal(result.truncated, true);
  assert.equal(result.subjectCharacters, 1000);
  assert.equal(result.wordCount, 10000);
  assert.equal(result.findings[0].id, "review-limit");
});

test("opt-in replacements are exact substrings and preserve facts and line endings", () => {
  const input = { subject: "Question for {{company}}", body: "I hope this email finds you well.\r\n\r\nIn order to review the Atlas project, I need the brief. Could you send it?" };
  const before = { ...input };
  const result = reviewEmail(input);
  assert.deepEqual(input, before);
  for (const item of result.findings) {
    assert.ok(item.field === "subject" || item.field === "body");
    if (item.excerpt) assert.ok(input[item.field].includes(item.excerpt), item.id);
  }
  const opener = result.findings.find((item) => item.id === "generic-opener");
  assert.equal(opener.replacement, "");
  const trimmed = input.body.replace(opener.excerpt, opener.replacement);
  assert.equal(trimmed, "In order to review the Atlas project, I need the brief. Could you send it?");
  const shorter = result.findings.find((item) => item.id === "in-order-to");
  assert.equal(shorter.replacement, "To");
  assert.equal(trimmed.replace(shorter.excerpt, shorter.replacement), "To review the Atlas project, I need the brief. Could you send it?");
  assert.equal(result.findings.find((item) => item.id === "placeholder").field, "subject");
});

test("advisory wording has no replacement when a literal edit could change the meaning", () => {
  const result = reviewEmail({ subject: "Question on finance", body: "I hope you're well enough to review my note on financial leverage. Could you send feedback?" });
  const opener = result.findings.find((item) => item.id === "generic-opener");
  const leverage = result.findings.find((item) => item.id === "leverage");
  assert.equal(Object.hasOwn(opener, "replacement"), false);
  assert.equal(Object.hasOwn(leverage, "replacement"), false);
});
