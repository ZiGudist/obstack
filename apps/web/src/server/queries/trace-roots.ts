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

/**
 * The top span of each trace in `spans`, on Postgres: every column that `spans`
 * selects, which has to have the four that say what is on top.
 *
 * Why these joins, and the map's, are FULL JOINs. Postgres guesses one row for a
 * workspace that its statistics do not know yet, and for one row any other join
 * may become a loop that reads the whole workspace again for each span. With
 * 330,000 spans that ran past the 30 seconds a read may take. A full join cannot be
 * such a loop: it is hashed or sorted, on all its conditions, whatever the
 * statistics say. Nothing else here needs it to be full, so each WHERE drops the rows
 * without a partner again, and the `coalesce` in it is what keeps Postgres from
 * making a plain join of it.
 */
const topOfEachPg = (spans: string): string => `
    WITH span AS MATERIALIZED (${spans}
    )
    SELECT DISTINCT ON (span.trace_id) span.*
    FROM span
    FULL JOIN (SELECT trace_id, span_id FROM span) AS parent
        ON parent.trace_id = span.trace_id AND parent.span_id = span.parent_span_id
    WHERE parent.trace_id IS NULL AND coalesce(span.trace_id <> '', false)
    ORDER BY span.trace_id, span.parent_span_id <> '', span.start_time, span.span_id`;

const TOP_SPANS_SQL_PG = `
SELECT trace_id, root_name, root_method, root_service
FROM (${topOfEachPg(`
        SELECT
            trace_id, span_id, parent_span_id, start_time,
            name                                                AS root_name,
            coalesce(attributes ->> 'http.request.method', '')  AS root_method,
            service                                             AS root_service
        FROM telemetry.spans
        WHERE workspace_id = {workspace_id:String}
          AND trace_id = ANY ({trace_ids:Array(String)})`)}
) AS tops`;

/**
 * The top spans of a window, for the reads that count requests: one row for each
 * trace that began in the last `hours` hours and has no root, by the rule above.
 * A trace with a root is not here, its reader has it from `parent_span_id = ''`.
 * `columns` and `hours` are this app's own SQL, never a caller's value. On Postgres
 * the rows also have the trace, the span, its parent and its start.
 *
 * The summaries come first because they are one row a trace: a workspace whose
 * traces have roots reads no span here. They also know when a trace began. The
 * window's edge cuts traces in two, and the first span after it is no top.
 *
 * ClickHouse compares hashes, which is several times faster than pairs of strings.
 * Among a hundred million spans the odds are one in two thousand that two of them
 * are alike by chance, and that would hide one top.
 */
export const topSpansInWindow = (columns: string, hours: string | number): string => {
  const rootless = `
          SELECT trace_id
          FROM obstack.trace_summaries
          WHERE workspace_id = {workspace_id:String}
            AND trace_id != ''
            AND max_seen_date >= toDate(now() - toIntervalHour(${hours}))
          GROUP BY workspace_id, trace_id
          HAVING argMinIfMerge(root_name) = ''
             AND min(min_start) >= now() - toIntervalHour(${hours})`;
  return `
    SELECT * EXCEPT (parent_span_id)
    FROM (
        SELECT parent_span_id, ${columns}
        FROM obstack.spans
        WHERE workspace_id = {workspace_id:String}
          AND start_time >= now() - toIntervalHour(${hours})
          AND trace_id IN (${rootless}
          )
          AND cityHash64(trace_id, parent_span_id) NOT IN (
              SELECT cityHash64(trace_id, span_id)
              FROM obstack.spans
              WHERE workspace_id = {workspace_id:String}
                AND start_time >= now() - toIntervalHour(${hours})
                AND trace_id IN (${rootless}
                )
          )
        ORDER BY trace_id, parent_span_id != '', start_time, span_id
        LIMIT 1 BY trace_id
    )
    WHERE parent_span_id != ''`;
};

export const topSpansInWindowPg = (columns: string, hours: string | number): string => {
  const rootless = `
            FROM telemetry.trace_summaries
            WHERE workspace_id = {workspace_id:String}
              AND trace_id <> ''
              AND min_start >= telemetry.seconds_ago(${hours} * 3600)
              AND root_start IS NULL`;
  return topOfEachPg(`
        SELECT span.*
        FROM (
            SELECT trace_id, span_id, parent_span_id, start_time, ${columns}
            FROM telemetry.spans
            WHERE workspace_id = {workspace_id:String}
              AND start_time >= telemetry.seconds_ago(${hours} * 3600)
              AND EXISTS (SELECT 1${rootless})
        ) AS span
        FULL JOIN (
            SELECT trace_id${rootless}
        ) AS rootless ON rootless.trace_id = span.trace_id
        WHERE coalesce(rootless.trace_id = span.trace_id, false)`);
};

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
