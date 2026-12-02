CREATE EXTENSION IF NOT EXISTS pgcrypto;

DO $$ BEGIN
  CREATE TYPE job_status AS ENUM ('pending', 'running', 'delivered', 'failed', 'cancelled');
EXCEPTION
  WHEN duplicate_object THEN NULL;
END $$;

CREATE TABLE IF NOT EXISTS projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL UNIQUE,
  callback_url TEXT NOT NULL,
  allowed_types TEXT[] NOT NULL,
  api_key_hash TEXT NOT NULL UNIQUE,
  webhook_secret_encrypted TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  payload JSONB NOT NULL,
  idempotency_key TEXT NOT NULL,
  run_at TIMESTAMPTZ NOT NULL,
  next_attempt_at TIMESTAMPTZ NOT NULL,
  status job_status NOT NULL DEFAULT 'pending',
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  lease_token UUID,
  lease_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  CONSTRAINT jobs_project_idempotency_unique UNIQUE (project_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS jobs_pending_next_attempt_idx
  ON jobs (next_attempt_at)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS jobs_running_lease_until_idx
  ON jobs (lease_until)
  WHERE status = 'running';

CREATE INDEX IF NOT EXISTS jobs_project_pending_idx
  ON jobs (project_id)
  WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS job_attempts (
  job_id UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  attempt_no INTEGER NOT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ,
  http_status INTEGER,
  error TEXT,
  PRIMARY KEY (job_id, attempt_no)
);
