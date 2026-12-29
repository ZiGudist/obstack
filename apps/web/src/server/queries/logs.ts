import "server-only";
// The URL contract is a client-safe module (D65); this layer imports it rather
// than restating its vocabulary — server→lib is the same direction
// `nearby-logs.ts` is imported in.
import {
  DEFAULT_LOG_RANGE,
  DEFAULT_LOG_SEVERITY,
  SEVERITY_ORDER,
  type LogSpan,
} from "@/lib/logs-filter";
import { parseLogLineId, type LogLineKey } from "@/lib/log-line";
import { lookBackMs } from "@/lib/look-back";
import type { Severity } from "@/lib/types";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { Kept } from "@/server/kept";
import { forStore, ReadTimeout, unlessLate } from "@/server/telemetry-store";
import { DAY_READ_WAIT_MS, dayReads, inTurn } from "@/server/turns";
import { LINE_START_SQL, LINE_START_SQL_PG, lineStart } from "./line-start";
import { splitSearchTerms } from "./traces";

/**
 * `/app/logs` reads `obstack.logs` directly — a peer of `queries/traces.ts`,
 * not a widening of it: nothing here joins a trace, and the rows this surface
 * renders are mostly rows no trace ever claims.
 *
 * It is read a part at a time, newest first: `queryLogSearch` for the newest
 * `LOG_SEARCH_CAP` lines, and `queryOlderLogs` for as many again after a line
 * that is on the page already. That line is the position. There are no page
 * numbers, because new lines come in at the front and would move them, and no
 * total, because counting a window means reading all of it.
 *
 * Every part is fetched one past the cap, so truncation is a fact rather than an
 * inference (the S2.2 E3 nearby-logs precedent). The header states the rendered
 * count, the applied bound and the truncation marker; it never claims a row it
 * did not render (D13/D21).
 */

/**
 * How many lines one read answers with. It fetches `LOG_SEARCH_CAP + 1`, and
 * `capLogRows` is the ONE place that slices to the cap and decides truncation,
 * from the same length check — a bare `=== LOG_SEARCH_CAP` count could never
 * tell "there is more" from "there was exactly that many" (E3).
 * Numerically equal to `TRACE_PAGE_SIZE` and `NEARBY_LOG_CAP` by history, not
 * by design: this is the logs window's own cap and moves on its own authority.
 */
export const LOG_SEARCH_CAP = 200;

/**
 * D50: 6h is the one product-wide default range — the same window the traces
 * list and `getOverview` default to. Derived from the URL contract's default
 * label so the header's words and the query's bound cannot mean different
 * windows; `lib/logs-filter.test.ts` pins it equal to `DEFAULT_TRACE_RANGE_MS`.
 */
export const DEFAULT_LOG_RANGE_MS = lookBackMs(DEFAULT_LOG_RANGE);

const NS_PER_MS = BigInt(1_000_000);

/** The `/app/logs` filter set, applied server-side in BOTH modes (D13). */
export interface LogFilter {
  /** free text over the log BODY only — see the reach note on `freeTextClauses` */
  q?: string;
  /** severity floor; absent = `DEFAULT_LOG_SEVERITY`, i.e. no floor */
  minSeverity?: Severity;
  /** exact `service` match; absent or empty = every service */
  service?: string;
  /** exact `k8s_namespace` match; absent or empty = every namespace */
  namespace?: string;
  /** exact `k8s_pod` match; absent or empty = every pod */
  pod?: string;
  /** exact match on the sender's `host.name`; absent or empty = every host */
  host?: string;
  /** keep only rows carrying a trace id */
  onTraceOnly?: boolean;
  /** window back from the reference clock (D50); default `DEFAULT_LOG_RANGE_MS` */
  rangeMs?: number;
  /** a window with a fixed start and end, in place of `rangeMs` */
  span?: LogSpan;
}

/**
 * One rendered log line. Absolute-time, unlike `LogRecord` (which is offset
 * from a trace's start): this surface has no trace to offset against.
 */
export interface LogLine {
  /** finds this line again (`queryLogLine`), and stays the same when the list is read again */
  id: string;
  /** absolute epoch ms */
  ts: number;
  severity: Severity;
  /** its start, when it is a very long one (`LINE_START`) */
  body: string;
  /** `service.name` as sent, empty when the sender named none */
  service: string;
  /** `k8s_namespace`, empty like the pod: two namespaces can have a pod of one name */
  namespace: string;
  /** `k8s_pod`, empty for senders that carry no k8s resource attributes */
  pod: string;
  /** the sender's `host.name`: a server, a device, or in a pod often the pod itself */
  host: string;
  traceId?: string;
}

