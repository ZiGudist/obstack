-- Where a span ran: production, staging, a developer's machine. It is the resource's
-- deployment.environment.name, or the older deployment.environment, as it was sent. A row
-- stored before this migration has '' and means "not known".
--
-- Parts that are on disk already stay as they are.
ALTER TABLE obstack.spans
    ADD COLUMN IF NOT EXISTS environment LowCardinality(String) AFTER service;
