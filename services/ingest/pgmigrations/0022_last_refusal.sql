-- When a key last had something refused, and why, in a sentence that ingest wrote. The
-- dropped_* columns beside them say how many. Some senders have no field in their
-- protocol for "one of these was refused", so the Connections page is the only place
-- where the owner of the key can read it.
--
-- From the record, the sentence holds at most the name of a service, a metric or a span,
-- and the time that was wrong: never a log line's body or an attribute. NULL: nothing
-- was refused since this migration, or a receiver from before it did the counting, so a
-- reader has to do without it.
--
-- Nullable and without a default, so no row is rewritten. The ALTER still needs the
-- table to itself for a moment. Behind a long read it would wait, and every receiver
-- would wait behind it, so it gives up instead: run the migration again.
SET LOCAL lock_timeout = '3s';
ALTER TABLE api_key_health
    ADD COLUMN IF NOT EXISTS last_refused_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_refusal    TEXT;
