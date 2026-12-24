-- Folds a batch of metric points into the 1m rollup and the series they belong
-- to. The points themselves are not kept.
--
-- Grouped and in key order for the reasons in spans.sql. Of equals, the last in
-- the batch wins: `ordinality` is a point's place in it. Bounds and bucket counts
-- arrive as array literals, because unnest would flatten arrays of arrays.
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
    sum(value),
    count(*),
    min(value),
    max(value),
    (array_agg(value ORDER BY at DESC, ordinality DESC))[1],
    max(at),
    (array_agg(bounds::text ORDER BY ordinality DESC))[1]::float8[],
    telemetry.sum_counts(bucket_counts),
    sum(h_sum),
    sum(h_count)
FROM batch
GROUP BY workspace_id, series_hash, bucket
ORDER BY workspace_id COLLATE pg_c_utf8, series_hash, bucket
ON CONFLICT (workspace_id, series_hash, bucket) DO UPDATE SET
    sum_delta     = t.sum_delta + excluded.sum_delta,
    points        = t.points + excluded.points,
    gauge_min     = least(t.gauge_min, excluded.gauge_min),
    gauge_max     = greatest(t.gauge_max, excluded.gauge_max),
    gauge_last    = CASE WHEN excluded.gauge_last_at >= t.gauge_last_at THEN excluded.gauge_last ELSE t.gauge_last END,
    gauge_last_at = greatest(t.gauge_last_at, excluded.gauge_last_at),
    bounds        = excluded.bounds,
    hist_counts   = telemetry.add_counts(t.hist_counts, excluded.hist_counts),
    h_sum         = t.h_sum + excluded.h_sum,
    h_count       = t.h_count + excluded.h_count