/** Every server that wrote a line in the window, every namespace, and the services and pods of the chosen server, or of all. */
export interface LogServers {
  hosts: string[];
  namespaces: string[];
  services: string[];
  pods: string[];
}

export interface LogSearchResult {
  logs: LogLine[];
  /** true only when the cap+1 fetch PROVED more rows match (D13/D21) */
  truncated: boolean;
  /**
   * what the filters offer, each with a renderable row in the window: every namespace, and the services and pods of the
   * chosen one
   */
  namespaces: string[];
  services: string[];
  pods: string[];
  /** The three lists have only the names in `logs`, because listing all of them took too long. `servers` has the rest, if it comes. */
  namesCut?: true;
  /** Null when listing them took too long. Not there while they are being listed: then `late` answers with them. */
  servers?: LogServers | null;
  late?: Promise<LogServers | null>;
  /**
   * The reference clock this request bound its window to: the query's execution
   * time live, the mock clock in mock mode (D50). Row ages render against it
   * (D48), so the ages and the window can never disagree.
   */
  nowMs: number;
}

/**
 * OTel severity numbers → this surface's rank (an index into `SEVERITY_ORDER`).
 * It is computed in SQL because the floor filter must apply server-side (D13 —
 * no client-side re-filtering) and because the rank the filter judges has to be
 * the rank the row renders with: one expression does both jobs, so a row can
 * never be excluded as "info" and displayed as "error".
 *
 * The `severity_text` arm is not decoration: ingest clamps the number into a
 * UInt8 but never invents one (`internal/mapping/logs.go:49-55`), so a sender
 * that sets only a severity NAME lands here with `severity_number = 0`. The
 * trace rail's `toSeverity` (`adapters.ts`) is the same OTel table for the
 * trace-detail read path, which resolves it in JS after the rows are chosen;
 * this restatement exists because a filter cannot run there.
 */
export const SEVERITY_RANK = `multiIf(
        severity_number >= 21, 4,
        severity_number >= 17, 3,
        severity_number >= 13, 2,
        severity_number >= 9, 1,
        severity_number >= 1, 0,
        lower(severity_text) IN ('fatal', 'critical'), 4,
        lower(severity_text) = 'error', 3,
        lower(severity_text) IN ('warn', 'warning'), 2,
        lower(severity_text) IN ('debug', 'trace'), 0,
        1)`;

/** The same table on Postgres. Collation "C" lowers ASCII only, as ClickHouse's `lower` does. */
export const SEVERITY_RANK_PG = `CASE
        WHEN severity_number >= 21 THEN 4
        WHEN severity_number >= 17 THEN 3
        WHEN severity_number >= 13 THEN 2
        WHEN severity_number >= 9 THEN 1
        WHEN severity_number >= 1 THEN 0
        WHEN lower(severity_text COLLATE "C") IN ('fatal', 'critical') THEN 4
        WHEN lower(severity_text COLLATE "C") = 'error' THEN 3
        WHEN lower(severity_text COLLATE "C") IN ('warn', 'warning') THEN 2
        WHEN lower(severity_text COLLATE "C") IN ('debug', 'trace') THEN 0
        ELSE 1
    END`;

/**
 * D51(e) / D42(d): `obstack.logs` carries GenAI **content carriers** — rows with
 * non-empty `prompt`/`completion` and an EMPTY `body` (`0002_logs.sql:20-21`).
 * They are structured content the trace view folds into `LlmDetail`, not log
 * lines, so on this surface they are excluded from RENDER, from the COUNT and
 * from the MATCH — the same predicate does all three, because a row this
 * surface refuses to render must not be findable here either ("count = what
 * rendered", D13/D21). Their content stays searchable where the UI actually
 * displays it: the traces-list prompts leg (D45).
 *
 * Same shape as the rail's `isContentCarrier` (`adapters.ts`), applied here in
 * SQL because this surface never loads the rows it excludes.
 */
export const NOT_CONTENT_CARRIER = `NOT ((prompt != '' OR completion != '') AND body = '')`;

/**
 * Free text, this surface's reach: the log **`body` only** (D51(e)). Terms are
 * whitespace-split by the shared `splitSearchTerms` and ANDed — the traces-list
 * contract's term rules (`../search-contract.md`) over a narrower reach, and
 * the same Unicode fold: `positionCaseInsensitiveUTF8` (D56/D58(iii)), so the
 * two surfaces never disagree about what case-insensitive means.
 *
 * Placeholder-count generation is D45-sanctioned: the skeleton grows one
 * `{qN:String}` per term and every VALUE stays a bound parameter — splicing a
 * value in would be interpolation (D11, absolute).
 */
