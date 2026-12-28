import "server-only";
import { jobIntervalMs, validateAlertCondition, type AlertCondition, type MetricAlertCondition } from "@/lib/alert-types";
import { environmentKind, WORST_FIRST, type NamedKind } from "@/lib/environments";
import { RECENT_HOURS, WINDOW_HOURS } from "@/lib/issues-types";
import { sloBudget, validateSloIndicator, type SloIndicator, type SloWindow } from "@/lib/slo-types";
import type { ScopedClickHouse } from "@/server/clickhouse";
import type { WorkspaceData } from "@/server/data";
import type { QueryRows } from "@/server/postgres";
import { NORMALIZED_MESSAGE, NORMALIZED_MESSAGE_PG } from "@/server/queries/issues";
import { forStore } from "@/server/telemetry-store";
import { DAY_READ_WAIT_MS, dayReads, inTurn } from "@/server/turns";
import { isUsableName, readEnvironmentAnswers, servicesByEnvironment } from "./environments";
import { maskSecrets } from "./mask";
import { visible } from "./text";
import type { Problem } from "./types";

/** Whose problems, where they are read, and what time it is. Handed in, so that a test can bring its own. */
export interface FixContext {
  workspaceId: string;
  ch: ScopedClickHouse;
  query: QueryRows;
  data: WorkspaceData;
  nowMs: number;
}

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = WINDOW_HOURS * HOUR_MS;
/** A clock can be a little ahead of this one. A span from next week would count as "just now" for a week. */
const CLOCKS_DIFFER_MS = 10 * 60 * 1000;

/**
 * A run that a problem happened in, with the start of its span in nanoseconds, as text of 20
 * digits. A call and the call inside of it often begin in the same millisecond.
 */
export interface ProblemRun {
  traceId: string;
  startedNs: string;
}

/**
 * A problem with up to two of its runs: the newest, and one that every other problem of the
 * same runs names too. One failure that shows in three services is three problems. On a busy
 * service the newest run of each is a different one, so by the newest alone they would look
 * unrelated and open three requests.
 */
export interface SeenProblem extends Problem {
  runs: ProblemRun[];
}

/** Every problem of the last day. No rule is applied: what is worth a request is for `decide` to say. */
export async function readProblems(ctx: FixContext): Promise<SeenProblem[]> {
  const answers = await readEnvironmentAnswers(ctx.workspaceId, ctx.query);
  const [errors, alerts] = await Promise.all([readErrors(ctx, answers, { sinceMs: ctx.nowMs - DAY_MS }), readAlerts(ctx, answers)]);
  return [...errors, ...alerts];
}

/** For "Ask Horus to fix this" on the Issues page, whose rows do not tell environments apart: the one where it hurts most. */
export async function findProblem(ctx: FixContext, fingerprint: string): Promise<SeenProblem | null> {
  if (!/^[0-9a-f]{1,16}$/.test(fingerprint)) return null;
  const answers = await readEnvironmentAnswers(ctx.workspaceId, ctx.query);
  const found = await readErrors(ctx, answers, { sinceMs: ctx.nowMs - DAY_MS, fingerprint });
  return (
    found.sort(
      (a, b) =>
        WORST_FIRST.indexOf(a.environmentKind) - WORST_FIRST.indexOf(b.environmentKind) ||
        b.occurrences - a.occurrences ||
        b.lastSeenAt.getTime() - a.lastSeenAt.getTime() ||
        (a.key < b.key ? -1 : 1),
    )[0] ?? null
  );
}

// ----------------------------------------------------------------- errors

/**
 * The most groups of one environment, and in all. A developer's machine that fails in a
 * thousand ways must not push production out of the list.
 */
const PER_ENVIRONMENT = 100;
const MOST_GROUPS = 400;
const SAMPLE_LENGTH = 2000;

/**
 * The Issues page's groups, by its own four inputs and with its fingerprint, told apart by
 * environment as well. One pass over the error spans of the window, as there.
 *
 * `steady` is the run with the highest id among those of the last hour. Problems that share
 * their runs share that one, whichever of their spans arrived last.
 */
