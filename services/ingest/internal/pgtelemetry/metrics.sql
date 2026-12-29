-- Folds a batch of metric points into the 1m rollup and the series they belong
-- to. The points themselves are not kept.
--
-- Grouped and in key order for the reasons in spans.sql. Of equals, the last in
-- the batch wins: `ordinality` is a point's place in it. Bounds and bucket counts
-- arrive as array literals, because unnest would flatten arrays of arrays.
--
-- A number beyond 1e300 is added up as 1e300, as in internal/history/rollup.go. Two of the
-- largest number, which some programs send for "no limit", have a sum that Postgres
-- refuses, with the whole export.
WITH batch AS MATERIALIZED (
    SELECT workspace_id, name, type, unit, service, series_hash, at, value,
           bounds::float8[] AS bounds, bucket_counts::float8[] AS bucket_counts, h_sum, h_count,
           resource_attributes::jsonb || attributes::jsonb AS attributes, ordinality,
           telemetry.interval_start(at, 1) AS bucket
      FROM unnest(
        $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::bigint[],
        $7::bigint[], $8::float8[], $9::text[], $10::text[], $11::float8[], $12::float8[],
        $13::text[], $14::text[]
      ) WITH ORDINALITY AS p (
        workspace_id, name, type, unit, service, series_hash,
        at, value, bounds, bucket_counts, h_sum, h_count,
        attributes, resource_attributes, ordinality
      )
), series AS (
    INSERT INTO telemetry.metric_series AS t (
        workspace_id, series_hash, name, type, unit, service, attributes, last_seen)
    SELECT DISTINCT ON (workspace_id COLLATE pg_c_utf8, series_hash)
        workspace_id, series_hash, name, type::telemetry.metric_type, unit, service, attributes, at
      FROM batch
     ORDER BY workspace_id COLLATE pg_c_utf8, series_hash, at DESC, ordinality DESC
    ON CONFLICT (workspace_id, series_hash) DO UPDATE SET
        unit       = CASE WHEN excluded.last_seen >= t.last_seen THEN excluded.unit ELSE t.unit END,
        attributes = excluded.attributes,
        last_seen  = greatest(t.last_seen, excluded.last_seen)
)
INSERT INTO telemetry.metric_points_1m AS t (
    workspace_id, series_hash, bucket, sum_delta, points, gauge_min, gauge_max,
    gauge_last, gauge_last_at, bounds, hist_counts, h_sum, h_count)
SELECT
    workspace_id,
    series_hash,
    bucket,
    sum(CASE WHEN abs(value) BETWEEN 1e300 AND 1.7976931348623157e308 THEN sign(value) * 1e300 ELSE value END),
    count(*),
    min(value),
    max(value),
    (array_agg(value ORDER BY at DESC, ordinality DESC))[1],
    max(at),
    (array_agg(bounds::text ORDER BY ordinality DESC))[1]::float8[],
    telemetry.sum_counts(bucket_counts),
    sum(CASE WHEN abs(h_sum) BETWEEN 1e300 AND 1.7976931348623157e308 THEN sign(h_sum) * 1e300 ELSE h_sum END),
    sum(h_count)
FROM batch
GROUP BY workspace_id, series_hash, bucket
ORDER BY workspace_id COLLATE pg_c_utf8, series_hash, bucket
ON CONFLICT (workspace_id, series_hash, bucket) DO UPDATE SET
    sum_delta     = excluded.sum_delta + CASE WHEN abs(t.sum_delta) BETWEEN 1e300 AND 1.7976931348623157e308 THEN sign(t.sum_delta) * 1e300 ELSE t.sum_delta END,
    points        = t.points + excluded.points,
    gauge_min     = least(t.gauge_min, excluded.gauge_min),
    gauge_max     = greatest(t.gauge_max, excluded.gauge_max),
    gauge_last    = CASE WHEN excluded.gauge_last_at >= t.gauge_last_at THEN excluded.gauge_last ELSE t.gauge_last END,
    gauge_last_at = greatest(t.gauge_last_at, excluded.gauge_last_at),
    bounds        = excluded.bounds,
    hist_counts   = telemetry.add_counts(t.hist_counts, excluded.hist_counts),
    h_sum         = excluded.h_sum + CASE WHEN abs(t.h_sum) BETWEEN 1e300 AND 1.7976931348623157e308 THEN sign(t.h_sum) * 1e300 ELSE t.h_sum END,
    h_count       = t.h_count + excluded.h_count
