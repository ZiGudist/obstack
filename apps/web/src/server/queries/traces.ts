import "server-only";
import type { Trace } from "@/lib/types";
import { NEARBY_LOG_CAP, NEARBY_LOG_WINDOW_NS } from "@/lib/nearby-logs";
import {
  toTrace,
  toTraceSummary,
  type K8sEventRow,
  type LogRow,
  type SpanRow,
  type TraceSummaryRow,
} from "@/server/adapters";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { LINE_START_SQL, LINE_START_SQL_PG, lineStart } from "@/server/queries/line-start";
import { missingByTrace } from "@/server/queries/missing-calls";
import { withRoots } from "@/server/queries/trace-roots";
import { forStore, postgresTelemetry } from "@/server/telemetry-store";

/**
 * D44: the traces list is offset/limit paginated with an exact filtered total
 * per request. The page size is fixed here; the page number lives in the URL
 * (T4). 200 is the pre-pagination list cap carried forward as the page size.
 */
export const TRACE_PAGE_SIZE = 200;

/**
 * D50: every list query carries an explicit time bound; 6h is the one
 * product-wide default (matches `getOverview`'s default range and the shipped
 * header copy). The reference clock is per mode — see ../search-contract.md.
 */
export const DEFAULT_TRACE_RANGE_MS = 6 * 3_600_000;

/**
 * The traces-list filter (PRD §8): service, status, duration, model, cost
 * range, free text, time range — applied server-side in BOTH modes under one
 * matching contract (../search-contract.md).
 */
export interface TraceFilter {
  /** free text per the search contract (../search-contract.md) */
  q?: string;
  status?: "all" | "ok" | "error";
  /** exact membership in the trace's services */
  service?: string;
  /** exact membership in the trace's models */
  model?: string;
  minMs?: number;
  minCostUsd?: number;
  /** cost-range upper bound; absent or negative = unbounded */
  maxCostUsd?: number;
  /** span attributes and their exact values: each on any span of the trace, all of them. An empty value is not taken. */
  attributes?: Record<string, string>;
  /** time window back from the reference clock (D50); default `DEFAULT_TRACE_RANGE_MS` */
  rangeMs?: number;
  /** 1-based page of `TRACE_PAGE_SIZE` rows (D44); default 1 */
  page?: number;
}

/** One page of the traces list plus the exact filtered total (D44). */
export interface TraceSearchResult {
  traces: Trace[];
  /** count over the same filtered predicate as the page — never the page length */
  total: number;
}

/**
 * Each word is a pass over every row of the window, and an address holds thousands of them. The
 * text of an alert rule has 200 characters, so all of its words are looked for (`searchTerms` in
 * services/ingest/internal/alerting/condition.go).
 */
const SEARCH_WORDS_MAX = 100;

/**
 * Whitespace-split free text into terms (../search-contract.md). Both
 * implementations tokenize through this one function, so the "what is a term"
 * clause of the contract cannot fork between modes.
 */
export function splitSearchTerms(q: string): string[] {
  return q.split(/\s+/).filter(Boolean).slice(0, SEARCH_WORDS_MAX);
}

/**
 * `trace_summaries` is an AggregatingMergeTree fed by a materialized view, so a
 * trace has one row per inserted block. Every read here groups by
 * (workspace_id, trace_id) and merges — plain min/max/sum for the
 * SimpleAggregateFunction columns, -Merge for the argMinIf roots. Never FINAL
 * (D7, binding).
 */
const SUMMARY_COLUMNS = `
    trace_id,
    toString(toUnixTimestamp64Nano(min(min_start)))                                    AS min_start_ns,
    toString(toUnixTimestamp64Milli(min(min_start)))                                   AS started_ms,
    toString(toUnixTimestamp64Nano(max(max_end)) - toUnixTimestamp64Nano(min(min_start))) AS duration_ns,
    toString(sum(span_count))                                                          AS span_count,
    toString(sum(error_count))                                                         AS error_count,
    toString(sum(total_input_tokens))                                                  AS input_tokens,
    toString(sum(total_output_tokens))                                                 AS output_tokens,
    sum(total_cost_usd)                                                                AS cost_usd,
    arraySort(groupUniqArrayArray(services))                                           AS services,
    arraySort(groupUniqArrayArray(models))                                             AS models,
    argMinIfMerge(root_name)                                                           AS root_name,
    argMinIfMerge(root_method)                                                         AS root_method,
    argMinIfMerge(root_service)                                                        AS root_service`;

const SUMMARY_BY_ID_SQL = `
SELECT ${SUMMARY_COLUMNS}
FROM obstack.trace_summaries
WHERE workspace_id = {workspace_id:String} AND trace_id = {trace_id:String}
GROUP BY workspace_id, trace_id`;

