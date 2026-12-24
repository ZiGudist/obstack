-- Stores a batch of log records.
INSERT INTO telemetry.logs (
    workspace_id, timestamp, trace_id, span_id, severity_number, severity_text,
    body, service, prompt, completion, k8s_namespace, k8s_pod, k8s_container,
    attributes, resource_attributes)
SELECT
    workspace_id, timestamp, trace_id, span_id, severity_number, severity_text,
    body, service, prompt, completion, k8s_namespace, k8s_pod, k8s_container,
    attributes::jsonb, resource_attributes::jsonb
  FROM unnest(
    $1::text[], $2::bigint[], $3::text[], $4::text[], $5::smallint[], $6::text[],
    $7::text[], $8::text[], $9::text[], $10::text[], $11::text[], $12::text[], $13::text[],
    $14::text[], $15::text[]
  ) AS l (
    workspace_id, timestamp, trace_id, span_id, severity_number, severity_text,
    body, service, prompt, completion, k8s_namespace, k8s_pod, k8s_container,
    attributes, resource_attributes
  )
