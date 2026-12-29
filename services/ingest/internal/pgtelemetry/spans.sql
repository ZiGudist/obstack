-- Stores a batch of spans and folds it into its traces' summaries.
--
-- The upsert may meet a trace only once per statement, so the batch is grouped
-- first. It goes in key order because two exports often carry the same traces:
-- both take their row locks in one order, and neither can wait for the other.
--
-- A summary lists the first 200 services of its trace, and the first 200 models. Each new
-- name writes the list again, so without an end one long trace would be all writing.
WITH batch AS MATERIALIZED (
    SELECT *
      FROM unnest(
        $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[],
        $7::bigint[], $8::bigint[], $9::text[], $10::text[], $11::text[],
        $12::text[], $13::text[], $14::text[], $15::bigint[], $16::bigint[],
        $17::float8[], $18::text[], $19::text[], $20::text[],
        $21::text[], $22::text[], $23::text[], $24::text[],
        $25::text[], $26::text[], $27::text[]
      ) AS s (
        workspace_id, trace_id, span_id, parent_span_id, name, service,
        start_time, duration_ns, status_code, status_message, layer,
        gen_ai_system, gen_ai_request_model, gen_ai_response_model, input_tokens, output_tokens,
        cost_usd, finish_reason, prompt, completion,
        k8s_namespace, k8s_pod, k8s_node, attributes, peer_system, peer_name, environment
      )
), stored AS (
    INSERT INTO telemetry.spans (
        workspace_id, trace_id, span_id, parent_span_id, name, service,
        start_time, duration_ns, status_code, status_message, layer,
        gen_ai_system, gen_ai_request_model, gen_ai_response_model, input_tokens, output_tokens,
        cost_usd, finish_reason, prompt, completion,
        k8s_namespace, k8s_pod, k8s_node, attributes, peer_system, peer_name, environment)
    SELECT
        workspace_id, trace_id, span_id, parent_span_id, name, service,
        start_time, duration_ns, status_code::telemetry.span_status, status_message, layer::telemetry.span_layer,
        gen_ai_system, gen_ai_request_model, gen_ai_response_model, input_tokens, output_tokens,
        cost_usd, finish_reason, prompt, completion,
        k8s_namespace, k8s_pod, k8s_node, attributes::jsonb, peer_system, peer_name, environment
      FROM batch
)
INSERT INTO telemetry.trace_summaries AS t (
    workspace_id, trace_id, min_start, max_end, max_start, span_count, error_count,
    total_input_tokens, total_output_tokens, total_cost_usd, services, models,
    root_start, root_name, root_method, root_service)
SELECT
    workspace_id,
    trace_id,
    min(start_time),
    max(start_time + duration_ns),
    max(start_time),
    count(*),
    count(*) FILTER (WHERE status_code = 'error'),
    sum(input_tokens)::bigint,
    sum(output_tokens)::bigint,
    sum(cost_usd),
    (telemetry.text_set(array_agg(service)))[1:200],
    (telemetry.text_set(array_agg(gen_ai_request_model) || array_agg(gen_ai_response_model)))[1:200],
    min(start_time) FILTER (WHERE parent_span_id = ''),
    coalesce((array_agg(name ORDER BY start_time) FILTER (WHERE parent_span_id = ''))[1], ''),
    coalesce((array_agg(attributes::jsonb ->> 'http.request.method' ORDER BY start_time) FILTER (WHERE parent_span_id = ''))[1], ''),
    coalesce((array_agg(service ORDER BY start_time) FILTER (WHERE parent_span_id = ''))[1], '')
FROM batch
GROUP BY workspace_id, trace_id
ORDER BY workspace_id COLLATE pg_c_utf8, trace_id COLLATE pg_c_utf8
ON CONFLICT (workspace_id, trace_id) DO UPDATE SET
    min_start           = least(t.min_start, excluded.min_start),
    max_end             = greatest(t.max_end, excluded.max_end),
    max_start           = greatest(t.max_start, excluded.max_start),
    span_count          = t.span_count + excluded.span_count,
    error_count         = t.error_count + excluded.error_count,
    total_input_tokens  = t.total_input_tokens + excluded.total_input_tokens,
    total_output_tokens = t.total_output_tokens + excluded.total_output_tokens,
    total_cost_usd      = t.total_cost_usd + excluded.total_cost_usd,
    services            = CASE WHEN t.services @> excluded.services THEN t.services
                               ELSE telemetry.text_set(t.services || excluded.services[1:200 - cardinality(t.services)]) END,
    models              = CASE WHEN t.models @> excluded.models THEN t.models
                               ELSE telemetry.text_set(t.models || excluded.models[1:200 - cardinality(t.models)]) END,
    root_start          = least(t.root_start, excluded.root_start),
    root_name           = CASE WHEN excluded.root_start < coalesce(t.root_start, 9223372036854775807) THEN excluded.root_name ELSE t.root_name END,
    root_method         = CASE WHEN excluded.root_start < coalesce(t.root_start, 9223372036854775807) THEN excluded.root_method ELSE t.root_method END,
    root_service        = CASE WHEN excluded.root_start < coalesce(t.root_start, 9223372036854775807) THEN excluded.root_service ELSE t.root_service END