const errorsSql = (only: boolean) => `
SELECT
    lower(hex(cityHash64(service, layer_name, name, normalized)))        AS fingerprint,
    environment,
    service,
    name                                                                 AS span_name,
    toUInt32(count())                                                    AS occurrences,
    toUInt32(uniqExact(intDiv(toUInt32(toUnixTimestamp(start_time)), 3600))) AS hours_seen,
    toFloat64(toUnixTimestamp64Milli(min(start_time)))                   AS first_ms,
    toFloat64(toUnixTimestamp64Milli(max(start_time)))                   AS last_ms,
    max([toString(toUnixTimestamp64Nano(start_time)), trace_id, substringUTF8(status_message, 1, ${SAMPLE_LENGTH})]) AS newest,
    maxIf([trace_id, toString(toUnixTimestamp64Nano(start_time))], start_time >= fromUnixTimestamp64Milli({recent_ms:Int64})) AS steady
FROM (
    SELECT environment, service, toString(layer) AS layer_name, name, status_message, trace_id, start_time,${NORMALIZED_MESSAGE} AS normalized
    FROM obstack.spans
    WHERE workspace_id = {workspace_id:String}
      AND status_code = 'error'
      AND start_time >= fromUnixTimestamp64Milli({since_ms:Int64})
      AND start_time < fromUnixTimestamp64Milli({until_ms:Int64})
)
GROUP BY environment, service, layer_name, name, normalized
${only ? "HAVING fingerprint = {fingerprint:String}" : ""}
ORDER BY last_ms DESC, fingerprint, environment
LIMIT ${PER_ENVIRONMENT} BY environment
LIMIT ${MOST_GROUPS}`;

/** By the hour first, because counting the different hours of every group in one step means sorting every span. */
const errorsSqlPg = (only: boolean) => `
SELECT fingerprint, environment, service, span_name, occurrences, hours_seen,
       first_ns / 1000000 AS first_ms, last_ns / 1000000 AS last_ms, newest, steady
FROM (
    SELECT
        left(md5(jsonb_build_array(service, layer, name, normalized)::text), 16) COLLATE "C" AS fingerprint,
        environment,
        service,
        name                                                             AS span_name,
        sum(c)                                                           AS occurrences,
        count(*)                                                         AS hours_seen,
        min(first_ns)                                                    AS first_ns,
        max(last_ns)                                                     AS last_ns,
        max(newest)                                                      AS newest,
        coalesce(max(steady), '{}')                                      AS steady,
        row_number() OVER (PARTITION BY environment ORDER BY max(last_ns) DESC, service, name, normalized, layer) AS place
    FROM (
        SELECT
            environment, service, layer, name,${NORMALIZED_MESSAGE_PG}   AS normalized,
            start_time / 3600000000000                                   AS hour,
            count(*)::int                                                AS c,
            min(start_time)                                              AS first_ns,
            max(start_time)                                              AS last_ns,
            max(ARRAY[start_time::text, trace_id, left(status_message, ${SAMPLE_LENGTH})]) AS newest,
            max(ARRAY[trace_id, start_time::text]) FILTER (WHERE start_time >= {recent_ms:Int64} * 1000000) AS steady
        FROM telemetry.spans
        WHERE workspace_id = {workspace_id:String}
          AND status_code = 'error'
          AND start_time >= {since_ms:Int64} * 1000000
          AND start_time < {until_ms:Int64} * 1000000
        GROUP BY environment, service, layer, name, normalized, hour
    ) AS hourly
    GROUP BY environment, service, layer, name, normalized
) AS problems
WHERE ${only ? "fingerprint = {fingerprint:String}" : `place <= ${PER_ENVIRONMENT}`}
ORDER BY last_ns DESC, fingerprint, environment
LIMIT ${MOST_GROUPS}`;

interface ErrorRow {
  fingerprint: string;
  environment: string;
  service: string;
  span_name: string;
  occurrences: number;
  hours_seen: number;
  first_ms: number;
  last_ms: number;
  /** When, in which run, and what it said. */
  newest: string[];
  steady: string[];
}