/** On Postgres a trace has exactly one summary row, so there is nothing to merge. */
const SUMMARY_COLUMNS_PG = `
    trace_id,
    min_start::text             AS min_start_ns,
    (min_start / 1000000)::text AS started_ms,
    (max_end - min_start)::text AS duration_ns,
    span_count::text            AS span_count,
    error_count::text           AS error_count,
    total_input_tokens::text    AS input_tokens,
    total_output_tokens::text   AS output_tokens,
    total_cost_usd              AS cost_usd,
    services,
    models,
    root_name,
    root_method,
    root_service`;

const SUMMARY_BY_ID_SQL_PG = `
SELECT ${SUMMARY_COLUMNS_PG}
FROM telemetry.trace_summaries
WHERE workspace_id = {workspace_id:String} AND trace_id = {trace_id:String}`;

const SUMMARIES_BY_ID_SQL = `
SELECT ${SUMMARY_COLUMNS}
FROM obstack.trace_summaries
WHERE workspace_id = {workspace_id:String} AND trace_id IN {trace_ids:Array(String)}
GROUP BY workspace_id, trace_id`;

const SUMMARIES_BY_ID_SQL_PG = `
SELECT ${SUMMARY_COLUMNS_PG}
FROM telemetry.trace_summaries
WHERE workspace_id = {workspace_id:String} AND trace_id = ANY ({trace_ids:Array(String)})`;

/**
 * Free-text legs (D45, ../search-contract.md): per term, OR across the summary
 * fields and two trace-id SEMI-JOINS — `trace_summaries` stays the only row
 * source (PRD §7/§8 as amended by D45); the spans/logs legs return ids, never
 * rows. The logs leg reads trace-carrying rows only (`trace_id != ''`) and
 * includes the D42 content-carrier columns: carriers are excluded from the
 * rail's DISPLAY (adapters.ts), but their content is what the UI folds into
 * `LlmDetail`, so it is in the search REACH.
 *
 * `trace_id != ''` is load-bearing, not decorative: the summaries materialized
 * view has no write-side trace-id filter, so a span arriving without a trace id
 * yields a real summary row at `trace_id = ''`. Without the clause a matching
 * trace-less log hands `''` to the semi-join, that summary satisfies the `IN`,
 * and the list renders a phantom trace with an empty id. The integration
 * suite's trace-less subtest seeds that summary and goes red on removal.
 *
 * Every predicate folds case with `positionCaseInsensitiveUTF8` (D56):
 * Unicode simple case folding, agreeing with the mock's `toLowerCase` — the
 * contract doc records the shared İ limitation and the invalid-UTF-8 caveat.
 *
 * Placeholder-count generation is D45-sanctioned: the skeleton grows one
 * `{qN:String}` placeholder set per term, but every VALUE stays a bound
 * parameter — splicing a value into the string would be interpolation (D11,
 * absolute).
 */
function freeTextClauses(termCount: number): string {
  let sql = "";
  for (let i = 0; i < termCount; i++) {
    const q = `{q${i}:String}`;
    sql += `
   AND (positionCaseInsensitiveUTF8(root_name, ${q}) > 0
        OR positionCaseInsensitiveUTF8(trace_id, ${q}) > 0
        OR arrayExists(m -> positionCaseInsensitiveUTF8(m, ${q}) > 0, models)
        OR arrayExists(s -> positionCaseInsensitiveUTF8(s, ${q}) > 0, services)
        OR trace_id IN (
            SELECT trace_id FROM obstack.spans
            WHERE workspace_id = {workspace_id:String}
              AND (positionCaseInsensitiveUTF8(name, ${q}) > 0
                   OR positionCaseInsensitiveUTF8(prompt, ${q}) > 0
                   OR positionCaseInsensitiveUTF8(completion, ${q}) > 0))
        OR trace_id IN (
            SELECT trace_id FROM obstack.logs
            WHERE workspace_id = {workspace_id:String}
              AND trace_id != ''
              AND (positionCaseInsensitiveUTF8(body, ${q}) > 0
                   OR positionCaseInsensitiveUTF8(prompt, ${q}) > 0
                   OR positionCaseInsensitiveUTF8(completion, ${q}) > 0)))`;
  }
  return sql;
}

/** What a search has, as counts: the SQL has one set of placeholders for each. */
interface SearchShape {
  terms: number;
  attributes: number;
}

/**
 * The attribute filters (../search-contract.md): one trace-id semi-join for all of
 * them, so five cost one read of the window's spans and not five. The first WHERE
 * keeps the spans that carry any of the values; the HAVING, the traces whose spans
 * carry all of them. Only `attributes` is read. A prompt or an answer that ingest
 * moved to its own column is not in it.
 *
 * The names are bound too: an attribute is called whatever a customer's code called it.
 */
