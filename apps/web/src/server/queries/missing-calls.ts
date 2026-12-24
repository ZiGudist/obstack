import "server-only";
import type { MissingCalls } from "@/lib/types";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { KIND, KIND_PG } from "@/server/queries/costs";
import { forStore } from "@/server/telemetry-store";

/**
 * What a sum of `cost_usd` or of tokens does not say: how many calls it leaves
 * out, and whether a 0 is a price. The summaries and the services' one pass over
 * all spans keep sums only, so the pages that show one ask here, with the costs
 * page's own rule (`callKind`).
 *
 * Only a call with a 0 in it can be missing or free. A workspace whose calls all
 * have counts and prices is answered from three numbers a span, and the
 * attributes, the slow part of a row, stay closed.
 */
const callsBy = (key: string, where: string) => `
SELECT
    ${key}            AS sum_of,
    ${KIND}           AS cost_kind,
    toString(count()) AS calls
FROM obstack.spans
WHERE workspace_id = {workspace_id:String}
  AND layer = 'llm'
  AND (cost_usd = 0 OR input_tokens = 0 OR output_tokens = 0)
  AND ${where}
GROUP BY sum_of, cost_kind`;

const callsPg = (key: string, where: string) => `
    SELECT
        trace_id,
        ${key}     AS sum_of,
        ${KIND_PG} AS cost_kind
    FROM telemetry.spans
    WHERE workspace_id = {workspace_id:String}
      AND layer = 'llm'
      AND (cost_usd = 0 OR input_tokens = 0 OR output_tokens = 0)
      AND ${where}`;

const callsByPg = (key: string, where: string) => `
SELECT sum_of, cost_kind, count(*)::text AS calls
FROM (${callsPg(key, where)}
) AS call
GROUP BY sum_of, cost_kind`;

const IN_WINDOW = "start_time >= now() - toIntervalHour({window_hours:UInt32})";
const IN_WINDOW_PG = "start_time >= telemetry.seconds_ago({window_hours:UInt32} * 3600)";

const BY_SERVICE = callsBy("toString(service)", IN_WINDOW);
const BY_SERVICE_PG = callsByPg("service", IN_WINDOW_PG);
const OF_SERVICE = callsBy("toString(service)", `${IN_WINDOW} AND service = {service:String}`);
const OF_SERVICE_PG = callsByPg("service", `${IN_WINDOW_PG} AND service = {service:String}`);

const BY_TRACE = callsBy("trace_id", "trace_id IN {trace_ids:Array(String)}");
const BY_TRACE_PG = callsByPg("trace_id", "trace_id = ANY ({trace_ids:Array(String)})");

/** Of the traces that began in the window, as the overview's own sums are. */
const OF_TRACES = callsBy(
  "''",
  `${IN_WINDOW}
  AND trace_id IN (
      SELECT trace_id
      FROM obstack.trace_summaries
      WHERE workspace_id = {workspace_id:String}
        AND max_seen_date >= toDate(now() - toIntervalHour({window_hours:UInt32}))
      GROUP BY workspace_id, trace_id
      HAVING min(min_start) >= now() - toIntervalHour({window_hours:UInt32})
  )`,
);
/** `trace-roots.ts` says why it is a full join. */
const OF_TRACES_PG = `
SELECT sum_of, cost_kind, count(*)::text AS calls
FROM (${callsPg("''", IN_WINDOW_PG)}
) AS call
FULL JOIN (
    SELECT trace_id
    FROM telemetry.trace_summaries
    WHERE workspace_id = {workspace_id:String}
      AND min_start >= telemetry.seconds_ago({window_hours:UInt32} * 3600)
) AS trace ON trace.trace_id = call.trace_id
WHERE coalesce(trace.trace_id = call.trace_id, false)
GROUP BY sum_of, cost_kind`;

async function read(ch: ScopedClickHouse, sql: string, params: Record<string, unknown>): Promise<Map<string, MissingCalls>> {
  const rows = await ch.queryRows<{ sum_of: string; cost_kind: string; calls: string }>(sql, params);
  const missing = new Map<string, MissingCalls>();
  for (const { sum_of, cost_kind, calls } of rows) {
    const of = missing.get(sum_of) ?? {};
    missing.set(sum_of, of);
    if (cost_kind === "free") of.freeCalls = Number(calls);
    if (cost_kind === "uncounted") of.callsWithoutTokens = Number(calls);
    // Without its tokens a call has no cost, or a part of one.
    if (cost_kind === "uncounted" || cost_kind === "unpriced") of.callsWithoutCost = (of.callsWithoutCost ?? 0) + Number(calls);
  }
  return missing;
}

/** By service, over the last `hours` hours; of one service when it is named. */
export function missingByService(ch: ScopedClickHouse, hours: number, service?: string): Promise<Map<string, MissingCalls>> {
  return service === undefined
    ? read(ch, forStore(BY_SERVICE, BY_SERVICE_PG), { window_hours: hours })
    : read(ch, forStore(OF_SERVICE, OF_SERVICE_PG), { window_hours: hours, service });
}

/** Of all traces that began in the last `hours` hours, together. */
export async function missingInWindow(ch: ScopedClickHouse, hours: number): Promise<MissingCalls> {
  return (await read(ch, forStore(OF_TRACES, OF_TRACES_PG), { window_hours: hours })).get("") ?? {};
}

/** By trace, for one page of summaries. A trace that names no model has no call to ask about. */
export async function missingByTrace(
  ch: ScopedClickHouse,
  page: { trace_id: string; models: string[] }[],
): Promise<Map<string, MissingCalls>> {
  const ids = page.filter((row) => row.models.length > 0 && row.trace_id !== "").map((row) => row.trace_id);
  return ids.length === 0 ? new Map() : read(ch, forStore(BY_TRACE, BY_TRACE_PG), { trace_ids: ids });
}