function freeTextClauses(termCount: number): string {
  let sql = "";
  for (let i = 0; i < termCount; i++) {
    sql += `\n      AND positionCaseInsensitiveUTF8(body, {q${i}:String}) > 0`;
  }
  return sql;
}

const HOST = "resource_attributes['host.name']";
const HOST_PG = "coalesce(resource_attributes ->> 'host.name', '')";

/**
 * What a row shows apart from its time and its trace, as one short value. The
 * list computes it for the rows it keeps, and `ONE_LINE` for the rows at one
 * time, with the same expression. The body is last, so that a '|' in it is not
 * taken for the end of a name.
 */
const linePrint = (host: string) =>
  `lower(hex(MD5(concat(toString(severity_number), '|', severity_text, '|', service, '|', k8s_namespace, '|', k8s_pod, '|', ${host}, '|', body))))`;
const linePrintPg = (host: string) =>
  `md5(concat(severity_number, '|', severity_text, '|', service, '|', k8s_namespace, '|', k8s_pod, '|', ${host}, '|', body))`;

/**
 * The ORDER BY is TOTAL over what the cap sees, and has to be: `obstack.logs`
 * has no unique key, so under a bare `ORDER BY timestamp DESC` two rows sharing
 * a timestamp come back in physical order — not stable across a merge — and the
 * slice below would keep a different row each time with no new data (the same
 * hazard LOGS_SQL's tiebreak chain closes in `traces.ts`). It names everything a
 * row shows, so rows it cannot tell apart look the same, and it does not matter
 * which of them comes first.
 */
const WITHIN_INSTANT = "trace_id, k8s_pod, body, service, severity_number, severity_text, k8s_namespace";
const ROW_ORDER = `timestamp DESC, ${WITHIN_INSTANT}, host`;

/** The end of a window that has one (`LogFilter.span`), as one more clause. */
const UNTIL = `
      AND timestamp < fromUnixTimestamp64Milli({until_ms:Int64})`;
const UNTIL_PG = `
      AND timestamp < {until_ms:Int64} * 1000000`;

/**
 * The stored lines an id can mean (`parseLogLineId`). Time, workspace and trace are
 * the start of ClickHouse's sorting key, and time and workspace are Postgres's
 * index, so both go straight to the lines of one nanosecond. The content-carrier
 * rule is the list's: what it does not render cannot be named either.
 */
const ONE_LINE = `workspace_id = {workspace_id:String}
  AND timestamp = fromUnixTimestamp64Nano({at_ns:Int64})
  AND trace_id = {trace_id:String}
  AND ${NOT_CONTENT_CARRIER}
  AND ${linePrint(HOST)} = {print:String}`;
const ONE_LINE_PG = `workspace_id = {workspace_id:String}
  AND timestamp = {at_ns:Int64}
  AND trace_id = {trace_id:String}
  AND ${NOT_CONTENT_CARRIER}
  AND ${linePrintPg(HOST_PG)} = {print:String}`;

/**
 * From one line on in `ROW_ORDER`, as one more clause. The time stands alone at the
 * front, because by it both stores pass over what is newer without reading it. The
 * rest decides within that nanosecond, where a sender can have written more lines
 * than fit on a page. The text of the line is not in its id, so it is taken from
 * the stored line; without one, the list goes on after that nanosecond.
 *
 * It starts at the line and not after it, because others can look the same.
 */
const FROM_LINE = `
      AND timestamp <= fromUnixTimestamp64Nano({at_ns:Int64})
      AND (timestamp < fromUnixTimestamp64Nano({at_ns:Int64})
        OR (${WITHIN_INSTANT}, ${HOST}) >= (SELECT ${WITHIN_INSTANT}, ${HOST} FROM obstack.logs WHERE ${ONE_LINE} LIMIT 1))`;
const FROM_LINE_PG = `
      AND timestamp <= {at_ns:Int64}
      AND (timestamp < {at_ns:Int64}
        OR (${WITHIN_INSTANT}, ${HOST_PG}) >= (SELECT ${WITHIN_INSTANT}, ${HOST_PG} FROM telemetry.logs WHERE ${ONE_LINE_PG} LIMIT 1))`;

/**
 * Of the lines that look the same, `seen` are on the page already. They come first,
 * so an offset leaves them out, and nothing but them: it counts those that `lines`,
 * the filtered window, really has.
 */