async function readErrors(
  ctx: FixContext,
  answers: ReadonlyMap<string, NamedKind>,
  { sinceMs, fingerprint }: { sinceMs: number; fingerprint?: string },
): Promise<SeenProblem[]> {
  const only = fingerprint !== undefined;
  const rows = await inTurn(dayReads, DAY_READ_WAIT_MS, () =>
    ctx.ch.queryRows<ErrorRow>(forStore(errorsSql(only), errorsSqlPg(only)), {
      since_ms: Math.floor(sinceMs),
      until_ms: Math.floor(ctx.nowMs + CLOCKS_DIFFER_MS),
      recent_ms: Math.floor(ctx.nowMs - HOUR_MS),
      ...(only ? { fingerprint } : {}),
    }),
  );
  // A name that cannot be stored cannot be asked about.
  return rows.filter((row) => isUsableName(row.service) && isUsableName(row.environment)).map((row) => {
    const runs = [
      { traceId: row.newest[1] ?? "", startedNs: row.newest[0] ?? "" },
      { traceId: row.steady[0] ?? "", startedNs: row.steady[1] ?? "" },
    ]
      .filter(({ traceId }, i, all) => traceId !== "" && all.findIndex((run) => run.traceId === traceId) === i)
      .map(({ traceId, startedNs }) => ({ traceId, startedNs: startedNs.padStart(20, "0") }));
    const newest = runs.find(({ traceId }) => traceId === row.newest[1]);
    const firstSeenAt = new Date(Number(row.first_ms));
    return {
      key: errorKey(row.fingerprint, row.environment, row.service),
      source: "error",
      title: errorTitle(row.newest[2] ?? "", row.span_name),
      message: row.newest[2] ?? "",
      service: row.service,
      environment: row.environment,
      environmentKind: environmentKind(row.environment, answers),
      occurrences: Number(row.occurrences),
      // 24 hours touch 25 hours of the clock.
      hoursSeen: Math.min(Number(row.hours_seen), WINDOW_HOURS),
      firstSeenAt,
      lastSeenAt: new Date(Number(row.last_ms)),
      traceId: newest?.traceId ?? null,
      spanStartedAt: newest ? new Date(Number(newest.startedNs.slice(0, -6))) : null,
      isNew: firstSeenAt.getTime() >= ctx.nowMs - RECENT_HOURS * HOUR_MS,
      runs,
    };
  });
}

/** Where it is stands in the key, so that `stillHappening` can look there with nothing but the key. */
const errorKey = (fingerprint: string, environment: string, service: string) => `error:${fingerprint}:${JSON.stringify([environment, service])}`;

export function readErrorKey(key: string): { fingerprint: string; environment: string; service: string } | null {
  const parts = /^error:([0-9a-f]{1,16}):(\[.*\])$/.exec(key);
  if (!parts) return null;
  try {
    const place: unknown = JSON.parse(parts[2]);
    if (!Array.isArray(place) || place.length !== 2 || !place.every((name) => typeof name === "string")) return null;
    return { fingerprint: parts[1], environment: place[0], service: place[1] };
  } catch {
    return null;
  }
}

/**
 * The normalizer's rules (`queries/issues.ts`) once more, for the title alone. What groups with
 * what is decided there. The title has to be made here, from the message as it was sent: after
 * the store has put `<num>` in place of its digits, a key no longer looks like one.
 */
function errorTitle(message: string, spanName: string): string {
  const said = maskSecrets(visible(message))
    .replace(/'[^']*'|"[^"]*"/g, "<str>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\b[0-9a-f]{8,}\b|[0-9]+/gi, "<num>");
  return oneLine(said) || oneLine(maskSecrets(visible(spanName))) || "An error without a message";
}