function attributeClause(spans: string, carries: string[], any: (carried: string) => string): string {
  if (carries.length === 0) return "";
  return `
   AND trace_id IN (
        SELECT trace_id FROM ${spans}
          AND (${carries.join("\n               OR ")})
        GROUP BY trace_id
        HAVING ${carries.map(any).join("\n           AND ")})`;
}

const forEachAttribute = (count: number, sql: (key: string, value: string) => string): string[] =>
  Array.from({ length: count }, (_, i) => sql(`{ak${i}:String}`, `{av${i}:String}`));

/**
 * Bounded by the window, as on Postgres below: a span starts no earlier than its
 * trace, so it changes no result, and the days before it are not read.
 */
const attributeClauseCh = (count: number): string =>
  attributeClause(
    `obstack.spans
        WHERE workspace_id = {workspace_id:String}
          AND start_time >= fromUnixTimestamp64Milli({since_ms:Int64})`,
    forEachAttribute(count, (key, value) => `(mapContains(attributes, ${key}) AND attributes[${key}] = ${value})`),
    (carried) => `countIf(${carried}) > 0`,
  );

/**
 * The grouped, filtered read the page and the count SHARE (D44: the total is
 * computed over the same WHERE/HAVING as the page — one skeleton, assembled
 * once per request, so the two can never drift). The D7 GROUP-BY rule (never
 * FINAL, never a bare SELECT) applies to the count subquery identically —
 * `count()` wraps this grouped read rather than counting raw summary rows.
 *
 * Every structured filter lives in HAVING because each one (min_start,
 * duration, cost, status, services, models) is an aggregate of the trace's
 * partial rows — a WHERE would judge each partial row alone and drop traces
 * whose aggregates only pass once merged. The attributes are not one of them: they
 * name whole traces by id, which is what the rows are grouped by.
 */
const filteredSummariesSql = ({ terms, attributes }: SearchShape): string => `
SELECT ${SUMMARY_COLUMNS}
FROM obstack.trace_summaries
WHERE workspace_id = {workspace_id:String}${attributeClauseCh(attributes)}
GROUP BY workspace_id, trace_id
HAVING min(min_start) >= fromUnixTimestamp64Milli({since_ms:Int64})
   AND toUInt64(duration_ns) >= {min_ns:UInt64}
   AND cost_usd >= {min_cost:Float64}
   AND ({max_cost:Float64} < 0 OR cost_usd <= {max_cost:Float64})
   AND ({status:String} = 'all'
        OR ({status:String} = 'error' AND toUInt64(error_count) > 0)
        OR ({status:String} = 'ok' AND toUInt64(error_count) = 0))
   AND ({service:String} = '' OR has(services, {service:String}))
   AND ({model:String} = '' OR has(models, {model:String}))${freeTextClauses(terms)}`;

/**
 * D44 page order: `ORDER BY min(min_start) DESC, trace_id` — the tie-break is
 * mandatory; offset paging over a tie-unstable sort returns overlapping pages
 * after a merge.
 */
const searchPageSql = (shape: SearchShape): string => `${filteredSummariesSql(shape)}
ORDER BY min(min_start) DESC, trace_id
LIMIT {limit:UInt32} OFFSET {offset:UInt32}`;

const searchCountSql = (shape: SearchShape): string => `
SELECT count() AS total
FROM (${filteredSummariesSql(shape)})`;

/**
 * The same three statements on Postgres. ILIKE over a `pg_c_utf8` column folds
 * case over all of Unicode, as `positionCaseInsensitiveUTF8` does (D56).
 *
 * The two legs that read rows are bounded by the window, which changes no result:
 * a span starts no earlier than its trace, and the logs are looked up by the traces
 * of the window. Without that, one word would read a workspace's every prompt. Do
 * not join the summaries for it: `trace-roots.ts` says what such a join can become.
 */
function freeTextClausesPg(termCount: number): string {
  let sql = "";
  for (let i = 0; i < termCount; i++) {
    const contains = `ILIKE telemetry.containing({q${i}:String})`;
    sql += `
   AND (root_name ${contains}
        OR trace_id ${contains}
        OR EXISTS (SELECT 1 FROM unnest(models || services) AS member WHERE member ${contains})
        OR trace_id IN (
            SELECT trace_id FROM telemetry.spans
            WHERE workspace_id = {workspace_id:String}
              AND start_time >= {since_ms:Int64} * 1000000
              AND (name ${contains} OR prompt ${contains} OR completion ${contains}))
        OR EXISTS (
            SELECT 1 FROM telemetry.logs AS l
            WHERE l.workspace_id = {workspace_id:String}
              AND l.trace_id = trace_summaries.trace_id
              AND l.trace_id <> ''
              AND (l.body ${contains} OR l.prompt ${contains} OR l.completion ${contains})))`;
  }
  return sql;
}