const skipSeen = (lines: string) =>
  ` OFFSET (WITH ${SEVERITY_RANK} AS severity_rank SELECT least(count(), {seen:UInt32})${lines} AND ${ONE_LINE})`;
const skipSeenPg = (lines: string) => ` OFFSET (SELECT least(count(*), {seen:UInt32})${lines} AND ${ONE_LINE_PG})`;

/**
 * The window read. `severity_rank` is referenced by name in the WHERE clause —
 * ClickHouse substitutes the alias, which is what keeps the filter and the
 * label a single expression. The print is taken outside the LIMIT, so it costs
 * the rows that are kept and not the window.
 *
 * In three parts, because `countLogLines` counts with the second. The alert
 * evaluator counts by the same rule in Go (`logLinesSQL`, services/ingest/internal/
 * alerting/eval_log.go); `log-rule.parity.test.ts` and one fixture hold the two
 * together.
 */
const logRowsSql = (termCount: number, span: boolean, older = false): [string, string, string] => [`
SELECT
    toString(toUnixTimestamp64Nano(timestamp)) AS at_ns,
    trace_id,
    severity_rank,
    ${LINE_START_SQL},
    service,
    k8s_namespace,
    k8s_pod,
    host,
    ${linePrint("host")} AS print
FROM (
    SELECT timestamp, trace_id, severity_number, severity_text, body, service, k8s_namespace, k8s_pod,
        ${HOST} AS host,
        ${SEVERITY_RANK} AS severity_rank`,
`
    FROM obstack.logs
    WHERE workspace_id = {workspace_id:String}
      AND timestamp >= fromUnixTimestamp64Milli({since_ms:Int64})${span ? UNTIL : ""}${older ? FROM_LINE : ""}
      AND ${NOT_CONTENT_CARRIER}
      AND severity_rank >= {min_rank:UInt8}
      AND ({service:String} = '' OR service = {service:String})
      AND ({namespace:String} = '' OR k8s_namespace = {namespace:String})
      AND ({pod:String} = '' OR k8s_pod = {pod:String})
      AND ({host:String} = '' OR resource_attributes['host.name'] = {host:String})
      AND ({on_trace_only:UInt8} = 0 OR trace_id != '')${freeTextClauses(termCount)}`,
`
    ORDER BY ${ROW_ORDER}
    LIMIT {fetch_limit:UInt32}${older ? skipSeen(logRowsSql(termCount, span)[1]) : ""}
)
ORDER BY ${ROW_ORDER}`];

const logRowsSqlPg = (termCount: number, span: boolean, older = false): [string, string, string] => [`
SELECT
    timestamp::text AS at_ns,
    trace_id,
    severity_rank,
    ${LINE_START_SQL_PG},
    service,
    k8s_namespace,
    k8s_pod,
    host,
    ${linePrintPg("host")} AS print
FROM (
    SELECT timestamp, trace_id, severity_number, severity_text, body, service, k8s_namespace, k8s_pod,
        ${HOST_PG} AS host,
        ${SEVERITY_RANK_PG} AS severity_rank`,
`
    FROM telemetry.logs
    WHERE workspace_id = {workspace_id:String}
      AND timestamp >= {since_ms:Int64} * 1000000${span ? UNTIL_PG : ""}${older ? FROM_LINE_PG : ""}
      AND ${NOT_CONTENT_CARRIER}
      AND ${SEVERITY_RANK_PG} >= {min_rank:UInt8}
      AND ({service:String} = '' OR service = {service:String})
      AND ({namespace:String} = '' OR k8s_namespace = {namespace:String})
      AND ({pod:String} = '' OR k8s_pod = {pod:String})
      AND ({host:String} = '' OR resource_attributes ->> 'host.name' = {host:String})
      AND ({on_trace_only:UInt8} = 0 OR trace_id != '')${Array.from(
        { length: termCount },
        (_, i) => `\n      AND body ILIKE telemetry.containing({q${i}:String})`,
      ).join("")}`,
`
    ORDER BY ${ROW_ORDER}
    LIMIT {fetch_limit:UInt32}${older ? skipSeenPg(logRowsSqlPg(termCount, span)[1]) : ""}
) kept
ORDER BY ${ROW_ORDER}`];

/**
 * The namespace, service and pod filters' options, drawn from the data (D13 — the
 * mock `podOptions` list was the surface's option source until this task, so in live
 * mode it offered pods that do not exist). Deliberately narrowed by the WINDOW
 * and the carrier rule only, not by the other filters: an option list that shrank
 * to the pod already selected would be a control that eats itself. A name with no
 * renderable row in the window is not offered. `logOptions` takes out the services
 * and pods of other namespaces and servers, which eats nothing: those all stay.
 *
 * One read for the three lists, because each would go over the same window. The
 * servers have one of their own (`readServers`).
 */