/** One line of at most `max` whole characters. */
export function oneLine(text: string, max = 200): string {
  const line = text.replace(/\s+/g, " ").trim();
  // Half of an emoji is not a character. Twice the length is enough to cut from.
  const characters = [...line.slice(0, max * 2 + 2)];
  return characters.length <= max && line.length <= max * 2 ? line : `${characters.slice(0, max - 1).join("").trimEnd()}…`;
}

// ----------------------------------------------------------------- alerts

interface RuleRow {
  id: string;
  name: string;
  condition: unknown;
  since: Date;
}

interface SloProblemRow {
  id: string;
  name: string;
  indicator: unknown;
  target: string;
  since: Date;
  evaluated_at: Date | null;
}

/**
 * A rule that counts each server on its own moves `last_triggered_at` with every further one,
 * so the start is when the first that still fires began. A rule that cannot be checked at the
 * moment keeps its state, and that says nothing about now.
 */
const FIRING_RULES = `
SELECT r.id, r.name, r.condition, coalesce(g.since, r.last_triggered_at, r.updated_at) AS since
  FROM alert_rules r
  LEFT JOIN LATERAL (SELECT min(since) AS since FROM alert_rule_groups WHERE rule_id = r.id) g ON true
 WHERE r.workspace_id = $1 AND r.enabled AND r.state = 'firing' AND r.severity = 'critical' AND r.unchecked_since IS NULL
 ORDER BY r.id
 LIMIT 200`;

const BREACHED_SLOS = `
SELECT id, name, indicator, target, coalesce(last_transition_at, evaluated_at, updated_at) AS since, evaluated_at
  FROM slos
 WHERE workspace_id = $1 AND enabled AND status = 'breached'
 ORDER BY id
 LIMIT 200`;

/** Where a rule or a target looks: a service, all of them (null), or something that is no service. */
interface Scope {
  service: string | null;
  /** It counts traces or log lines, which come from services. A metric can come from anything. */
  ofServices: boolean;
  environment: string | null;
}

const ENVIRONMENT_KEYS = ["deployment.environment.name", "deployment.environment"];

/** What a stored condition says about where. Null for one that this version cannot read. */
function scopeOfRule(condition: AlertCondition): Scope {
  if (condition.source !== "metric") return { service: condition.service, ofServices: true, environment: null };
  const named = ENVIRONMENT_KEYS.map((key) => condition.filters[key]).find((value) => value);
  return { service: condition.filters["service.name"] || null, ofServices: false, environment: named ?? null };
}
const scopeOfSlo = ({ service }: SloIndicator): Scope => ({ service, ofServices: true, environment: null });

const notRead = <T>(what: string, otherwise: T) => (error: unknown): T => {
  console.error(`[fixes] ${what} could not be read:`, error);
  return otherwise;
};

async function readAlerts(ctx: FixContext, answers: ReadonlyMap<string, NamedKind>): Promise<SeenProblem[]> {
  const [rules, slos] = await Promise.all([ctx.query<RuleRow>(FIRING_RULES, [ctx.workspaceId]), ctx.query<SloProblemRow>(BREACHED_SLOS, [ctx.workspaceId])]);
  const found: { row: { id: string; name: string; since: Date }; scope: Scope; source: "rule" | "slo"; seenAt: Date }[] = [];
  for (const row of rules) {
    const read = validateAlertCondition(row.condition);
    if (read.ok) found.push({ row, scope: scopeOfRule(read.condition), source: "rule", seenAt: new Date(ctx.nowMs) });
  }
  // One after another, because each waits for its turn at the traces.
  for (const row of slos) {
    const read = validateSloIndicator(row.indicator);
    // One that is slow to read is looked at again next time, and must not hide everything else that is wrong.
    if (!read.ok || !(await isMissedNow(ctx, read.indicator, Number(row.target), ctx.nowMs - HOUR_MS).catch(notRead("a target", false)))) continue;
    found.push({ row, scope: scopeOfSlo(read.indicator), source: "slo", seenAt: row.evaluated_at ?? new Date(ctx.nowMs) });
  }
  // Most rules name no environment, and only then is a day of spans worth reading.
  const pairs = found.some(({ scope }) => !scope.environment && (scope.service || scope.ofServices)) ? await servicesByEnvironment(ctx.ch, ctx.nowMs - DAY_MS).catch(notRead("where the services run", null)) : [];

  return found.flatMap(({ row, scope, source, seenAt }) => {
    const service = scope.service ?? "";
    const environment = scope.environment ?? (pairs && onlyEnvironment(scope, pairs));
    if (environment === null || !isUsableName(service) || !isUsableName(environment)) return [];
    return [
      {
        key: `${source}:${row.id}`,
        source,
        title: oneLine(`${source === "rule" ? "Alert" : "Target missed"}: ${maskSecrets(visible(row.name))}`),
        service,
        environment,
        environmentKind: environmentKind(environment, answers),
        occurrences: 1,
        hoursSeen: 1,
        firstSeenAt: row.since,
        lastSeenAt: seenAt < row.since ? row.since : seenAt,
        traceId: null,
        spanStartedAt: null,
        isNew: true,
        runs: [],
      },
    ];
  });
}

