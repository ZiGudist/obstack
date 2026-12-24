-- Where each running total stood when it was last stored. OpenTelemetry's SDKs
-- send the total since their process started, and what is kept is how much it grew,
-- so whoever stores an export needs the total before it. Several receivers can
-- share this database, and any of them can be the next one a sender reaches.
--
-- A receiver from before this migration does not know these tables. If one has
-- stored running totals after a newer one did, empty both tables before the newer
-- one takes over again. Otherwise it counts that growth a second time.

-- One row per workspace that sends running totals. An export of them locks its
-- workspace's row until it commits, so two of one workspace never work from the
-- same baseline, and those of different workspaces never wait for each other.
CREATE TABLE IF NOT EXISTS counter_workspaces
(
    -- From when on every process of the workspace is in counter_baselines. One that
    -- started later and is not there has never been counted.
    since        bigint NOT NULL,
    workspace_id text COLLATE pg_c_utf8 NOT NULL,
    PRIMARY KEY (workspace_id)
);

-- One row per series and process that counts it: a restarted process and a second
-- copy of it start from zero, under the same series. Every export that finds its
-- series grown rewrites their rows, so half of each page is free for the new
-- version, and no index but the key exists for it to touch.
CREATE TABLE IF NOT EXISTS counter_baselines
(
    series_hash  bigint           NOT NULL,
    -- The start time that the points name, which tells processes apart, or 0 for a
    -- sender that does not know when its total began.
    stream       bigint           NOT NULL,
    -- Of stream 0: the start time its last point did name.
    start_time   bigint           NOT NULL,
    at           bigint           NOT NULL,
    -- The sum's total, or a histogram's sum of observations.
    value        double precision NOT NULL,
    -- A histogram's, as the bigint with the same 64 bits. NULL buckets: none.
    count        bigint           NOT NULL,
    workspace_id text COLLATE pg_c_utf8 NOT NULL,
    buckets      bigint[],
    PRIMARY KEY (workspace_id, series_hash, stream)
) WITH (fillfactor = 50);
