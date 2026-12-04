import { fail, randomId, seal, unseal } from "./google-crypto.js";

function checkedId(id) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{16,80}$/.test(id)) fail(400, "Choose a valid experiment.");
  return id;
}

export async function createExperiment(env, input) {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  const hypothesis = typeof input.hypothesis === "string" ? input.hypothesis.trim() : "";
  if (!name || name.length > 80 || !hypothesis || hypothesis.length > 500) {
    fail(400, "Add a short experiment name and one clear hypothesis.");
  }
  const id = randomId();
  const created = Math.floor(Date.now() / 1000);
  const details = await seal(env, { name, hypothesis });
  await env.DB.prepare("INSERT INTO outreach_experiments (id, details_ciphertext, status, created) VALUES (?, ?, 'active', ?)")
    .bind(id, details, created).run();
  return { id, name, hypothesis, status: "active", created, variants: { A: { sent: 0, opened: 0, replied: 0 }, B: { sent: 0, opened: 0, replied: 0 } } };
}

export async function listExperiments(env) {
  const { results = [] } = await env.DB.prepare(
    "SELECT e.id, e.details_ciphertext, e.status, e.created, e.completed, "
    + "o.experiment_variant AS variant, COUNT(o.id) AS sent, "
    + "SUM(CASE WHEN o.opened_at IS NOT NULL THEN 1 ELSE 0 END) AS opened, "
    + "SUM(CASE WHEN o.replied_at IS NOT NULL THEN 1 ELSE 0 END) AS replied "
    + "FROM outreach_experiments e LEFT JOIN outreach_emails o "
    + "ON o.experiment_id = e.id AND o.send_state = 'sent' "
    + "GROUP BY e.id, o.experiment_variant ORDER BY e.created DESC",
  ).all();
  const experiments = new Map();
  for (const row of results) {
    let item = experiments.get(row.id);
    if (!item) {
      item = { id: row.id, ...await unseal(env, row.details_ciphertext), status: row.status, created: row.created,
        completed: row.completed || null, variants: { A: { sent: 0, opened: 0, replied: 0 }, B: { sent: 0, opened: 0, replied: 0 } } };
      experiments.set(row.id, item);
    }
    if (row.variant === "A" || row.variant === "B") {
      item.variants[row.variant] = { sent: Number(row.sent || 0), opened: Number(row.opened || 0), replied: Number(row.replied || 0) };
    }
  }
  return [...experiments.values()];
}

export async function completeExperiment(env, input) {
  const id = checkedId(input.id);
  const result = await env.DB.prepare("UPDATE outreach_experiments SET status = 'complete', completed = ? WHERE id = ? AND status = 'active'")
    .bind(Math.floor(Date.now() / 1000), id).run();
  if (Number(result.meta?.changes || 0) !== 1) fail(404, "Active experiment not found.");
  return { id, status: "complete" };
}

export async function validateExperimentTag(env, idValue, variant) {
  if (idValue === undefined && variant === undefined) return { id: null, variant: null };
  if (variant !== "A" && variant !== "B") fail(400, "Choose variant A or B.");
  const id = checkedId(idValue);
  const row = await env.DB.prepare("SELECT status FROM outreach_experiments WHERE id = ?").bind(id).first();
  if (!row || row.status !== "active") fail(409, "This experiment is complete or unavailable.");
  return { id, variant };
}