const attributeClausePg = (count: number): string =>
  attributeClause(
    `telemetry.spans
        WHERE workspace_id = {workspace_id:String}
          AND start_time >= {since_ms:Int64} * 1000000`,
    forEachAttribute(count, (key, value) => `attributes ->> ${key} = ${value}`),
    (carried) => `bool_or(${carried})`,
  );

const filteredSummariesFromPg = ({ terms, attributes }: SearchShape): string => `
FROM telemetry.trace_summaries
WHERE workspace_id = {workspace_id:String}
   AND min_start >= {since_ms:Int64} * 1000000
   AND max_end - min_start >= {min_ns:UInt64}
   AND total_cost_usd >= {min_cost:Float64}
   AND ({max_cost:Float64} < 0 OR total_cost_usd <= {max_cost:Float64})
   AND ({status:String} = 'all'
        OR ({status:String} = 'error' AND error_count > 0)
        OR ({status:String} = 'ok' AND error_count = 0))
   AND ({service:String} = '' OR {service:String} = ANY (services))
   AND ({model:String} = '' OR {model:String} = ANY (models))${attributeClausePg(attributes)}${freeTextClausesPg(terms)}`;

/**
 * With text, finding the traces is the slow part: every prompt and log line of the
 * window is read for it, and with attributes every span. The page then counts them
 * too, so that it is done once. On one CPU the page and a count of its own took
 * twice as long.
 */
const readsRows = ({ terms, attributes }: SearchShape): boolean => terms > 0 || attributes > 0;

const searchPageSqlPg = (shape: SearchShape): string => `
SELECT ${SUMMARY_COLUMNS_PG}${readsRows(shape) ? `,
    count(*) OVER ()            AS total` : ""}${filteredSummariesFromPg(shape)}
ORDER BY min_start DESC, trace_id
LIMIT {limit:UInt32} OFFSET {offset:UInt32}`;

const searchCountSqlPg = (shape: SearchShape): string => `
SELECT count(*) AS total${filteredSummariesFromPg(shape)}`;

/** Spans of one trace, offsets resolved against the summary's `min_start` (D12). */
const SPANS_SQL = `
SELECT
    span_id,
    parent_span_id,
    name,
    toString(layer)                                                  AS layer,
    service,
    toString(toUnixTimestamp64Nano(start_time) - {min_start_ns:Int64}) AS start_offset_ns,
    toString(duration_ns)                                            AS duration_ns,
    toString(status_code)                                            AS status_code,
    status_message,
    k8s_pod,
    k8s_node,
    gen_ai_request_model,
    gen_ai_response_model,
    input_tokens,
    output_tokens,
    cost_usd,
    finish_reason,
    prompt,
    completion,
    attributes
FROM obstack.spans
WHERE workspace_id = {workspace_id:String} AND trace_id = {trace_id:String}
ORDER BY start_time, span_id`;

const SPANS_SQL_PG = `
SELECT
    span_id,
    parent_span_id,
    name,
    layer::text                                 AS layer,
    service,
    (start_time - {min_start_ns:Int64})::text   AS start_offset_ns,
    duration_ns::text                           AS duration_ns,
    status_code::text                           AS status_code,
    status_message,
    k8s_pod,
    k8s_node,
    gen_ai_request_model,
    gen_ai_response_model,
    input_tokens,
    output_tokens,
    cost_usd,
    finish_reason,
    prompt,
    completion,
    attributes
FROM telemetry.spans
WHERE workspace_id = {workspace_id:String} AND trace_id = {trace_id:String}
ORDER BY start_time, span_id`;

/**
 * `span_id`/`prompt`/`completion` (D38 FINAL / D42, T6): the log-record GenAI
 * wire form lands its content on its own row here, keyed back to the LLM span
 * by `span_id` (D42(d) — the read-time coalesce in `adapters.ts` matches on
 * `(workspace_id, trace_id, span_id)`, and `workspace_id`/`trace_id` are
 * already this query's WHERE clause). NEARBY_LOGS_SQL below does not select
 * these: its rows always carry `trace_id = ''`, which can never match this
 * trace's own trace_id, so a nearby row can never be a coalesce candidate.
 *
 * The ORDER BY is TOTAL over what the fold reads, and has to be: D42(d) makes
 * "earliest timestamp wins" a contract, and `obstack.logs` has no unique key,
 * so under a bare `ORDER BY timestamp` two content rows for the same span at
 * the same timestamp come back in physical order — which is not stable. Two
 * such rows landing in different parts flip their relative order once
 * ClickHouse merges those parts, so the folded prompt/completion for a trace
 * would silently change value with no new data (verified against a seeded
 * server: the same SELECT returns a different first row before and after
 * `OPTIMIZE`). Tie-breaking on `span_id, prompt, completion` makes the fold's
 * OUTCOME deterministic — rows that tie on all four carry the same content, so
 * whichever wins produces the same value. Sort cost is nil in practice: the
 * comparison only reaches the String columns when timestamp and span_id are
 * equal, over one trace's own log rows.
 */
