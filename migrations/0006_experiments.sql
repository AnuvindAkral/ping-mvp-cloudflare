CREATE TABLE outreach_experiments (
  id TEXT PRIMARY KEY,
  details_ciphertext TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'complete')),
  created INTEGER NOT NULL,
  completed INTEGER
);
ALTER TABLE outreach_emails ADD COLUMN experiment_id TEXT REFERENCES outreach_experiments(id);
ALTER TABLE outreach_emails ADD COLUMN experiment_variant TEXT CHECK (experiment_variant IN ('A', 'B'));
CREATE INDEX outreach_emails_experiment ON outreach_emails(experiment_id, experiment_variant, send_state);
