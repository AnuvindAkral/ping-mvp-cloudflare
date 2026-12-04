export const templates = [
  { name: "Role enquiry", subject: "{{company}} — {{role}}", body: "Hi {{name}},\n\n{{context}}\n\nI'm interested in {{role}} at {{company}}. {{proof}}\n\nWould you be open to a short conversation, or is there someone else I should contact?\n\n{{sender}}" },
  { name: "Project conversation", subject: "A question about {{company}}", body: "Hi {{name}},\n\n{{context}}\n\n{{proof}}\n\nI'd like to understand how your team approaches this. Would a 15-minute conversation be useful?\n\n{{sender}}" },
  { name: "Follow-up", subject: "Following up on {{topic}}", body: "Hi {{name}},\n\nFollowing up on my note about {{topic}}. {{update}}\n\nIs this relevant to your team right now? If the timing isn't right, I understand.\n\n{{sender}}" },
];

export function personalize(template, values) {
  return template.replace(/\{\{([a-zA-Z_]+)\}\}/g, (match, key) =>
    Object.hasOwn(values, key) && String(values[key]).trim() ? String(values[key]).trim() : match);
}

// Bounded CSV reader: quoted commas, escaped quotes and multiline cells.
export function parseContacts(text) {
  if (typeof text !== "string" || text.length > 250000) throw new Error("Choose a CSV under 250 KB.");
  const rows = []; let row = [], cell = "", quoted = false;
  text = text.replace(/^\uFEFF/, "");
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (c === '"') {
      if (quoted && text[i + 1] === '"') { cell += '"'; i++; }
      else if (quoted || cell === "") quoted = !quoted;
      else throw new Error("Unexpected quote in CSV.");
    } else if (c === undefined || (!quoted && (c === ',' || c === '\n' || c === '\r'))) {
      row.push(cell.trim()); cell = "";
      if (c !== ',') {
        if (row.some(Boolean)) rows.push(row);
        row = [];
        if (c === '\r' && text[i + 1] === '\n') i++;
      }
    } else cell += c;
  }
  if (quoted) throw new Error("Unclosed CSV quote.");
  if (!rows.length) throw new Error("Paste a CSV with an email column.");
  const headers = rows.shift().map(x => x.toLowerCase());
  if (!headers.includes("email") || new Set(headers).size !== headers.length) throw new Error("Use unique column names including email.");
  if (rows.length > 500) throw new Error("Import at most 500 people at a time.");
  const seen = new Set();
  return rows.map((r, i) => {
    if (r.length !== headers.length) throw new Error(`Row ${i + 2}: column count differs from the header.`);
    const value = Object.fromEntries(headers.map((h, j) => [h, r[j]]));
    const email = value.email.toLowerCase();
    if (!/^[^\s<>@,;]+@[^\s<>@,;]+\.[^\s<>@,;]+$/.test(email)) throw new Error(`Row ${i + 2}: invalid email address.`);
    if (seen.has(email)) return null;
    seen.add(email);
    return { email, name: value.name || "", company: value.company || "", context: value.context || "" };
  }).filter(Boolean);
}