/**
 * The environment that a service's spans of the last day name, if it is only one. For a rule
 * about all services every one of them has to name it: the one that names none could be the
 * one that fails. "" is "not known", and nothing here guesses.
 */
function onlyEnvironment({ service, ofServices }: Scope, pairs: { environment: string; service: string }[]): string {
  if (!service && !ofServices) return "";
  const its = new Set(pairs.filter((pair) => !service || pair.service === service).map((pair) => pair.environment));
  if (service) its.delete("");
  return its.size === 1 ? [...its][0] : "";
}

// ------------------------------------------------------------ after a merge

/** What was seen of a problem, and whether there was anything to see it in: a service that sends nothing has no errors. */
type Look = { problem: boolean; traffic: boolean };

/**
 * Whether a problem was there since `sinceMs`. Null when nobody can look: its rule or its target
 * was deleted or turned off, or cannot be checked at the moment.
 */
export async function stillHappening(ctx: FixContext, key: string, sinceMs: number): Promise<Look | null> {
  const error = readErrorKey(key);
  if (error) {
    const { fingerprint, environment, service } = error;
    const found = await readErrors(ctx, new Map(), { sinceMs, fingerprint });
    if (found.some((problem) => problem.key === key)) return { problem: true, traffic: true };
    return { problem: false, traffic: await anySpansIn(ctx, environment, service, sinceMs) };
  }
  const id = key.slice(key.indexOf(":") + 1);
  if (key.startsWith("rule:")) return lookAtRule(ctx, id, sinceMs);
  if (key.startsWith("slo:")) return lookAtSlo(ctx, id, sinceMs);
  return null;
}

async function lookAtRule(ctx: FixContext, id: string, sinceMs: number): Promise<Look | null> {
  const [row] = await ctx.query<{ state: string; condition: unknown; last_run_at: Date | null }>(
    `SELECT state, condition, last_run_at FROM alert_rules WHERE workspace_id = $1 AND id = $2 AND enabled AND unchecked_since IS NULL`,
    [ctx.workspaceId, id],
  );
  if (!row) return null;
  const read = validateAlertCondition(row.condition);
  if (read.ok && read.condition.source === "job") {
    // A job of every night says nothing by day: before its next run is due, there is nothing to see it in.
    const ran = row.last_run_at !== null && row.last_run_at.getTime() >= sinceMs;
    const due = ctx.nowMs - sinceMs >= jobIntervalMs(read.condition.every);
    return { problem: row.state === "firing" && due, traffic: ran || due };
  }
  if (row.state === "firing") return { problem: true, traffic: true };
  if (!read.ok) return null;
  const { condition } = read;
  // A rule keeps its state while its data is missing, so "ok" alone does not say that anybody looked.
  const traffic =
    condition.source === "metric"
      ? await anyMetric(ctx, condition, sinceMs)
      : (await anySpans(ctx, condition.service, sinceMs)) || (condition.source === "log" && (await anyLogs(ctx, condition.service, sinceMs)));
  return { problem: false, traffic };
}