const LOGS_SQL = `
SELECT
    span_id,
    toString(toUnixTimestamp64Nano(timestamp) - {min_start_ns:Int64}) AS at_offset_ns,
    trace_id,
    severity_number,
    severity_text,
    body,
    prompt,
    completion,
    k8s_namespace,
    k8s_pod,
    k8s_container
FROM obstack.logs
WHERE workspace_id = {workspace_id:String} AND trace_id = {trace_id:String}
ORDER BY timestamp, span_id, prompt, completion`;

/** `trace_id <> ''` lets the partial index serve it: no trace of ours has an empty id. */
const LOGS_SQL_PG = `
SELECT
    span_id,
    (timestamp - {min_start_ns:Int64})::text AS at_offset_ns,
    trace_id,
    severity_number,
    severity_text,
    body,
    prompt,
    completion,
    k8s_namespace,
    k8s_pod,
    k8s_container
FROM telemetry.logs
WHERE workspace_id = {workspace_id:String} AND trace_id = {trace_id:String} AND trace_id <> ''
ORDER BY timestamp, span_id, prompt, completion`;

/**
 * Nearby logs (D37.4): a second, unrelated read from the solid one above —
 * candidates carry no trace context at all (`trace_id = ''`), so this is not a
 * widened version of `LOGS_SQL`. The join key is `(workspace_id, k8s_namespace,
 * k8s_pod)`, with the pod/namespace set drawn from the trace's own spans (kickoff
 * Decision 4) via a correlated subquery — no pod list is round-tripped through
 * JS. `obstack.logs` is `ORDER BY (workspace_id, trace_id, timestamp)`, and
 * trace-less rows sort together at `trace_id = ''`, so this is a contiguous
 * range read; `INDEX idx_pod k8s_pod TYPE bloom_filter` narrows it further
 * (0002_logs.sql:22,26). Window bound is `[min_start - W, max_end + W]`
 * (kickoff Decision 4), `W` = `NEARBY_LOG_WINDOW_NS`, computed here rather than
 * in JS so the Int64 arithmetic never touches a JS number.
 *
 * Selection (E2, reviewer-escalated): the inner subquery orders by proximity —
 * `greatest(min_start - ts, ts - max_end, 0)`, zero for any row inside the
 * trace's own `[min_start, max_end]` interval — before `timestamp` and the
 * existing tiebreak chain (`k8s_pod, k8s_container, body`; logs have no unique
 * key, so a bare `timestamp` sort under a LIMIT would let physical read order
 * decide which rows survive the cap). A chatty pod that emits more than
 * `NEARBY_LOG_CAP` trace-less rows in the window could otherwise fill the cap
 * with rows chronologically earliest in the window and evict rows that are
 * actually inside the trace's own span — proximity rank fixes that: in-interval
 * rows always sort first, so they are never evicted below `NEARBY_LOG_CAP`
 * other candidates. Below the cap this changes nothing: rank ties (mostly 0)
 * fall through to `timestamp` and the query returns the same set as before.
 *
 * Truncation (E3): fetches `NEARBY_LOG_CAP + 1` — the caller slices to
 * `NEARBY_LOG_CAP` and treats a fetch of `NEARBY_LOG_CAP + 1` as proof more
 * rows exist, rather than assuming it from a bare `= NEARBY_LOG_CAP` count
 * (indistinguishable from "there were exactly that many"). The slice has to
 * happen on THIS proximity order, not on a chronological one: an outer
 * `ORDER BY timestamp` here would put the extra row last by time rather than
 * last by priority, so the caller's slice could drop an in-interval row
 * instead of the lowest-priority filler it fetched purely to detect
 * truncation. Chronological order for the rail already comes from
 * `LogsRail.tsx`'s own `sort((a, b) => a.atMs - b.atMs)` before it renders —
 * this query does not need to re-sort what a downstream consumer already
 * sorts, and must not sort in a way that corrupts the slice above it.
 */
const NEARBY_LOGS_SQL = `
SELECT
    toString(toUnixTimestamp64Nano(timestamp) - {min_start_ns:Int64}) AS at_offset_ns,
    trace_id,
    severity_number,
    severity_text,
    ${LINE_START_SQL},
    k8s_namespace,
    k8s_pod,
    k8s_container
FROM obstack.logs
WHERE workspace_id = {workspace_id:String}
  AND trace_id = ''
  AND (k8s_namespace, k8s_pod) IN (
      SELECT DISTINCT k8s_namespace, k8s_pod
      FROM obstack.spans
      WHERE workspace_id = {workspace_id:String}
        AND trace_id = {trace_id:String}
        AND k8s_pod != ''
  )
  AND timestamp >= fromUnixTimestamp64Nano({min_start_ns:Int64} - {window_ns:Int64})
  AND timestamp <= fromUnixTimestamp64Nano({min_start_ns:Int64} + {duration_ns:Int64} + {window_ns:Int64})
ORDER BY
    greatest(
        {min_start_ns:Int64} - toUnixTimestamp64Nano(timestamp),
        toUnixTimestamp64Nano(timestamp) - ({min_start_ns:Int64} + {duration_ns:Int64}),
        0
    ),
    timestamp, k8s_pod, k8s_container, body
LIMIT {fetch_limit:UInt32}`;

