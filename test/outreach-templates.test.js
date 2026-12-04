import test from "node:test";
import assert from "node:assert/strict";
import { parseContacts, personalize, templates } from "../public/outreach-templates.js";

test("CSV handles quoted data, multiline context and duplicate emails", () => {
  const people = parseContacts('email,name,context\r\na@example.org,"Alex, A","One\nTwo"\r\nA@example.org,Alex,duplicate');
  assert.equal(people.length, 1);
  assert.equal(people[0].name, "Alex, A");
  assert.equal(people[0].context, "One\nTwo");
});
test("CSV rejects malformed and oversized input", () => {
  for (const csv of ['name\nAlex', 'email\ninvalid', 'email,email\na@b.co,a@b.co', 'email,name\na@b.co,"Alex', 'email\na@b.co,extra', 'x'.repeat(250001)]) assert.throws(() => parseContacts(csv));
});
test("Templates retain missing facts for review and do not interpret supplied code", () => {
  assert.equal(personalize('{{name}} {{proof}}', { name: '<script>x</script>' }), '<script>x</script> {{proof}}');
  assert.equal(templates.length, 3);
});
