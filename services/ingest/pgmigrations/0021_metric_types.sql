-- What type each metric has that arrives by Prometheus remote write. Version 1.0 of
-- that protocol sends values without a type. The types come in requests of their own,
-- once a minute, and each request can reach another receiver, so they are kept here
-- for all of them. Metrics that arrive by OTLP carry their type and are not here.
--
-- Nobody loses data with these rows: a receiver that finds none waits for the types
-- again, as it does for a metric that is new.
--
-- The receiver writes at most as many names for a workspace as it may have active
-- series, and a name that is here only once an hour. Names that have not been sent for
-- as long as the workspace keeps its data go with the retention sweep.
CREATE TABLE IF NOT EXISTS metric_types
(
    workspace_id TEXT        NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    -- Of a metric family: a histogram's is without _count, _sum and _bucket.
    name         TEXT        NOT NULL,
    -- As Prometheus calls it, "unknown" for one that its exporter gives no type. Empty:
    -- the metric has been sent, and its type has not.
    type         TEXT        NOT NULL,
    -- With an empty type, the receiver waits for one until two minutes after this.
    first_seen   TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen    TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, name)
);