const optionsSql = (columns: string) => `
SELECT DISTINCT ${columns}
FROM obstack.logs
WHERE workspace_id = {workspace_id:String}
  AND timestamp >= fromUnixTimestamp64Milli({since_ms:Int64})
  AND ${NOT_CONTENT_CARRIER}`;

const optionsSqlPg = (columns: string) => `
SELECT DISTINCT ${columns}
FROM telemetry.logs
WHERE workspace_id = {workspace_id:String}
  AND timestamp >= {since_ms:Int64} * 1000000
  AND ${NOT_CONTENT_CARRIER}`;

const OPTION_COLUMNS = "k8s_namespace, service, k8s_pod";

/**
 * How long the lines wait for the options, in seconds. The newest lines are found at
 * once, but the names are in every line of the window: with 30 days of them that is a
 * second or many, where the lines take a few milliseconds.
 */
const OPTIONS_TIMEOUT_S = 1;

interface OptionRow {
  k8s_namespace: string;
  service: string;
  k8s_pod: string;
}

type ServerRow = OptionRow & { host: string };

/** How long listing the servers may take, in seconds, from when it starts. */
const SERVERS_TIMEOUT_S = 5;
const servers = new Kept<ServerRow[] | null>(60_000);

/**
 * Who wrote a line in the window, with the server it came from. Null when that took
 * too long.
 *
 * The server is an attribute without an index. On Postgres its cost depends on how
 * large the attributes are: short ones are in the line, and 3 million lines take
 * 1.2 s. Over 2 kB they are kept apart from it, and a day of 1.6 million such lines
 * takes half a minute, where the other lists take less than a second. So this is a
 * read of its own, which nothing waits for, and it starts when the lines are there,
 * so that it does not slow them down either.
 *
 * The other filters do not change the answer. It is kept for a minute, and a filter
 * change takes it from there or joins the read that is under way. Nothing is kept
 * for a scope that does not say whose it is.
 */
function readServers(ch: ScopedClickHouse, filter: LogFilter, params: Record<string, unknown>) {
  const until = filter.span !== undefined;
  const read = () =>
    inTurn(dayReads, DAY_READ_WAIT_MS, () =>
      ch.queryRows<ServerRow>(
        forStore(
          optionsSql(`${OPTION_COLUMNS}, resource_attributes['host.name'] AS host`) + (until ? UNTIL : ""),
          optionsSqlPg(`${OPTION_COLUMNS}, coalesce(resource_attributes ->> 'host.name', '') AS host`) + (until ? UNTIL_PG : ""),
        ),
        { since_ms: params.since_ms, until_ms: params.until_ms },
        SERVERS_TIMEOUT_S,
      ),
    ).catch((error: unknown) => {
      if (!(error instanceof ReadTimeout)) console.error("[logs] the servers could not be listed", error);
      return null;
    });
  if (!ch.workspaceId) return { read: read(), answer: undefined };
  return servers.get(JSON.stringify([ch.workspaceId, filter.span ?? filter.rangeMs ?? DEFAULT_LOG_RANGE_MS]), read);
}

interface LogSearchRow {
  at_ns: string;
  trace_id: string;
  severity_rank: number;
  start: string;
  service: string;
  k8s_namespace: string;
  k8s_pod: string;
  host: string;
  print: string;
}

/**
 * `obstack.logs` has no unique key, so the id is made of what finds the line
 * again: its exact time, its trace and its print. Rows that agree on all three
 * are told apart by a count: the store cannot say which of them is which, but the
 * page has a key for each, and `queryOlderLogs` knows how many are on it. After a
 * line, the count goes on from there.
 */
function toLogLines(rows: LogSearchRow[], after?: LogLineKey): LogLine[] {
  const copies = new Map<string, number>();
  if (after) copies.set(`${after.atNs}-${after.traceId}-${after.print}`, after.copy + 1);
  return rows.map((row) => {
    const key = `${row.at_ns}-${row.trace_id}-${row.print}`;
    const copy = copies.get(key) ?? 0;
    copies.set(key, copy + 1);
    return {
      id: `${key}-${copy}`,
      ts: Number(BigInt(row.at_ns) / NS_PER_MS),
      severity: SEVERITY_ORDER[row.severity_rank],
      body: lineStart(row.start),
      service: row.service,
      namespace: row.k8s_namespace,
      pod: row.k8s_pod,
      host: row.host,
      traceId: row.trace_id || undefined,
    };
  });
}