async function lookAtSlo(ctx: FixContext, id: string, sinceMs: number): Promise<Look | null> {
  const [row] = await ctx.query<{ status: string; indicator: unknown; target: string }>(
    `SELECT status, indicator, target FROM slos WHERE workspace_id = $1 AND id = $2 AND enabled`,
    [ctx.workspaceId, id],
  );
  const read = validateSloIndicator(row?.indicator);
  if (!row || !read.ok) return null;
  const { good, total } = await countTraces(ctx, read.indicator, sinceMs);
  return { problem: row.status === "breached" && isMissed(good, total, Number(row.target)), traffic: total > 0 };
}

/**
 * A target over 30 days stays missed for days after the cause is gone, because the bad traces
 * are still in the window. So the traces since then have to miss it as well.
 */
async function isMissedNow(ctx: FixContext, indicator: SloIndicator, target: number, sinceMs: number): Promise<boolean> {
  const { good, total } = await countTraces(ctx, indicator, sinceMs);
  return isMissed(good, total, target);
}
const isMissed = (good: number, total: number, target: number) => sloBudget(good, total, target).status === "breached";

/** The counts a target is measured by (`eval_slo.go`), from another moment on. */
async function countTraces(ctx: FixContext, indicator: SloIndicator, sinceMs: number): Promise<{ good: number; total: number }> {
  const { service } = indicator;
  const latency = indicator.kind === "latency";
  const rows = await inTurn(dayReads, DAY_READ_WAIT_MS, () =>
    ctx.ch.queryRows<{ good: number; total: number }>(
      forStore(
        `
SELECT toFloat64(${latency ? "countIf(duration_ms <= {threshold_ms:Float64})" : "countIf(error_spans = 0)"}) AS good, toFloat64(count()) AS total
FROM (
    SELECT sum(error_count) AS error_spans,
           (toUnixTimestamp64Nano(max(max_end)) - toUnixTimestamp64Nano(min(min_start))) / 1e6 AS duration_ms
    FROM obstack.trace_summaries
    WHERE workspace_id = {workspace_id:String}
      AND max_seen_date >= toDate(fromUnixTimestamp64Milli({since_ms:Int64}, 'UTC'))
    GROUP BY workspace_id, trace_id
    HAVING min(min_start) >= fromUnixTimestamp64Milli({since_ms:Int64})${service === null ? "" : " AND has(groupUniqArrayArray(services), {service:String})"}
)`,
        `
SELECT count(*) FILTER (WHERE ${latency ? "(max_end - min_start)::float8 / 1e6 <= {threshold_ms:Float64}" : "error_count = 0"}) AS good, count(*) AS total
  FROM telemetry.trace_summaries
 WHERE workspace_id = {workspace_id:String}
   AND min_start >= {since_ms:Int64} * 1000000${service === null ? "" : " AND {service:String} = ANY (services)"}`,
      ),
      { since_ms: Math.floor(sinceMs), ...(service === null ? {} : { service }), ...(latency ? { threshold_ms: indicator.thresholdMs } : {}) },
    ),
  );
  return { good: Number(rows[0]?.good ?? 0), total: Number(rows[0]?.total ?? 0) };
}

interface Rows {
  /** Without its schema, which has another name in each store. */
  table: "spans" | "logs" | "metric_series";
  time: string;
  where: string[];
  params: Record<string, string>;
}

/** Whether anything is there, which costs less than how much. */
async function anyRow(ctx: FixContext, sinceMs: number, { table, time, where, params }: Rows): Promise<boolean> {
  const rows = await inTurn(dayReads, DAY_READ_WAIT_MS, () =>
    ctx.ch.queryRows<{ one: number }>(
      `
SELECT 1 AS one
FROM ${forStore("obstack", "telemetry")}.${table}
WHERE ${[
        "workspace_id = {workspace_id:String}",
        `${time} >= ${forStore("fromUnixTimestamp64Milli({since_ms:Int64})", "{since_ms:Int64} * 1000000")}`,
        ...where,
      ].join("\n  AND ")}
LIMIT 1`,
      { since_ms: Math.floor(sinceMs), ...params },
    ),
  );
  return rows.length > 0;
}

