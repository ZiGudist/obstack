-- Where each running total stood when it was last stored, for a deployment that
-- keeps its telemetry in ClickHouse. (With telemetry in Postgres the telemetry
-- schema has its own two of these tables, and these stay empty.) OpenTelemetry's
-- SDKs send the total since their process started, and what is kept is how much it
-- grew, so whoever stores an export needs the total before it. Several receivers can
-- share this database, and any of them can be the next one a sender reaches.
--
-- Nobody loses data with these rows: a receiver that finds a workspace's rows gone
-- starts over, and stores the next growth instead of this one.
--
-- A receiver from before this migration does not know these tables. If one has
-- stored running totals after a newer one did, empty both tables before the newer
-- one takes over again. Otherwise it counts that growth a second time.

-- One row per workspace that sends running totals. Whoever stores some of them locks
-- their workspace's row until it commits, so two receivers never work from the same
-- baseline. A receiver that stores those of several workspaces at once locks them in
-- the order of their ids, so two receivers never wait for each other.
CREATE TABLE IF NOT EXISTS counter_workspaces
(
    workspace_id TEXT   PRIMARY KEY,
    -- In nanoseconds, like every time here: from when on every process of the
    -- workspace is in counter_baselines. One that started later and is not there has
    -- never been counted.
    since        BIGINT NOT NULL
);

-- One row per series and process that counts it: a restarted process and a second
-- copy of it start from zero, under the same series. Every export that finds its
-- series grown rewrites their rows, so half of each page is free for the new
-- version, and no index but the key exists for it to touch.
CREATE TABLE IF NOT EXISTS counter_baselines
(
    workspace_id TEXT             NOT NULL,
    series_hash  BIGINT           NOT NULL,
    -- The start time that the points name, which tells processes apart, or 0 for a
    -- sender that does not know when its total began.
    stream       BIGINT           NOT NULL,
    -- Of stream 0: the start time its last point did name.
    start_time   BIGINT           NOT NULL,
    at           BIGINT           NOT NULL,
    -- The sum's total, or a histogram's sum of observations.
    value        DOUBLE PRECISION NOT NULL,
    -- A histogram's, as the bigint with the same 64 bits. NULL buckets: none.
    count        BIGINT           NOT NULL,
    buckets      BIGINT[],
    PRIMARY KEY (workspace_id, series_hash, stream)
) WITH (fillfactor = 50);