const NEARBY_LOGS_SQL_PG = `
SELECT
    (timestamp - {min_start_ns:Int64})::text AS at_offset_ns,
    trace_id,
    severity_number,
    severity_text,
    ${LINE_START_SQL_PG},
    k8s_namespace,
    k8s_pod,
    k8s_container
FROM telemetry.logs
WHERE workspace_id = {workspace_id:String}
  AND trace_id = ''
  AND (k8s_namespace, k8s_pod) IN (
      SELECT k8s_namespace, k8s_pod
      FROM telemetry.spans
      WHERE workspace_id = {workspace_id:String}
        AND trace_id = {trace_id:String}
        AND k8s_pod <> ''
  )
  AND timestamp >= {min_start_ns:Int64} - {window_ns:Int64}
  AND timestamp <= {min_start_ns:Int64} + {duration_ns:Int64} + {window_ns:Int64}
ORDER BY
    greatest(
        {min_start_ns:Int64} - timestamp,
        timestamp - ({min_start_ns:Int64} + {duration_ns:Int64}),
        0
    ),
    timestamp, k8s_pod, k8s_container, body
LIMIT {fetch_limit:UInt32}`;

/**
 * Hard cap on k8s event rows fetched for one trace. Events are the sparse half
 * of the infra track — a trace's own pods emit a handful inside a window this
 * narrow, not hundreds — so this is a runaway guard (a crash-looping pod under
 * a long trace), not a paging boundary. Unlike `NEARBY_LOG_CAP` there is no
 * cap+1 truncation probe: the waterfall's infra track has nowhere to report
 * truncation, and marking the 51st BackOff of one pod would say nothing the
 * first fifty have not.
 */
export const K8S_EVENT_CAP = 50;

/**
 * Kubernetes events on the trace's infra track: `obstack.logs` rows written by
 * the collector's `k8s_events` receiver (contrib v0.158.0), which turns each
 * event into one log record — body = the event message, severity from the
 * event Type (`normal` → Info, `warning` → Warn). Kubernetes makes no event of a
 * container killed for its memory: the collector reads that from the pod's status and
 * writes it in this same form, reason `OOMKilled` (`transform/killed` in its config).
 *
 * These rows do NOT look like pod logs, and that is what shapes every clause
 * below. The receiver puts pod identity in the RESOURCE attribute
 * `k8s.object.name` (not `k8s.pod.name`) and the namespace in a RECORD
 * attribute (`k8s.namespace.name`), so ingest's promoted `k8s_pod`/
 * `k8s_namespace` columns are EMPTY on every one of them — the join key has to
 * be read back out of the maps. Both maps are stored whole (0002_logs.sql:27),
 * so nothing is lost; the promoted columns simply do not apply. It also means
 * these rows can never be picked up by `NEARBY_LOGS_SQL` above, whose join is
 * on those same empty columns — the two reads cannot double-count a row.
 *
 * Everything else mirrors the nearby read deliberately: `trace_id = ''` (event
 * records carry no trace context), the pod/namespace set drawn from the trace's
 * own spans via a correlated subquery rather than round-tripped through JS, and
 * the same `[min_start - W, max_end + W]` window with `W` = `NEARBY_LOG_WINDOW_NS`
 * — one margin for both halves of the infra story, so an event and the log line
 * it explains are never on opposite sides of a boundary. Matching the
 * `(namespace, pod)` PAIR rather than the two sets independently is the same
 * tightening `NEARBY_LOGS_SQL` already makes: same-named pods in two namespaces
 * must not cross-attach.
 *
 * `resource_attributes['k8s.object.kind'] = 'Pod'` keeps this to events about
 * the pods that actually ran the trace's spans. Deployment/HPA/Node events are
 * real but are not attributable to a pod on this timeline, and the `K8sEvent`
 * view model is pod-keyed.
 *
 * Dedupe is mandatory, not defensive: the receiver runs per-collector (a
 * DaemonSet emits the same cluster event once per node that sees it) and
 * re-emits an event when its `count` is bumped, so one `k8s.event.uid` legally
 * lands in this table several times. `LIMIT 1 BY event_uid` over `ORDER BY
 * timestamp` keeps the earliest — the first observation is the one whose
 * timestamp belongs on a trace timeline. The order is total (`event_uid, body`
 * after `timestamp`) for the reason spelled out on LOGS_SQL: `obstack.logs` has
 * no unique key, so a partial order under a LIMIT lets physical read order pick
 * the survivor, and re-running the same query after a merge could then return a
 * different row.
 */
