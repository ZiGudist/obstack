-- Where a span ran: production, staging, a developer's machine. It is the resource's
-- deployment.environment.name, or the older deployment.environment, as it was sent. A row
-- stored before this migration has '' and means "not known".
--
-- 0003_span_peers.sql says why the ALTER gives up instead of waiting.
SET LOCAL lock_timeout = '3s';
ALTER TABLE spans
    ADD COLUMN IF NOT EXISTS environment text COLLATE pg_c_utf8 NOT NULL DEFAULT '';