const ofService = (service: string | null): Pick<Rows, "where" | "params"> => (service === null ? { where: [], params: {} } : { where: ["service = {service:String}"], params: { service } });
const anySpans = (ctx: FixContext, service: string | null, sinceMs: number) => anyRow(ctx, sinceMs, { table: "spans", time: "start_time", ...ofService(service) });
const anyLogs = (ctx: FixContext, service: string | null, sinceMs: number) => anyRow(ctx, sinceMs, { table: "logs", time: "timestamp", ...ofService(service) });
const anySpansIn = (ctx: FixContext, environment: string, service: string, sinceMs: number) =>
  anyRow(ctx, sinceMs, { table: "spans", time: "start_time", where: ["service = {service:String}", "environment = {environment:String}"], params: { service, environment } });

/** Whether the series that a metric rule reads still arrive. */
function anyMetric(ctx: FixContext, { metric, type, filters }: MetricAlertCondition, sinceMs: number): Promise<boolean> {
  const labels = Object.entries(filters);
  return anyRow(ctx, sinceMs, {
    table: "metric_series",
    time: "last_seen",
    where: [
      "name = {metric:String}",
      `${forStore("toString(type)", "type::text")} = {type:String}`,
      // A label's name is the customer's text, so it is a parameter as well.
      ...labels.map((_, i) => `${forStore(`attributes[{label_${i}:String}]`, `coalesce(attributes ->> {label_${i}:String}, '')`)} = {value_${i}:String}`),
    ],
    params: { metric, type, ...Object.fromEntries(labels.flatMap(([label, value], i) => [[`label_${i}`, label], [`value_${i}`, value]])) },
  });
}

// --------------------------------------------------------------- for evidence

/**
 * The errors of the service that an alert is about, the most frequent first. Where the alert
 * names no environment, or no service, they are of all that it could be about. A developer's
 * machine is not among those.
 */
export async function readServiceErrors(ctx: FixContext, { service, environment, environmentKind: kind }: Pick<Problem, "service" | "environment" | "environmentKind">): Promise<SeenProblem[]> {
  const answers = await readEnvironmentAnswers(ctx.workspaceId, ctx.query);
  const errors = await readErrors(ctx, answers, { sinceMs: ctx.nowMs - DAY_MS });
  return errors
    .filter((error) => (!service || error.service === service) && (environment ? error.environment === environment : error.environmentKind !== "development" || kind === "development"))
    .sort((a, b) => b.occurrences - a.occurrences || b.lastSeenAt.getTime() - a.lastSeenAt.getTime() || (a.key < b.key ? -1 : 1));
}

/** What a rule or a target watches, for `evidence.ts`. Null when it is gone or cannot be read. */
export type Watched =
  | { source: "rule"; condition: AlertCondition; service: string | null }
  | { source: "slo"; indicator: SloIndicator; target: number; window: SloWindow; service: string | null };

export async function readWatched(ctx: FixContext, key: string): Promise<Watched | null> {
  const id = key.slice(key.indexOf(":") + 1);
  if (key.startsWith("rule:")) {
    const [row] = await ctx.query<{ condition: unknown }>(`SELECT condition FROM alert_rules WHERE workspace_id = $1 AND id = $2`, [ctx.workspaceId, id]);
    const read = validateAlertCondition(row?.condition);
    return read.ok ? { source: "rule", condition: read.condition, service: scopeOfRule(read.condition).service } : null;
  }
  const [row] = await ctx.query<{ indicator: unknown; target: string; eval_window: SloWindow }>(
    `SELECT indicator, target, eval_window FROM slos WHERE workspace_id = $1 AND id = $2`,
    [ctx.workspaceId, id],
  );
  const read = validateSloIndicator(row?.indicator);
  return row && read.ok ? { source: "slo", indicator: read.indicator, target: Number(row.target), window: row.eval_window, service: read.indicator.service } : null;
}
