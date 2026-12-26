-- Metrics over time without their minutes. A chart of a day read 1,440 rows for each
-- series, from as many pages, and one of many series never came back. These hold the
-- same numbers by five minutes and by a quarter of an hour, which are the steps that the
-- charts of 6 and of 24 hours have.
--
-- A row is filled once, from the minutes, after its interval has ended. Until then the
-- minutes are read, so a chart is as new as it was.
CREATE TABLE IF NOT EXISTS metric_points_5m
(
    series_hash    bigint           NOT NULL,
    -- The start of the interval.
    bucket         bigint           NOT NULL,
    -- As in metric_points_1m, added up.
    sum_delta      double precision NOT NULL,
    points         double precision NOT NULL,
    gauge_min      double precision NOT NULL,
    gauge_max      double precision NOT NULL,
    gauge_last     double precision NOT NULL,
    gauge_last_at  bigint           NOT NULL,
    h_sum          double precision NOT NULL,
    h_count        double precision NOT NULL,
    -- The first and the last minute that has a row, and how many have one.
    first_minute   bigint           NOT NULL,
    last_minute    bigint           NOT NULL,
    minutes        int              NOT NULL,
    workspace_id   text COLLATE pg_c_utf8 NOT NULL,
    bounds         double precision[] NOT NULL,
    hist_counts    double precision[] NOT NULL,
    PRIMARY KEY (workspace_id, series_hash, bucket)
);

CREATE TABLE IF NOT EXISTS metric_points_15m (LIKE metric_points_5m INCLUDING ALL);

-- Up to when each of the two is filled: every interval that starts before `filled_until`
-- is in its table, and the later ones are read from the minutes.
CREATE TABLE IF NOT EXISTS metric_history
(
    step_minutes int    NOT NULL PRIMARY KEY,
    filled_until bigint NOT NULL
);
INSERT INTO metric_history (step_minutes, filled_until) VALUES (5, 0), (15, 0) ON CONFLICT DO NOTHING;

-- Zero for a step that has no table, so that its readers go on with the minutes.
CREATE OR REPLACE FUNCTION history_until(step int) RETURNS bigint
    LANGUAGE sql STABLE PARALLEL SAFE AS
$$
    SELECT coalesce((SELECT filled_until FROM telemetry.metric_history WHERE step_minutes = step), 0)
$$;