/**
 * The one place the cap is applied: the slice and the truncation flag come from
 * the same length check over a cap+1 fetch, so they can never drift (E3). Both
 * modes go through it — mock hands in every matching row, live hands in at most
 * `LOG_SEARCH_CAP + 1`.
 */
export function capLogRows(fetched: LogLine[]): { logs: LogLine[]; truncated: boolean } {
  return {
    logs: fetched.slice(0, LOG_SEARCH_CAP),
    truncated: fetched.length > LOG_SEARCH_CAP,
  };
}

/** A filter's option list: each name once, in order, without the empty one. */
export function optionNames(names: string[]): string[] {
  return [...new Set(names)].filter((name) => name !== "").sort();
}

/**
 * The filters' option lists, out of where the lines of a window come from. In a pod
 * `host.name` is often the pod's own name, which the pod filter has, so that one is
 * no server.
 */
export function logOptions(
  from: Pick<LogLine, "namespace" | "service" | "pod" | "host">[],
  { namespace, host }: Pick<LogFilter, "namespace" | "host">,
): LogServers {
  const chosen = from.filter((line) => (!namespace || line.namespace === namespace) && (!host || line.host === host));
  return {
    namespaces: optionNames(from.map((line) => line.namespace)),
    hosts: optionNames(from.filter((line) => line.host !== line.pod).map((line) => line.host)),
    services: optionNames(chosen.map((line) => line.service)),
    pods: optionNames(chosen.map((line) => line.pod)),
  };
}

/** What `logRowsSql` binds for a filter, and the clock its window is measured from. */
function searchParams(filter: LogFilter, nowMs = Date.now()) {
  const terms = splitSearchTerms(filter.q ?? "");
  const sinceMs = filter.span?.fromMs ?? nowMs - (filter.rangeMs ?? DEFAULT_LOG_RANGE_MS);
  const params: Record<string, unknown> = {
    since_ms: sinceMs,
    until_ms: filter.span?.toMs ?? 0,
    min_rank: SEVERITY_ORDER.indexOf(filter.minSeverity ?? DEFAULT_LOG_SEVERITY),
    service: filter.service ?? "",
    namespace: filter.namespace ?? "",
    pod: filter.pod ?? "",
    host: filter.host ?? "",
    on_trace_only: filter.onTraceOnly ? 1 : 0,
    fetch_limit: LOG_SEARCH_CAP + 1,
  };
  terms.forEach((term, i) => {
    params[`q${i}`] = term;
  });
  return { params, nowMs, terms: terms.length, span: filter.span !== undefined };
}

/**
 * One `/app/logs` request: the capped window and its filter options, over one
 * reference clock sampled here and bound into both reads (D50) — two `now()`
 * evaluations could disagree and offer a pod the row window no longer covers.
 *
 * Both reads run through the ONE scope handed in (D113), so the window and its
 * option list can no more disagree about the workspace than about the clock.
 *
 * The servers are not waited for (`readServers`): this answers with them, or with
 * the promise of them.
 */
export async function queryLogSearch(
  ch: ScopedClickHouse,
  filter: LogFilter,
): Promise<LogSearchResult> {
  const { params, nowMs, terms, span } = searchParams(filter);
  const [rows, options] = await Promise.all([
    ch.queryRows<LogSearchRow>(forStore(logRowsSql(terms, span).join(""), logRowsSqlPg(terms, span).join("")), params),
    unlessLate(
      ch.queryRows<OptionRow>(
        forStore(optionsSql(OPTION_COLUMNS) + (span ? UNTIL : ""), optionsSqlPg(OPTION_COLUMNS) + (span ? UNTIL_PG : "")),
        { since_ms: params.since_ms, until_ms: params.until_ms },
        OPTIONS_TIMEOUT_S,
      ),
    ),
  ]);
  const found = capLogRows(toLogLines(rows));
  const { answer, read } = readServers(ch, filter, params);
  const { namespaces, services, pods } = logOptions(options?.map((row) => toSource({ ...row, host: "" })) ?? found.logs, {
    namespace: filter.namespace,
  });
  const toServers = (all: ServerRow[] | null) => all && logOptions(all.map(toSource), filter);
  return {
    ...found,
    namespaces,
    services,
    pods,
    ...(options ? {} : { namesCut: true as const }),
    ...(answer ? { servers: toServers(answer.value) } : { late: read.then(toServers) }),
    nowMs,
  };
}

/** The next lines of a list, and whether more match after them. */
export type OlderLogs = Pick<LogSearchResult, "logs" | "truncated" | "nowMs">;

