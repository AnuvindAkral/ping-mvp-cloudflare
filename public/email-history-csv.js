const headers = ["sent at", "recipient", "from", "subject", "content", "content type", "tracked", "first open signal", "replied at"];

function cell(value) {
  const text = String(value ?? "");
  // Prevent spreadsheet formula execution when exported email fields are opened in Excel/Sheets.
  const safe = /^[\u0000-\u0020]*[=+@-]/.test(text) ? "'" + text : text;
  return '"' + safe.replace(/"/g, '""') + '"';
}

export function emailHistoryCsv(emails) {
  const lines = [headers.map(cell).join(","), ...emails.map((email) => [
    email.sentAt ? new Date(email.sentAt * 1000).toISOString() : "",
    email.to,
    email.from,
    email.subject,
    email.content,
    email.contentType,
    email.tracked ? "yes" : "no",
    email.openedAt ? new Date(email.openedAt * 1000).toISOString() : "",
    email.repliedAt ? new Date(email.repliedAt * 1000).toISOString() : "",
  ].map(cell).join(","))];
  return "\uFEFF" + lines.join("\r\n");
}
