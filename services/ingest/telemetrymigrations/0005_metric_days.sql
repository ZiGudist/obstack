-- Metric rows by day, so that a day goes with its table and not row by row: at 50,000
-- series a day of minutes is 72 million rows, and the nightly delete removed a tenth of
-- it in the time it has. The minutes stay for 7 days at most and the quarters of an hour
-- for the plan's retention (internal/retention). internal/history makes the days and
-- fills the two tables of 0004.
--
-- What receivers from before this migration send still works, their nightly delete
-- included (spare_minute below).
--
-- The table of minutes is not rewritten. It becomes the partition of everything up to
-- the end of today, for which Postgres reads it once, and nothing is stored meanwhile.
-- Like 0003 this gives up behind a long read: run the migration again.
SET LOCAL lock_timeout = '3s';

-- The days of the three tables. A day is `since` <= bucket < `until`.
CREATE VIEW metric_days AS
SELECT of.relname::text AS of, day.relname::text AS name,
       coalesce(substring(bounds.text FROM $$FROM \('(\d+)'\)$$)::bigint, 0) AS since,
       substring(bounds.text FROM $$TO \('(\d+)'\)$$)::bigint AS until
  FROM pg_inherits
  JOIN pg_class of ON of.oid = inhparent
  JOIN pg_class day ON day.oid = inhrelid
 CROSS JOIN LATERAL (SELECT pg_get_expr(day.relpartbound, day.oid) AS text) AS bounds
 WHERE of.relnamespace = 'telemetry'::regnamespace
   AND of.relname IN ('metric_points_1m', 'metric_points_5m', 'metric_points_15m')
   AND bounds.text <> 'DEFAULT';

-- Since when the minutes are whole. Those of the days before are gone, and what still
-- comes for one of them is added to its quarter of an hour.
CREATE TABLE metric_minutes_kept (since bigint NOT NULL);
INSERT INTO metric_minutes_kept VALUES (0);

-- Where the job that fills metric_history's tables is, for the next run to go on from
-- there. Whoever has these rows locked is the one that fills.
CREATE TABLE metric_history_job
(
    step_minutes  int PRIMARY KEY,
    -- The end of the range that is being filled, or NULL between two. Of the range, the
    -- series up to this one are done.
    filling_until bigint,
    workspace_id  text COLLATE pg_c_utf8 NOT NULL DEFAULT '',
    series_hash   bigint NOT NULL DEFAULT 0
);
INSERT INTO metric_history_job (step_minutes) VALUES (5), (15);

-- The quarters of an hour that got a point late, to be filled again. One can be here
-- many times: a key would make exports wait for each other.
CREATE TABLE metric_late
(
    series_hash  bigint NOT NULL,
    bucket       bigint NOT NULL,
    workspace_id text COLLATE pg_c_utf8 NOT NULL
);

ALTER TABLE metric_points_1m RENAME TO metric_points_1m_before;
ALTER INDEX metric_points_1m_pkey RENAME TO metric_points_1m_before_pkey;
CREATE TABLE metric_points_1m (LIKE metric_points_1m_before INCLUDING ALL) PARTITION BY RANGE (bucket);

-- Nothing is in these two yet.
DROP TABLE metric_points_5m, metric_points_15m;
CREATE TABLE metric_points_5m
(
    LIKE metric_points_1m_before,
    first_minute bigint NOT NULL,
    last_minute  bigint NOT NULL,
    minutes      int    NOT NULL,
    PRIMARY KEY (workspace_id, series_hash, bucket)
) PARTITION BY RANGE (bucket);
CREATE TABLE metric_points_15m (LIKE metric_points_5m INCLUDING ALL) PARTITION BY RANGE (bucket);
UPDATE metric_history SET filled_until = 0;

-- What has no day of its own goes here, so that no insert depends on a job that ran.
CREATE TABLE metric_points_1m_default PARTITION OF metric_points_1m DEFAULT WITH (fillfactor = 85);
CREATE TABLE metric_points_5m_default PARTITION OF metric_points_5m DEFAULT;
CREATE TABLE metric_points_15m_default PARTITION OF metric_points_15m DEFAULT;

-- Makes the day that starts at `day`, and says whether it did. Rows of that day which are
-- in the default partition would make it fail, so they move, while nothing can be added
-- there. If they are too many to move while others wait, they stay where they are.
CREATE FUNCTION make_metric_day(tbl text, day bigint) RETURNS boolean
    LANGUAGE plpgsql AS
$$
DECLARE
    next_day constant bigint := day + 86400000000000;
    name     constant text := tbl || telemetry.utc_text(day, '_YYYYMMDD');
    waiting  bigint;