/**
 * The lines that come after one of the list, or undefined for an id that is none.
 * `nowMs` is the clock of the list's first read: with it the window stays where it
 * was, however long somebody reads.
 *
 * Only the lines: the filters' options are those of the window, and the page has them.
 */
export async function queryOlderLogs(
  ch: ScopedClickHouse,
  filter: LogFilter,
  after: string,
  nowMs: number,
): Promise<OlderLogs | undefined> {
  const line = parseLogLineId(after);
  if (!line) return undefined;
  const { params, terms, span } = searchParams(filter, nowMs);
  const rows = await ch.queryRows<LogSearchRow>(
    forStore(logRowsSql(terms, span, true).join(""), logRowsSqlPg(terms, span, true).join("")),
    { ...params, at_ns: line.atNs, trace_id: line.traceId, print: line.print, seen: line.copy + 1 },
  );
  return { ...capLogRows(toLogLines(rows, line)), nowMs };
}

const toSource = (row: ServerRow) => ({ namespace: row.k8s_namespace, service: row.service, pod: row.k8s_pod, host: row.host });

/**
 * The newest lines that match, for a page that shows a few of them beside other
 * things: no option lists, and `ReadTimeout` past `timeoutSeconds`.
 */
export async function queryNewestLines(
  ch: ScopedClickHouse,
  filter: LogFilter,
  limit: number,
  timeoutSeconds: number,
): Promise<LogLine[]> {
  const { params, terms, span } = searchParams(filter);
  const rows = await ch.queryRows<LogSearchRow>(
    forStore(logRowsSql(terms, span).join(""), logRowsSqlPg(terms, span).join("")),
    { ...params, fetch_limit: limit },
    timeoutSeconds,
  );
  return toLogLines(rows);
}

// ---- which servers have lines -----------------------------------------------

/**
 * How many of the newest lines are looked at. A host's name is an attribute
 * without an index, so without a bound a busy workspace would have every line of
 * the window read to draw one link.
 */
const HOST_LOG_SCAN = 20_000;

const HOSTS_WITH_LOGS_SQL = `
SELECT DISTINCT host, service
FROM (
    SELECT resource_attributes['host.name'] AS host, service
    FROM obstack.logs
    WHERE workspace_id = {workspace_id:String}
      AND timestamp >= fromUnixTimestamp64Milli({since_ms:Int64})
      AND ${NOT_CONTENT_CARRIER}
    ORDER BY timestamp DESC
    LIMIT {scan:UInt32}
)
WHERE host IN {hosts:Array(String)}`;

const HOSTS_WITH_LOGS_SQL_PG = `
SELECT DISTINCT host, service
FROM (
    SELECT resource_attributes ->> 'host.name' AS host, service
    FROM telemetry.logs
    WHERE workspace_id = {workspace_id:String}
      AND timestamp >= {since_ms:Int64} * 1000000
      AND ${NOT_CONTENT_CARRIER}
    ORDER BY timestamp DESC
    LIMIT {scan:UInt32}
) AS newest
WHERE host = ANY ({hosts:Array(String)})`;

/** Those of these hosts whose lines the logs page would show, in its usual window, and the services that wrote them. */
export async function queryHostsWithLogs(ch: ScopedClickHouse, hosts: string[]): Promise<Map<string, Set<string>>> {
  const rows = await ch.queryRows<{ host: string; service: string }>(forStore(HOSTS_WITH_LOGS_SQL, HOSTS_WITH_LOGS_SQL_PG), {
    since_ms: Date.now() - DEFAULT_LOG_RANGE_MS,
    scan: HOST_LOG_SCAN,
    hosts,
  });
  const services = new Map<string, Set<string>>();
  for (const { host, service } of rows) services.set(host, (services.get(host) ?? new Set()).add(service));
  return services;
}

// ---- one line ---------------------------------------------------------------

/** One stored line, whole. */
export interface LogLineDetail {
  /** nanoseconds since the epoch, as text: a number cannot hold them */
  atNs: string;
  severity: Severity;
  body: string;
  service: string;
  namespace: string;
  pod: string;
  container: string;
  traceId?: string;
  spanId?: string;
  attributes: Record<string, string>;
  resourceAttributes: Record<string, string>;
}

/**
 * What an id finds. Nearly always one line. A sender can write the same thing
 * twice in one instant, or send a batch twice, and then every stored line that
 * fits is here: those that differ (in their attributes, say) one by one, equal
 * ones once with their number.
 */
export interface LogLineMatches {
  lines: (LogLineDetail & { copies: number })[];
  /** how many stored lines fit; more than the copies add up to when there are too many to read */
  total: number;
}

