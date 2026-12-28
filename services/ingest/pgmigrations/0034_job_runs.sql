-- An alert on something that runs on a schedule and stopped: what the evaluator
-- remembers of its runs (services/ingest/internal/alerting/job.go). Only a rule whose
-- condition has the source "job" ever has either.
--
-- last_run_at is when the job last ended a run, by the traces that were read so far.
-- NULL is a job that was never seen, which never alerts. It is remembered here because
-- a workspace can keep its traces for a shorter time than a job may stay away, and
-- because finding it again means reading every trace since.
--
-- runs_unknown_until is the end of the last outage of our own. A run before it may have
-- been reported and not stored, so it is not held against the job.
--
-- Both are nullable and have no default, so no row is written. An older evaluator and an
-- older web app read and write neither. The table is in use every minute, and what comes
-- after a migration that waits for it would wait behind it, so it gives up instead: run
-- it again.
SET LOCAL lock_timeout = '3s';
ALTER TABLE alert_rules
    ADD COLUMN IF NOT EXISTS last_run_at TIMESTAMPTZ NULL,
    ADD COLUMN IF NOT EXISTS runs_unknown_until TIMESTAMPTZ NULL;