BEGIN
    IF day % 86400000000000 <> 0 THEN
        RAISE EXCEPTION '% is not the start of a day', day;
    END IF;
    -- One at a time. Nobody who reads or writes waits for this lock.
    EXECUTE format('LOCK TABLE ONLY telemetry.%I IN SHARE UPDATE EXCLUSIVE MODE', tbl);
    IF EXISTS (SELECT FROM telemetry.metric_days d WHERE d.of = tbl AND d.since < next_day AND d.until > day)
       OR tbl = 'metric_points_1m' AND day < (SELECT k.since FROM telemetry.metric_minutes_kept k) THEN
        RETURN false;
    END IF;
    EXECUTE format('SELECT count(*) FROM (SELECT FROM telemetry.%I WHERE bucket >= $1 AND bucket < $2 LIMIT 500001) AS few', tbl || '_default')
       INTO waiting USING day, next_day;
    IF waiting > 500000 THEN
        RETURN false;
    END IF;
    EXECUTE format('CREATE TABLE telemetry.%I (LIKE telemetry.%I INCLUDING ALL) WITH (fillfactor = %s)',
                   name, tbl, CASE tbl WHEN 'metric_points_1m' THEN 85 ELSE 100 END);
    EXECUTE format('LOCK TABLE telemetry.%I IN ACCESS EXCLUSIVE MODE', tbl || '_default');
    EXECUTE format('WITH moved AS (DELETE FROM telemetry.%I WHERE bucket >= $1 AND bucket < $2 RETURNING *) INSERT INTO telemetry.%I SELECT * FROM moved',
                   tbl || '_default', name) USING day, next_day;
    EXECUTE format('ALTER TABLE telemetry.%I ATTACH PARTITION telemetry.%I FOR VALUES FROM (%s) TO (%s)', tbl, name, day, next_day);
    RETURN true;
END
$$;

DO
$$
DECLARE
    tomorrow constant bigint := telemetry.utc_day_start(-1);
BEGIN
    -- A point can be up to 7 days ahead of the clock. The days it belongs to take it back.
    WITH ahead AS (
        DELETE FROM telemetry.metric_points_1m_before p USING telemetry.metric_series s
         WHERE s.last_seen >= tomorrow
           AND p.workspace_id = s.workspace_id AND p.series_hash = s.series_hash AND p.bucket >= tomorrow
        RETURNING p.*
    )
    INSERT INTO telemetry.metric_points_1m_default SELECT * FROM ahead;
    EXECUTE format('ALTER TABLE telemetry.metric_points_1m ATTACH PARTITION telemetry.metric_points_1m_before FOR VALUES FROM (MINVALUE) TO (%s)', tomorrow);
    PERFORM telemetry.make_metric_day('metric_points_1m', telemetry.utc_day_start(-ahead)) FROM generate_series(1, 11) AS ahead;
END
$$;

-- Notes that a quarter of an hour got a point after the job may have read it. The job
-- reads a minute 6 minutes after it began at the earliest (internal/history), and this
-- counts as late what is stored 5 minutes after. The clock is read when the row is
-- stored, and not when its transaction began: from then on the job can see who holds it.
--
-- One row at a time, because hardly any is late. A trigger for the whole statement has to
-- keep all of its rows to look at them, and was slower for points in time as well as late.
CREATE FUNCTION note_late_minute() RETURNS trigger
    LANGUAGE plpgsql AS
$$
BEGIN
    INSERT INTO telemetry.metric_late (series_hash, bucket, workspace_id)
    VALUES (NEW.series_hash, telemetry.interval_start(NEW.bucket, 15), NEW.workspace_id);
    RETURN NEW;
END
$$;
CREATE TRIGGER note_late_minute BEFORE INSERT ON metric_points_1m
    FOR EACH ROW WHEN (to_timestamp(NEW.bucket / 1000000000) < clock_timestamp() - interval '5 minutes')
    EXECUTE FUNCTION note_late_minute();

-- Only for receivers from before this migration, which run on this schema between the
-- migration and their own update, and again if they are rolled back. They delete old
-- minutes by ctid. A ctid is the place of a row within one partition, so each one they
-- name is a row in every other partition as well, of any day and any workspace. Of what
-- their statement finds this lets only go what is older than 7 days and in the history,
-- or older than any plan. It knows the statement by its text (current_query()), and no
-- other statement asks it. An insert never does.
--
-- A migration of a later release can drop the trigger and its function: not one that
-- ships together with this file, and only once nobody updates from, or goes back to, a
-- release without it.
CREATE FUNCTION spare_minute() RETURNS trigger
    LANGUAGE plpgsql AS
$$
BEGIN
    IF OLD.bucket < telemetry.utc_day_start(7) AND OLD.bucket < (SELECT min(filled_until) FROM telemetry.metric_history)
       OR OLD.bucket < telemetry.utc_day_start(90) THEN
        RETURN OLD;
    END IF;
    RETURN NULL;
END
$$;
CREATE TRIGGER spare_minute BEFORE DELETE ON metric_points_1m
    FOR EACH ROW WHEN (current_query() LIKE 'DELETE FROM telemetry.metric\_points\_1m WHERE ctid%')
    EXECUTE FUNCTION spare_minute();