const K8S_EVENTS_SQL = `
SELECT
    attributes['k8s.event.uid']                                       AS event_uid,
    attributes['k8s.event.reason']                                    AS reason,
    resource_attributes['k8s.object.name']                            AS pod,
    toString(toUnixTimestamp64Nano(timestamp) - {min_start_ns:Int64}) AS at_offset_ns,
    severity_number,
    severity_text,
    ${LINE_START_SQL}
FROM obstack.logs
WHERE workspace_id = {workspace_id:String}
  AND trace_id = ''
  AND attributes['k8s.event.uid'] != ''
  AND resource_attributes['k8s.object.kind'] = 'Pod'
  AND (attributes['k8s.namespace.name'], resource_attributes['k8s.object.name']) IN (
      SELECT DISTINCT k8s_namespace, k8s_pod
      FROM obstack.spans
      WHERE workspace_id = {workspace_id:String}
        AND trace_id = {trace_id:String}
        AND k8s_pod != ''
  )
  AND timestamp >= fromUnixTimestamp64Nano({min_start_ns:Int64} - {window_ns:Int64})
  AND timestamp <= fromUnixTimestamp64Nano({min_start_ns:Int64} + {duration_ns:Int64} + {window_ns:Int64})
ORDER BY timestamp, event_uid, body
LIMIT 1 BY event_uid
LIMIT {event_limit:UInt32}`;

const K8S_EVENTS_SQL_PG = `
WITH events AS (
    SELECT
        (attributes ->> 'k8s.event.uid') COLLATE pg_c_utf8              AS event_uid,
        coalesce(attributes ->> 'k8s.event.reason', '')                 AS reason,
        coalesce(resource_attributes ->> 'k8s.object.name', '')         AS pod,
        timestamp,
        severity_number,
        severity_text,
        body
    FROM telemetry.logs
    WHERE workspace_id = {workspace_id:String}
      AND trace_id = ''
      AND attributes ->> 'k8s.event.uid' <> ''
      AND resource_attributes ->> 'k8s.object.kind' = 'Pod'
      AND (coalesce(attributes ->> 'k8s.namespace.name', ''), resource_attributes ->> 'k8s.object.name') IN (
          SELECT k8s_namespace, k8s_pod
          FROM telemetry.spans
          WHERE workspace_id = {workspace_id:String}
            AND trace_id = {trace_id:String}
            AND k8s_pod <> ''
      )
      AND timestamp >= {min_start_ns:Int64} - {window_ns:Int64}
      AND timestamp <= {min_start_ns:Int64} + {duration_ns:Int64} + {window_ns:Int64}
), earliest AS (
    SELECT DISTINCT ON (event_uid) *
    FROM events
    ORDER BY event_uid, timestamp, body
)
SELECT
    event_uid,
    reason,
    pod,
    (timestamp - {min_start_ns:Int64})::text AS at_offset_ns,
    severity_number,
    severity_text,
    ${LINE_START_SQL_PG}
FROM earliest
ORDER BY timestamp, event_uid, body
LIMIT {event_limit:UInt32}`;

/** The row of a line that is read with its start alone (`line-start.ts`). */
type WithStart<Row extends { body: string }> = Omit<Row, "body"> & { start: string };

/**
 * Trace detail: one summary lookup, then spans, solid logs and nearby logs by
 * (workspace_id, trace_id) — the nearby read is a peer of the solid one, not a
 * rewrite of it (D28) — and, only for traces that ran on Kubernetes at all, the
 * k8s events for those pods.
 *
 * The scope is the first parameter, like every read in this layer (D113): the
 * `workspace_id` these statements bind comes from `ch`, so no call site here
 * can name a workspace and none can omit one.
 */
