import "server-only";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { forStore } from "@/server/telemetry-store";

/**
 * The top span of traces whose summary has no root. A summary takes its root from
 * a span without a parent. A trace that starts behind a caller obstack never
 * heard from (a gateway, a browser) has none: its first span names a parent that
 * is not there. Which span that is can be told only once the trace has arrived,
 * so it is read here and not stored.
 *
 * The top is the earliest span whose parent is not in the trace, and a span with
 * no parent at all goes before those: the rule `toTrace` applies to a whole trace.
 */
const TOP_SPANS_SQL = `
SELECT
    trace_id,
    name                                AS root_name,
    attributes['http.request.method']   AS root_method,
    toString(service)                   AS root_service
FROM obstack.spans
WHERE workspace_id = {workspace_id:String}
  AND trace_id IN {trace_ids:Array(String)}
  AND (trace_id, parent_span_id) NOT IN (
      SELECT trace_id, span_id
      FROM obstack.spans
      WHERE workspace_id = {workspace_id:String}
        AND trace_id IN {trace_ids:Array(String)}
  )
ORDER BY trace_id, parent_span_id != '', start_time, span_id
LIMIT 1 BY trace_id`;

const TOP_SPANS_SQL_PG = `
SELECT DISTINCT ON (trace_id)
    trace_id,
    name                                                AS root_name,
    coalesce(attributes ->> 'http.request.method', '')  AS root_method,
    service                                             AS root_service
FROM telemetry.spans AS span
WHERE workspace_id = {workspace_id:String}
  AND trace_id = ANY ({trace_ids:Array(String)})
  AND NOT EXISTS (
      SELECT 1
      FROM telemetry.spans AS parent
      WHERE parent.workspace_id = {workspace_id:String}
        AND parent.trace_id = ANY ({trace_ids:Array(String)})
        AND parent.trace_id = span.trace_id
        AND parent.span_id = span.parent_span_id
  )
ORDER BY trace_id, parent_span_id <> '', start_time, span_id`;

interface Root {
  trace_id: string;
  root_name: string;
  root_method?: string;
  root_service?: string;
}

/**
 * One page of summaries, each with a root where its spans have one. A page whose
 * traces all have a root sends no statement. `''` is not a trace: it is where
 * spans without a trace id are summed up.
 */
export async function withRoots<Row extends Root>(ch: ScopedClickHouse, rows: Row[]): Promise<Row[]> {
  const ids = rows.filter((row) => row.root_name === "" && row.trace_id !== "").map((row) => row.trace_id);
  if (ids.length === 0) return rows;
  const tops = await ch.queryRows<Root>(forStore(TOP_SPANS_SQL, TOP_SPANS_SQL_PG), { trace_ids: ids });
  const byTrace = new Map(tops.map((top) => [top.trace_id, top]));
  return rows.map((row) => (row.root_name === "" ? { ...row, ...byTrace.get(row.trace_id) } : row));
}
