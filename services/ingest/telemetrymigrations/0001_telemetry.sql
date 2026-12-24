-- Traces, logs and metrics in Postgres: the counterpart of ../migrations, for a
-- deployment that runs no ClickHouse (OBSTACK_TELEMETRY_STORE=postgres). Every
-- page, alert and SLO has to give the same answer on either store, and most of
-- what follows exists for that.
--
--   * Times are bigint nanoseconds since the epoch. timestamptz stops at
--     microseconds, and the queries order and subtract nanoseconds.
--   * Text is COLLATE pg_c_utf8: it sorts by bytes, as ClickHouse does, and folds
--     case over all of Unicode, whatever the database's own default is.
--   * A series_hash is a UInt64 kept as the bigint with the same 64 bits, so half
--     of them are negative.
--   * There are no materialized views. ../internal/pgtelemetry/*.sql writes
--     the rows and their rollups in one statement.
--
-- Not kept, because no page, alert or SLO reads it: raw metric points, the 1h
-- rollup, a series' first_seen, h_min and h_max, and on spans the kind,
-- k8s_container and resource attributes.
--
-- Names are unqualified: pgmigrate.RunIn puts this schema on the search path.

CREATE TYPE span_status AS ENUM ('unset', 'ok', 'error');
CREATE TYPE span_layer AS ENUM ('other', 'api', 'agent', 'tool', 'llm', 'infra');
CREATE TYPE metric_type AS ENUM ('gauge', 'sum', 'histogram');

CREATE TABLE spans
(
    start_time            bigint           NOT NULL,
    duration_ns           bigint           NOT NULL,
    cost_usd              double precision NOT NULL,
    input_tokens          bigint           NOT NULL,
    output_tokens         bigint           NOT NULL,
    status_code           span_status      NOT NULL,
    layer                 span_layer       NOT NULL,
    workspace_id          text COLLATE pg_c_utf8 NOT NULL,
    trace_id              text COLLATE pg_c_utf8 NOT NULL,
    span_id               text COLLATE pg_c_utf8 NOT NULL,
    parent_span_id        text COLLATE pg_c_utf8 NOT NULL,
    name                  text COLLATE pg_c_utf8 NOT NULL,
    service               text COLLATE pg_c_utf8 NOT NULL,
    status_message        text COLLATE pg_c_utf8 NOT NULL,
    gen_ai_system         text COLLATE pg_c_utf8 NOT NULL,
    gen_ai_request_model  text COLLATE pg_c_utf8 NOT NULL,
    gen_ai_response_model text COLLATE pg_c_utf8 NOT NULL,
    finish_reason         text COLLATE pg_c_utf8 NOT NULL,
    k8s_namespace         text COLLATE pg_c_utf8 NOT NULL,
    k8s_pod               text COLLATE pg_c_utf8 NOT NULL,
    k8s_node              text COLLATE pg_c_utf8 NOT NULL,
    attributes            jsonb            NOT NULL,
    prompt                text COLLATE pg_c_utf8 NOT NULL,
    completion            text COLLATE pg_c_utf8 NOT NULL
);

-- An index entry over about 2.7 kB fails the insert, so nothing a sender can make
-- arbitrarily long is in one. Trace ids are safe: OTLP fixes their length.
CREATE INDEX spans_trace_idx ON spans (workspace_id, trace_id);
CREATE INDEX spans_start_idx ON spans (workspace_id, start_time);

CREATE TABLE logs
(
    timestamp           bigint   NOT NULL,
    severity_number     smallint NOT NULL,
    workspace_id        text COLLATE pg_c_utf8 NOT NULL,
    trace_id            text COLLATE pg_c_utf8 NOT NULL,
    span_id             text COLLATE pg_c_utf8 NOT NULL,
    severity_text       text COLLATE pg_c_utf8 NOT NULL,
    service             text COLLATE pg_c_utf8 NOT NULL,
    k8s_namespace       text COLLATE pg_c_utf8 NOT NULL,
    k8s_pod             text COLLATE pg_c_utf8 NOT NULL,
    k8s_container       text COLLATE pg_c_utf8 NOT NULL,
    body                text COLLATE pg_c_utf8 NOT NULL,
    attributes          jsonb    NOT NULL,
    resource_attributes jsonb    NOT NULL,
    prompt              text COLLATE pg_c_utf8 NOT NULL,
    completion          text COLLATE pg_c_utf8 NOT NULL
);

CREATE INDEX logs_time_idx ON logs (workspace_id, timestamp);
CREATE INDEX logs_trace_idx ON logs (workspace_id, trace_id) WHERE trace_id <> '';

-- Free text has no index. A search reads the prompts and bodies of its window,
-- 24 hours at most on the pages, and that is quick; trigram indexes would add a
-- third to the storage and take the write rate to a third.

-- One row per trace, kept current by every export that adds to it. fillfactor
-- leaves room for those updates to stay on the page and skip the indexes.
CREATE TABLE trace_summaries
(
    min_start           bigint           NOT NULL,
    max_end             bigint           NOT NULL,
    -- The latest span START. Retention cuts on its UTC day, ClickHouse's
    -- max_seen_date.
    max_start           bigint           NOT NULL,
    span_count          bigint           NOT NULL,
    error_count         bigint           NOT NULL,
    total_input_tokens  bigint           NOT NULL,
    total_output_tokens bigint           NOT NULL,
    total_cost_usd      double precision NOT NULL,
    -- The root span may arrive after its children, or twice: the earliest wins.
    -- NULL until there is one, and the three fields read as '' until then.
    root_start          bigint,
    root_name           text COLLATE pg_c_utf8 NOT NULL,
    root_method         text COLLATE pg_c_utf8 NOT NULL,
    root_service        text COLLATE pg_c_utf8 NOT NULL,
    workspace_id        text COLLATE pg_c_utf8 NOT NULL,
    trace_id            text COLLATE pg_c_utf8 NOT NULL,
    services            text[] COLLATE pg_c_utf8 NOT NULL,
    models              text[] COLLATE pg_c_utf8 NOT NULL,
    PRIMARY KEY (workspace_id, trace_id)
) WITH (fillfactor = 85);

CREATE INDEX trace_summaries_start_idx ON trace_summaries (workspace_id, min_start);

-- What a series is. The hash covers name, type, service and attributes, so they
-- are here once instead of on every minute of the rollup. It does not cover the
-- unit, and the newest one wins.
CREATE TABLE metric_series
(
    series_hash  bigint      NOT NULL,
    last_seen    bigint      NOT NULL,
    type         metric_type NOT NULL,
    workspace_id text COLLATE pg_c_utf8 NOT NULL,
    name         text COLLATE pg_c_utf8 NOT NULL,
    unit         text COLLATE pg_c_utf8 NOT NULL,
    service      text COLLATE pg_c_utf8 NOT NULL,
    -- Resource and point attributes merged, the point's winning.
    attributes   jsonb       NOT NULL,
    PRIMARY KEY (workspace_id, series_hash)
) WITH (fillfactor = 85);

-- One row per series and minute. Counts are double precision: a sum of UInt64
-- values cannot overflow one, it is exact below 2^53, and the readers convert
-- them to it anyway.
CREATE TABLE metric_points_1m
(
    series_hash    bigint           NOT NULL,
    bucket         bigint           NOT NULL,
    -- The sum's delta, and with `points` a gauge's average.
    sum_delta      double precision NOT NULL,
    points         double precision NOT NULL,
    gauge_min      double precision NOT NULL,
    gauge_max      double precision NOT NULL,
    gauge_last     double precision NOT NULL,
    gauge_last_at  bigint           NOT NULL,
    h_sum          double precision NOT NULL,
    h_count        double precision NOT NULL,
    workspace_id   text COLLATE pg_c_utf8 NOT NULL,
    bounds         double precision[] NOT NULL,
    hist_counts    double precision[] NOT NULL,
    PRIMARY KEY (workspace_id, series_hash, bucket)
) WITH (fillfactor = 85);

-- The rest are the ClickHouse functions the queries need by name.

-- The distinct non-empty members of a list, in byte order.
CREATE FUNCTION text_set(members text[]) RETURNS text[]
    LANGUAGE sql IMMUTABLE PARALLEL SAFE AS
$$
    SELECT coalesce(array_agg(DISTINCT m COLLATE pg_c_utf8 ORDER BY m COLLATE pg_c_utf8), '{}')
      FROM unnest(members) AS m
     WHERE m <> ''
$$;

-- sumForEach: element by element, the shorter list reading as zeros.
CREATE FUNCTION add_counts(a double precision[], b double precision[]) RETURNS double precision[]
    LANGUAGE sql IMMUTABLE PARALLEL SAFE AS
$$
    SELECT CASE
        WHEN cardinality(a) = 0 THEN b
        WHEN cardinality(b) = 0 THEN a
        ELSE (SELECT array_agg(coalesce(x, 0) + coalesce(y, 0) ORDER BY i)
                FROM unnest(a, b) WITH ORDINALITY AS pair(x, y, i))
    END
$$;

CREATE AGGREGATE sum_counts(double precision[]) (
    SFUNC = add_counts,
    STYPE = double precision[],
    INITCOND = '{}',
    PARALLEL = SAFE,
    COMBINEFUNC = add_counts
);

-- The ILIKE pattern for "contains this text", in which nothing is a wildcard.
CREATE FUNCTION containing(needle text) RETURNS text
    LANGUAGE sql IMMUTABLE PARALLEL SAFE AS
$$
    SELECT '%' || regexp_replace(needle, '([\\%_])', '\\\1', 'g') || '%'
$$;

-- now() minus some seconds, in nanoseconds. ClickHouse's now() has whole seconds
-- and its windows start on one, so these do too.
CREATE FUNCTION seconds_ago(seconds bigint) RETURNS bigint
    LANGUAGE sql STABLE PARALLEL SAFE AS
$$
    SELECT (floor(extract(epoch FROM now()))::bigint - seconds) * 1000000000
$$;

-- The start of the UTC day some days ago, in nanoseconds.
CREATE FUNCTION utc_day_start(days_ago bigint) RETURNS bigint
    LANGUAGE sql STABLE PARALLEL SAFE AS
$$
    SELECT (floor(extract(epoch FROM now()) / 86400)::bigint - days_ago) * 86400 * 1000000000
$$;

-- The start of the interval a time falls in, counted from the epoch.
CREATE FUNCTION interval_start(ns bigint, minutes bigint) RETURNS bigint
    LANGUAGE sql IMMUTABLE PARALLEL SAFE AS
$$
    SELECT ns - ns % (minutes * 60000000000)
$$;

-- A UTC instant as text, in a to_char pattern.
CREATE FUNCTION utc_text(ns bigint, pattern text) RETURNS text
    LANGUAGE sql STABLE PARALLEL SAFE AS
$$
    SELECT to_char(to_timestamp(ns / 1000000000) AT TIME ZONE 'UTC', pattern)
$$;