export async function queryTrace(
  ch: ScopedClickHouse,
  id: string,
): Promise<Trace | undefined> {
  const [summary] = await ch.queryRows<TraceSummaryRow>(forStore(SUMMARY_BY_ID_SQL, SUMMARY_BY_ID_SQL_PG), {
    trace_id: id,
  });
  if (!summary) return undefined;

  const params = {
    trace_id: id,
    min_start_ns: summary.min_start_ns,
  };
  const [spanRows, logRows, nearbyRows] = await Promise.all([
    ch.queryRows<SpanRow>(forStore(SPANS_SQL, SPANS_SQL_PG), params),
    ch.queryRows<LogRow>(forStore(LOGS_SQL, LOGS_SQL_PG), params),
    ch.queryRows<WithStart<LogRow>>(forStore(NEARBY_LOGS_SQL, NEARBY_LOGS_SQL_PG), {
      ...params,
      duration_ns: summary.duration_ns,
      window_ns: NEARBY_LOG_WINDOW_NS,
      fetch_limit: NEARBY_LOG_CAP + 1,
    }),
  ]);
  // The k8s-events read is GATED on the trace having pod attribution at all:
  // its whole WHERE clause is keyed to the (namespace, pod) pairs of these
  // spans, so with no pod there is nothing it could match and the query is pure
  // cost. A non-k8s workspace therefore pays exactly nothing for this feature —
  // it never issues the statement. That is also why it is not in the
  // `Promise.all` above: the gate is a fact about `spanRows`, which that batch
  // is still fetching. One extra round trip, on k8s traces only.
  const eventRows = spanRows.some((row) => row.k8s_pod !== "")
    ? await ch.queryRows<WithStart<K8sEventRow>>(forStore(K8S_EVENTS_SQL, K8S_EVENTS_SQL_PG), {
        ...params,
        duration_ns: summary.duration_ns,
        window_ns: NEARBY_LOG_WINDOW_NS,
        event_limit: K8S_EVENT_CAP,
      })
    : [];
  // E3: fetching one past the cap turns "truncated" into a fact instead of a
  // guess — a bare `=== NEARBY_LOG_CAP` count is indistinguishable from "there
  // were exactly that many". `nearbyFetched` is passed through UNSLICED —
  // `toTrace` (adapters.ts) is the one place that both slices to the cap and
  // sets `Trace.nearbyLogsTruncated`, from the same length check.
  const nearbyFetched = nearbyRows.map(({ start, ...row }) => ({ ...row, body: lineStart(start) }));
  return toTrace(summary, spanRows, logRows, nearbyFetched, eventRows.map(({ start, ...row }) => ({ ...row, body: lineStart(start) })));
}

/**
 * One traces-list request (D44): the page and its exact filtered total,
 * computed over the same predicate, concurrently or in one statement — the live
 * half of the search contract (../search-contract.md). The D50 reference clock is sampled ONCE
 * here and bound into both queries; two separate `now()` evaluations could
 * disagree across them and break "the total is the page's own predicate".
 */
export async function queryTraceSearch(
  ch: ScopedClickHouse,
  filter: TraceFilter,
): Promise<TraceSearchResult> {
  const terms = splitSearchTerms(filter.q ?? "");
  const page = Math.max(1, Math.floor(filter.page ?? 1));
  const params: Record<string, unknown> = {
    since_ms: Date.now() - (filter.rangeMs ?? DEFAULT_TRACE_RANGE_MS),
    min_ns: Math.round((filter.minMs ?? 0) * 1_000_000),
    min_cost: filter.minCostUsd ?? 0,
    max_cost: filter.maxCostUsd ?? -1,
    status: filter.status ?? "all",
    service: filter.service ?? "",
    model: filter.model ?? "",
    limit: TRACE_PAGE_SIZE,
    offset: (page - 1) * TRACE_PAGE_SIZE,
  };
  terms.forEach((term, i) => {
    params[`q${i}`] = term;
  });
  const attributes = Object.entries(filter.attributes ?? {});
  attributes.forEach(([key, value], i) => {
    params[`ak${i}`] = key;
    params[`av${i}`] = value;
  });
  const shape = { terms: terms.length, attributes: attributes.length };
  const readPage = () =>
    ch.queryRows<TraceSummaryRow & { total?: string }>(forStore(searchPageSql(shape), searchPageSqlPg(shape)), params);
  const readTotal = () => ch.queryRows<{ total?: string }>(forStore(searchCountSql(shape), searchCountSqlPg(shape)), params);
  let rows, counts;
  if (readsRows(shape) && postgresTelemetry()) {
    rows = await readPage();
    // The total is on every row, and a page past the last one has none.
    counts = rows.length === 0 && page > 1 ? await readTotal() : rows;
  } else {
    [rows, counts] = await Promise.all([readPage(), readTotal()]);
  }
  return { traces: await toSummaries(ch, rows), total: Number(counts[0]?.total ?? 0) };
}

async function toSummaries(ch: ScopedClickHouse, rows: TraceSummaryRow[]): Promise<Trace[]> {
  const [named, missing] = await Promise.all([withRoots(ch, rows), missingByTrace(ch, rows)]);
  return named.map((row) => ({ ...toTraceSummary(row), ...missing.get(row.trace_id) }));
}

/** The traces with these ids, as the list shows them, in no order. */
export async function querySummaries(ch: ScopedClickHouse, ids: string[]): Promise<Trace[]> {
  if (ids.length === 0) return [];
  return toSummaries(ch, await ch.queryRows<TraceSummaryRow>(forStore(SUMMARIES_BY_ID_SQL, SUMMARIES_BY_ID_SQL_PG), { trace_ids: ids }));
}