/** How many of the lines that fit one id are read. */
export const LINE_MATCH_CAP = 20;

const LINE_SQL = `
SELECT
    trace_id,
    span_id,
    ${SEVERITY_RANK} AS severity_rank,
    body,
    service,
    k8s_namespace,
    k8s_pod,
    k8s_container,
    attributes,
    resource_attributes,
    count() OVER () AS total
FROM obstack.logs
WHERE ${ONE_LINE}
ORDER BY span_id, k8s_namespace, k8s_container
LIMIT {fetch_limit:UInt32}`;

const LINE_SQL_PG = `
SELECT
    trace_id,
    span_id,
    ${SEVERITY_RANK_PG} AS severity_rank,
    body,
    service,
    k8s_namespace,
    k8s_pod,
    k8s_container,
    attributes,
    resource_attributes,
    count(*) OVER () AS total
FROM telemetry.logs
WHERE ${ONE_LINE_PG}
ORDER BY span_id, k8s_namespace, k8s_container
LIMIT {fetch_limit:UInt32}`;

interface LogLineRow {
  trace_id: string;
  span_id: string;
  severity_rank: number;
  body: string;
  service: string;
  k8s_namespace: string;
  k8s_pod: string;
  k8s_container: string;
  attributes: Record<string, string>;
  resource_attributes: Record<string, string>;
  total: number | string;
}

/** jsonb and Map each keep their own key order, so neither is shown. */
function sorted(attributes: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(attributes).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * The details of the line an id names, or undefined when this scope holds no
 * such line. A malformed id, a line that has expired and a line of another
 * workspace are the same answer, because the scope is part of the WHERE.
 */
export async function queryLogLine(ch: ScopedClickHouse, id: string): Promise<LogLineMatches | undefined> {
  const key = parseLogLineId(id);
  if (!key) return undefined;
  const rows = await ch.queryRows<LogLineRow>(forStore(LINE_SQL, LINE_SQL_PG), {
    at_ns: key.atNs,
    trace_id: key.traceId,
    print: key.print,
    fetch_limit: LINE_MATCH_CAP,
  });
  if (rows.length === 0) return undefined;
  const lines = new Map<string, LogLineMatches["lines"][number]>();
  for (const row of rows) {
    const line: LogLineDetail = {
      atNs: key.atNs,
      severity: SEVERITY_ORDER[row.severity_rank],
      body: row.body,
      service: row.service,
      namespace: row.k8s_namespace,
      pod: row.k8s_pod,
      container: row.k8s_container,
      traceId: row.trace_id || undefined,
      spanId: row.span_id || undefined,
      attributes: sorted(row.attributes),
      resourceAttributes: sorted(row.resource_attributes),
    };
    const same = JSON.stringify(line);
    const seen = lines.get(same);
    if (seen) seen.copies++;
    else lines.set(same, { ...line, copies: 1 });
  }
  // The store orders by what it can compare; the attributes decide the rest.
  const distinct = [...lines].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, line]) => line);
  return { lines: distinct, total: Number(rows[0].total) };
}

// ---- how many ---------------------------------------------------------------

/** How long the alert form waits for a count: as long as the evaluator does (`logEvalTimeout`, eval_log.go). */
export const LOG_COUNT_TIMEOUT_S = 5;

/**
 * How many lines match, all of them: there is no cap on a count. It stops after
 * `LOG_COUNT_TIMEOUT_S` with a `ReadTimeout`, because a count that takes longer is
 * one that the rule would not get either.
 */
export async function countLogLines(ch: ScopedClickHouse, filter: LogFilter): Promise<number> {
  const { params, terms, span } = searchParams(filter);
  const [row] = await ch.queryRows<{ lines: number | string }>(
    forStore(
      `WITH ${SEVERITY_RANK} AS severity_rank SELECT count() AS lines${logRowsSql(terms, span)[1]}`,
      `SELECT count(*) AS lines${logRowsSqlPg(terms, span)[1]}`,
    ),
    params,
    LOG_COUNT_TIMEOUT_S,
  );
  return Number(row.lines);
}

/** The services that wrote a line in the last hour. */
export async function logServices(ch: ScopedClickHouse): Promise<string[]> {
  const rows = await ch.queryRows<{ service: string }>(
    forStore(optionsSql("service"), optionsSqlPg("service")),
    { since_ms: Date.now() - lookBackMs("1h") },
    LOG_COUNT_TIMEOUT_S,
  );
  return optionNames(rows.map((row) => row.service));
}
