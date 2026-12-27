import "server-only";
import {
  COSTS_GROUP_CAP,
  COSTS_RANGES,
  DEFAULT_COSTS_ATTRIBUTE,
  DEFAULT_COSTS_RANGE,
  type CostsByAttribute,
  type CostsPoint,
  type CostsRange,
  type CostsReport,
  type CostsTotals,
  type TracesCost,
} from "@/lib/costs-types";
import { SESSION_ID } from "@/lib/sessions-types";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { SESSION, SESSION_IS_OTHER, SESSION_IS_OTHER_PG, SESSION_PG, sessionIdAttribute } from "@/server/queries/session-id";
import { USER_ID, USER_ID_IS_OLDER, USER_ID_IS_OLDER_PG, USER_ID_PG, userIdAttribute } from "@/server/queries/user-id";
import { forStore } from "@/server/telemetry-store";
import { TOKENS_MISSING, TOKENS_MISSING_PG } from "@/server/token-counts";

/**
 * Trace-derived LLM unit economics (D460/D461). Every statement here adds up
 * `spans` WHERE `layer = 'llm'` — the layer ingest computes at write time (D8)
 * — because that is the only place a per-model or per-service cost exists at
 * all: `trace_summaries` carries `total_cost_usd` with no model and no service
 * dimension (D395's table split). The split by an attribute reads the other spans
 * too: a user is named on the span of the request, not on the model call.
 *
 * Cost is priced at INGEST (`services/ingest/internal/pricing`), so a model
 * with no price row lands in `cost_usd` as 0, and so does a call that was
 * genuinely free. Only ingest can tell them apart, and it marks the free one
 * (`callKind` below). A call whose sender did not report its tokens is a 0 too, or
 * the price of the one count it did report. Naming the calls without a known
 * cost is this module's job, not the page's: every grouped read counts them by
 * reason, and their models get a list of their own (D461) — most have cost 0 and
 * would fall straight out of a top-10 ranked by spend.
 */

/** Response model when the provider named one, else what was asked for (`adapters.ts:167`). */
const MODEL = "if(gen_ai_response_model != '', gen_ai_response_model, gen_ai_request_model)";

/**
 * What `cost_usd` says about a call. One text, used by every statement that
 * counts or lists calls without a known cost, so the page's numbers and the
 * list's cannot drift apart.
 *
 * `uncounted`: a token count is missing, so the cost is 0 or a part.
 * `free`: the price is known and is 0 — a `:free` model, an answer from a
 * gateway's cache, a self-hosted model a workspace priced at 0. Ingest writes
 * this attribute and drops a sender's (`attrCostFree`, mapping.go).
 * `unpriced`: ingest's no-price-row sentinel (`pricing.go` Cost) — tokens moved,
 * nothing was charged, and nothing says that this is the price. A call without
 * the mark stays unpriced: that is the side to be wrong on.
 *
 * The attributes are the slow part of a row. Only a call with a 0 in it needs
 * them, and no call needs them twice.
 */
const callKind = (missing: string, free: string) => `CASE
          WHEN ${missing} THEN 'uncounted'
          WHEN cost_usd > 0 OR input_tokens + output_tokens = 0 THEN 'known'
          WHEN ${free} THEN 'free'
          ELSE 'unpriced'
        END`;
export const KIND = callKind(TOKENS_MISSING, "mapContains(attributes, 'obstack.cost.free')");
export const KIND_PG = callKind(TOKENS_MISSING_PG, "attributes ? 'obstack.cost.free'");

/**
 * The scope predicate every statement carries, plus the layer fence. `spans` is
 * `PARTITION BY toDate(start_time)`, so the window bound prunes partitions on
 * its own — no `max_seen_date` pre-filter to add, unlike the summaries reads.
 */
const LLM_IN_WINDOW = `
    WHERE workspace_id = {workspace_id:String}
      AND layer = 'llm'
      AND start_time >= now() - toIntervalHour({window_hours:UInt32})`;

/** D462's ranges and the bucket each one is drawn at. */
const RANGES: Record<CostsRange, { windowHours: number; bucketMinutes: number }> = {
  "24h": { windowHours: 24, bucketMinutes: 60 },
  "7d": { windowHours: 24 * 7, bucketMinutes: 6 * 60 },
  "30d": { windowHours: 24 * 30, bucketMinutes: 24 * 60 },
};

/**
 * D402: the cap, the total it truncated, AND the report's totals are ONE
 * answer, so all three ride the same grouped set through window functions
 * rather than a second read that could disagree with them (`services.ts`'s
 * `count() OVER ()`, extended — every LLM span is in exactly one model group,
 * including the ones that named no model, so the `OVER ()` sums ARE the
 * window's totals).
 *
 * The inner aggregates are named apart from the columns they produce: an outer
 * `sum(x) OVER ()` over a subquery alias `x` that is itself `sum(...)` is
 * rejected as an aggregate inside an aggregate (measured against the pinned
 * engine).
 */
const BY_MODEL_SQL = `
SELECT
    model,
    system,
    cost                              AS cost_usd,
    toString(in_tokens)               AS input_tokens,
    toString(out_tokens)              AS output_tokens,
    toString(n_calls)                 AS calls,
    toString(n_uncounted)             AS uncounted_calls,
    toString(n_unpriced)              AS unpriced_calls,
    toString(n_free)                  AS free_calls,
    toString(count() OVER ())         AS total_models,
    sum(cost) OVER ()                 AS all_cost_usd,
    toString(sum(in_tokens) OVER ())  AS all_input_tokens,
    toString(sum(out_tokens) OVER ()) AS all_output_tokens,
    toString(sum(n_calls) OVER ())    AS all_calls,
    toString(sum(n_uncounted) OVER ()) AS all_uncounted_calls,
    toString(sum(n_unpriced) OVER ()) AS all_unpriced_calls,
    toString(sum(n_free) OVER ())     AS all_free_calls
FROM (
    SELECT
        ${MODEL}             AS model,
        max(gen_ai_system)   AS system,
        sum(cost_usd)        AS cost,
        sum(input_tokens)    AS in_tokens,
        sum(output_tokens)   AS out_tokens,
        count()              AS n_calls,
        countIf(${KIND} = 'uncounted') AS n_uncounted,
        countIf(${KIND} = 'unpriced')  AS n_unpriced,
        countIf(${KIND} = 'free')      AS n_free
    FROM obstack.spans${LLM_IN_WINDOW}
    GROUP BY model
)
ORDER BY cost DESC, n_calls DESC, model
LIMIT {cap:UInt32}`;

/**
 * Same cap-plus-total shape by the service that made the call. `modelCount` is
 * the distinct model identity, not an array: the surface says "N models", and
 * a service with a hundred of them must not ship a hundred strings to say so.
 */
const BY_SERVICE_SQL = `
SELECT
    service,
    cost                      AS cost_usd,
    toString(n_calls)         AS calls,
    toString(n_uncounted)     AS uncounted_calls,
    toString(n_unpriced)      AS unpriced_calls,
    toString(n_free)          AS free_calls,
    toString(n_models)        AS model_count,
    toString(count() OVER ()) AS total_services
FROM (
    SELECT
        service,
        sum(cost_usd)        AS cost,
        count()              AS n_calls,
        countIf(${KIND} = 'uncounted') AS n_uncounted,
        countIf(${KIND} = 'unpriced')  AS n_unpriced,
        countIf(${KIND} = 'free')      AS n_free,
        uniqExact(${MODEL})  AS n_models
    FROM obstack.spans${LLM_IN_WINDOW}
    GROUP BY service
)
ORDER BY cost DESC, n_calls DESC, service
LIMIT {cap:UInt32}`;

/**
 * D461's own list. An unpriced model's spend is 0 by definition, so it can
 * never place in `BY_MODEL_SQL`'s ranking once a single priced model exists —
 * ranking these by call volume is the only way the page can name them.
 */
const UNKNOWN_COSTS_SQL = `
SELECT
    model,
    reason,
    toString(n_calls)                              AS calls,
    toString(count() OVER ())                      AS total_unknown_costs,
    toString(countIf(reason = 'unpriced') OVER ()) AS total_unpriced_models
FROM (
    SELECT
        ${MODEL} AS model,
        ${KIND} AS reason,
        count()  AS n_calls
    FROM obstack.spans${LLM_IN_WINDOW}
      AND (cost_usd = 0 OR input_tokens = 0 OR output_tokens = 0)
    GROUP BY model, reason
    HAVING reason IN ('uncounted', 'unpriced')
)
ORDER BY n_calls DESC, model, reason
LIMIT {cap:UInt32}`;

/**
 * Spend over time. The bucket key is epoch seconds rather than a formatted
 * label so the grid below can join on it exactly: `toStartOfInterval` with a
 * MINUTE interval floors on the epoch, which is what the grid computes in
 * TypeScript.
 */
const SERIES_SQL = `
SELECT
    toUInt32(toUnixTimestamp(toStartOfInterval(toDateTime(start_time, 'UTC'), INTERVAL {bucket_minutes:UInt32} MINUTE, 'UTC'))) AS bucket_epoch_s,
    sum(cost_usd)     AS cost_usd,
    toString(count()) AS calls
FROM obstack.spans${LLM_IN_WINDOW}
GROUP BY bucket_epoch_s
ORDER BY bucket_epoch_s`;

const MODEL_PG = "coalesce(nullif(gen_ai_response_model, ''), gen_ai_request_model)";

const LLM_IN_WINDOW_PG = `
    WHERE workspace_id = {workspace_id:String}
      AND layer = 'llm'
      AND start_time >= telemetry.seconds_ago({window_hours:UInt32} * 3600)`;

/** Grouped by kind first: written into each `FILTER`, the kind would be worked out once per count. */
const countKindsPg = `
        coalesce(sum(n) FILTER (WHERE kind = 'uncounted'), 0) AS n_uncounted,
        coalesce(sum(n) FILTER (WHERE kind = 'unpriced'), 0)  AS n_unpriced,
        coalesce(sum(n) FILTER (WHERE kind = 'free'), 0)      AS n_free`;

const BY_MODEL_SQL_PG = `
SELECT
    model,
    system,
    cost                              AS cost_usd,
    in_tokens::text                   AS input_tokens,
    out_tokens::text                  AS output_tokens,
    n_calls::text                     AS calls,
    n_uncounted::text                 AS uncounted_calls,
    n_unpriced::text                  AS unpriced_calls,
    n_free::text                      AS free_calls,
    (count(*) OVER ())::text          AS total_models,
    sum(cost) OVER ()                 AS all_cost_usd,
    (sum(in_tokens) OVER ())::text    AS all_input_tokens,
    (sum(out_tokens) OVER ())::text   AS all_output_tokens,
    (sum(n_calls) OVER ())::text      AS all_calls,
    (sum(n_uncounted) OVER ())::text  AS all_uncounted_calls,
    (sum(n_unpriced) OVER ())::text   AS all_unpriced_calls,
    (sum(n_free) OVER ())::text       AS all_free_calls
FROM (
    SELECT
        model,
        max(system)     AS system,
        sum(cost)       AS cost,
        sum(in_tokens)  AS in_tokens,
        sum(out_tokens) AS out_tokens,
        sum(n)          AS n_calls,${countKindsPg}
    FROM (
        SELECT
            ${MODEL_PG}        AS model,
            ${KIND_PG} AS kind,
            max(gen_ai_system) AS system,
            sum(cost_usd)      AS cost,
            sum(input_tokens)  AS in_tokens,
            sum(output_tokens) AS out_tokens,
            count(*)           AS n
        FROM telemetry.spans${LLM_IN_WINDOW_PG}
        GROUP BY 1, 2
    ) AS kinds
    GROUP BY model
) AS models
ORDER BY cost DESC, n_calls DESC, model
LIMIT {cap:UInt32}`;

const BY_SERVICE_SQL_PG = `
SELECT
    service,
    cost                     AS cost_usd,
    n_calls::text            AS calls,
    n_uncounted::text        AS uncounted_calls,
    n_unpriced::text         AS unpriced_calls,
    n_free::text             AS free_calls,
    n_models::text           AS model_count,
    (count(*) OVER ())::text AS total_services
FROM (
    SELECT
        service,
        sum(cost)             AS cost,
        sum(n)                AS n_calls,${countKindsPg},
        count(DISTINCT model) AS n_models
    FROM (
        SELECT
            service,
            ${MODEL_PG}   AS model,
            ${KIND_PG} AS kind,
            sum(cost_usd) AS cost,
            count(*)      AS n
        FROM telemetry.spans${LLM_IN_WINDOW_PG}
        GROUP BY 1, 2, 3
    ) AS kinds
    GROUP BY service
) AS services
ORDER BY cost DESC, n_calls DESC, service
LIMIT {cap:UInt32}`;

const UNKNOWN_COSTS_SQL_PG = `
SELECT
    model,
    reason,
    n_calls::text                                               AS calls,
    (count(*) OVER ())::text                                    AS total_unknown_costs,
    (count(*) FILTER (WHERE reason = 'unpriced') OVER ())::text AS total_unpriced_models
FROM (
    SELECT
        ${MODEL_PG} AS model,
        ${KIND_PG} AS reason,
        count(*) AS n_calls
    FROM telemetry.spans${LLM_IN_WINDOW_PG}
      AND (cost_usd = 0 OR input_tokens = 0 OR output_tokens = 0)
    GROUP BY 1, 2
) AS calls
WHERE reason IN ('uncounted', 'unpriced')
ORDER BY n_calls DESC, model, reason
LIMIT {cap:UInt32}`;

const SERIES_SQL_PG = `
SELECT
    telemetry.interval_start(start_time, {bucket_minutes:UInt32}) / 1000000000 AS bucket_epoch_s,
    sum(cost_usd)  AS cost_usd,
    count(*)::text AS calls
FROM telemetry.spans${LLM_IN_WINDOW_PG}
GROUP BY bucket_epoch_s
ORDER BY bucket_epoch_s`;

interface ModelRowSql {
  model: string;
  system: string;
  cost_usd: number;
  input_tokens: string;
  output_tokens: string;
  calls: string;
  uncounted_calls: string;
  unpriced_calls: string;
  free_calls: string;
  total_models: string;
  all_cost_usd: number;
  all_input_tokens: string;
  all_output_tokens: string;
  all_calls: string;
  all_uncounted_calls: string;
  all_unpriced_calls: string;
  all_free_calls: string;
}

interface ServiceRowSql {
  service: string;
  cost_usd: number;
  calls: string;
  uncounted_calls: string;
  unpriced_calls: string;
  free_calls: string;
  model_count: string;
  total_services: string;
}

interface UnknownCostRowSql {
  model: string;
  reason: "uncounted" | "unpriced";
  calls: string;
  total_unknown_costs: string;
  total_unpriced_models: string;
}

interface SeriesRowSql {
  bucket_epoch_s: number;
  cost_usd: number;
  calls: string;
}

/** No model rows is no LLM calls — every total is 0, which is a fact, not a missing price. */
function totalsOf(rows: ModelRowSql[]): CostsTotals {
  if (rows.length === 0) {
    return { costUsd: 0, inputTokens: 0, outputTokens: 0, calls: 0, uncountedCalls: 0, unpricedCalls: 0, freeCalls: 0 };
  }
  const row = rows[0];
  return {
    costUsd: row.all_cost_usd,
    inputTokens: Number(row.all_input_tokens),
    outputTokens: Number(row.all_output_tokens),
    calls: Number(row.all_calls),
    uncountedCalls: Number(row.all_uncounted_calls),
    unpricedCalls: Number(row.all_unpriced_calls),
    freeCalls: Number(row.all_free_calls),
  };
}

/**
 * `?range=` from the URL (D462). Anything that is not one of the three ranges
 * is the default — a hand-edited query string is a typo, not an error page.
 */
export function parseCostsRange(raw: string | undefined): CostsRange {
  return (COSTS_RANGES as readonly string[]).includes(raw ?? "")
    ? (raw as CostsRange)
    : DEFAULT_COSTS_RANGE;
}

/**
 * The costs report for one range: four scoped reads in parallel (the
 * `getService` idiom), assembled here.
 *
 * The series grid is built in TypeScript (`metrics.ts`'s idiom), because an
 * hour in which this workspace made no LLM call must render as 0 rather than
 * vanish from the chart — no calls IS no cost (D460), which is the one place
 * on this page where a zero is honest.
 *
 * D472: that grid covers EXACTLY the rolling window the totals do —
 * `[now - windowHours, now]` — so the bars sum to the headline. Both ends are
 * therefore partial: the first slot starts at the window's own start rather
 * than at a bucket boundary (its `t` says so), and the last is the bucket
 * currently filling. A grid of whole buckets would leave the calls in the
 * oldest partial bucket counted in `totals` and drawn nowhere, which is the
 * kind of gap a caption gets asked to explain.
 */
export async function queryCosts(ch: ScopedClickHouse, range: CostsRange): Promise<CostsReport> {
  const { windowHours, bucketMinutes } = RANGES[range];
  const bucketSeconds = bucketMinutes * 60;
  const nowS = Math.floor(Date.now() / 1000);
  const windowStartS = nowS - windowHours * 3600;
  // The SQL keys every row at its bucket's start, so the window's first slot is
  // keyed at the boundary BELOW the window start — the WHERE clause has already
  // clipped that bucket to the window, which is why the slot renders from
  // `windowStartS` and not from the key. A bucket whose intersection with the
  // window is empty gets no slot, so a window start that lands exactly on a
  // boundary produces one point fewer (nothing has accumulated in the bucket
  // that begins at `now`).
  const keys: number[] = [];
  for (let k = Math.floor(windowStartS / bucketSeconds) * bucketSeconds; k < nowS; k += bucketSeconds) {
    keys.push(k);
  }

  const [modelRows, serviceRows, unknownRows, seriesRows] = await Promise.all([
    ch.queryRows<ModelRowSql>(forStore(BY_MODEL_SQL, BY_MODEL_SQL_PG), {
      window_hours: windowHours,
      cap: COSTS_GROUP_CAP,
    }),
    ch.queryRows<ServiceRowSql>(forStore(BY_SERVICE_SQL, BY_SERVICE_SQL_PG), {
      window_hours: windowHours,
      cap: COSTS_GROUP_CAP,
    }),
    ch.queryRows<UnknownCostRowSql>(forStore(UNKNOWN_COSTS_SQL, UNKNOWN_COSTS_SQL_PG), {
      window_hours: windowHours,
      cap: COSTS_GROUP_CAP,
    }),
    ch.queryRows<SeriesRowSql>(forStore(SERIES_SQL, SERIES_SQL_PG), {
      window_hours: windowHours,
      bucket_minutes: bucketMinutes,
    }),
  ]);

  const series: CostsPoint[] = keys.map((k, i) => ({
    t: new Date((i === 0 ? windowStartS : k) * 1000).toISOString(),
    costUsd: 0,
    calls: 0,
  }));
  for (const row of seriesRows) {
    // Clamped, not looked up: each read evaluates its own `now()` on the
    // server, so a row can be keyed one bucket outside a grid this process
    // measured a second earlier. Folding it into the nearest end keeps the
    // bars summing to the totals, which is the property D472 is about.
    const slot = Math.min(
      Math.max(Math.round((row.bucket_epoch_s - keys[0]) / bucketSeconds), 0),
      series.length - 1,
    );
    series[slot].costUsd += row.cost_usd;
    series[slot].calls += Number(row.calls);
  }

  return {
    range,
    totals: totalsOf(modelRows),
    byModel: modelRows.map((row) => ({
      model: row.model,
      system: row.system,
      costUsd: row.cost_usd,
      inputTokens: Number(row.input_tokens),
      outputTokens: Number(row.output_tokens),
      calls: Number(row.calls),
      uncountedCalls: Number(row.uncounted_calls),
      unpricedCalls: Number(row.unpriced_calls),
      freeCalls: Number(row.free_calls),
    })),
    // Every row carries the same window-function total; no rows means no
    // models, which is the only case where the total is not on a row.
    totalModels: modelRows.length === 0 ? 0 : Number(modelRows[0].total_models),
    byService: serviceRows.map((row) => ({
      service: row.service,
      costUsd: row.cost_usd,
      calls: Number(row.calls),
      uncountedCalls: Number(row.uncounted_calls),
      unpricedCalls: Number(row.unpriced_calls),
      freeCalls: Number(row.free_calls),
      modelCount: Number(row.model_count),
    })),
    totalServices: serviceRows.length === 0 ? 0 : Number(serviceRows[0].total_services),
    unknownCosts: unknownRows.map((row) => ({ model: row.model, reason: row.reason, calls: Number(row.calls) })),
    totalUnknownCosts: unknownRows.length === 0 ? 0 : Number(unknownRows[0].total_unknown_costs),
    totalUnpricedModels: unknownRows.length === 0 ? 0 : Number(unknownRows[0].total_unpriced_models),
    series,
  };
}

/**
 * How far before the range a trace is still read for its value. A run that is going on
 * at the edge has its calls in the range and the span that names the user before it.
 */
const LOOK_BACK_HOURS = 1;

/** What reads a value that goes by two names, in both stores, and which of the two carried it. */
interface TwoNames {
  value: string;
  valuePg: string;
  /** 1 for one of the two and 0 for the other; `attribute` turns the `min()` of several back into a name. */
  which: string;
  whichPg: string;
  attribute: (which: number) => string;
}

const TWO_NAMES = new Map<string, TwoNames>([
  [
    DEFAULT_COSTS_ATTRIBUTE,
    { value: USER_ID, valuePg: USER_ID_PG, which: USER_ID_IS_OLDER, whichPg: USER_ID_IS_OLDER_PG, attribute: userIdAttribute },
  ],
  [
    SESSION_ID,
    { value: SESSION, valuePg: SESSION_PG, which: SESSION_IS_OTHER, whichPg: SESSION_IS_OTHER_PG, attribute: sessionIdAttribute },
  ],
]);

/**
 * The rule of `CostsByAttribute` in one read: one row for each value up to the
 * cap, one for all the values beyond it and one for the traces without a value.
 *
 * From the inside: the spans that matter, which are the model calls and whatever
 * carries a value; one row for each trace that has a call, with its earliest value; one
 * for each value. There is no join, so there is none that Postgres could turn into
 * a loop over the workspace (`trace-roots.ts`). Two spans that start together are told
 * apart by their ids, so both stores choose the same one. Spans without a trace id have
 * nothing to do with each other: their calls are "not set", and no trace.
 *
 * The name of the attribute is bound: a customer's code chose it. A user and a session
 * have two names each, and those are texts of the statement (`TWO_NAMES`).
 */
const byAttributeSql = (named: TwoNames | undefined): string => `
SELECT
    part,
    shown                       AS value,
    min(n_which)                AS which_name,
    sum(cost)                   AS cost_usd,
    toString(sum(n_calls))      AS calls,
    toString(sum(n_uncounted))  AS uncounted_calls,
    toString(sum(n_unpriced))   AS unpriced_calls,
    toString(sum(n_free))       AS free_calls,
    toString(sum(n_traces))     AS traces,
    toString(count())           AS value_count
FROM (
    SELECT
        *,
        multiIf(carried = '', 'unset', place <= {cap:UInt32}, 'value', 'others') AS part,
        if(place <= {cap:UInt32}, carried, '')                                   AS shown
    FROM (
        SELECT *, row_number() OVER (PARTITION BY carried = '' ORDER BY cost DESC, n_calls DESC, carried) AS place
        FROM (
            SELECT
                first_value.1    AS carried,
                min(first_value.2) AS n_which,
                sum(trace_cost)  AS cost,
                sum(called)      AS n_calls,
                sum(uncounted)   AS n_uncounted,
                sum(unpriced)    AS n_unpriced,
                sum(free)        AS n_free,
                sum(traced)      AS n_traces
            FROM (
                SELECT
                    argMinIf((carries, which), (start_time, span_id), carries != '' AND trace_id != '') AS first_value,
                    if(trace_id = '', 0, 1)      AS traced,
                    sumIf(cost_usd, kind != '')  AS trace_cost,
                    countIf(kind != '')          AS called,
                    countIf(kind = 'uncounted')  AS uncounted,
                    countIf(kind = 'unpriced')   AS unpriced,
                    countIf(kind = 'free')       AS free
                FROM (
                    SELECT
                        trace_id,
                        span_id,
                        start_time,
                        cost_usd,
                        if(layer = 'llm' AND start_time >= now() - toIntervalHour({window_hours:UInt32}), ${KIND}, '') AS kind,
                        ${
                          named
                            ? `${named.which} AS which,
                        ${named.value} AS carries`
                            : `0 AS which,
                        attributes[{attribute:String}] AS carries`
                        }
                    FROM obstack.spans
                    WHERE workspace_id = {workspace_id:String}
                      AND start_time >= now() - toIntervalHour({window_hours:UInt32} + ${LOOK_BACK_HOURS})
                      AND (layer = 'llm' OR carries != '')
                )
                GROUP BY trace_id
                HAVING called > 0
            )
            GROUP BY carried
        )
    )
)
GROUP BY part, shown
ORDER BY cost_usd DESC, sum(n_calls) DESC, value`;

/**
 * `OFFSET 0` keeps Postgres from working out the attributes again in every place that
 * uses them, and from carrying them whole through the sort by trace.
 */
const byAttributeSqlPg = (named: TwoNames | undefined): string => `
SELECT
    part,
    shown                       AS value,
    min(n_which)                AS which_name,
    sum(cost)                   AS cost_usd,
    sum(n_calls)::text          AS calls,
    sum(n_uncounted)::text      AS uncounted_calls,
    sum(n_unpriced)::text       AS unpriced_calls,
    sum(n_free)::text           AS free_calls,
    sum(n_traces)::text         AS traces,
    count(*)::text              AS value_count
FROM (
    SELECT
        *,
        CASE WHEN carried = '' THEN 'unset' WHEN place <= {cap:UInt32} THEN 'value' ELSE 'others' END AS part,
        CASE WHEN place <= {cap:UInt32} THEN carried ELSE '' END                                      AS shown
    FROM (
        SELECT *, row_number() OVER (PARTITION BY carried = '' ORDER BY cost DESC, n_calls DESC, carried) AS place
        FROM (
            SELECT
                carried,
                min(which)       AS n_which,
                sum(trace_cost)  AS cost,
                sum(called)      AS n_calls,
                sum(uncounted)   AS n_uncounted,
                sum(unpriced)    AS n_unpriced,
                sum(free)        AS n_free,
                sum(traced)      AS n_traces
            FROM (
                SELECT
                    coalesce((array_agg(carries ORDER BY start_time, span_id) FILTER (WHERE carries <> '' AND trace_id <> ''))[1], '') AS carried,
                    coalesce((array_agg(which ORDER BY start_time, span_id) FILTER (WHERE carries <> '' AND trace_id <> ''))[1], 0)    AS which,
                    CASE WHEN trace_id = '' THEN 0 ELSE 1 END   AS traced,
                    sum(cost_usd) FILTER (WHERE kind <> '')  AS trace_cost,
                    count(*) FILTER (WHERE kind <> '')          AS called,
                    count(*) FILTER (WHERE kind = 'uncounted')  AS uncounted,
                    count(*) FILTER (WHERE kind = 'unpriced')   AS unpriced,
                    count(*) FILTER (WHERE kind = 'free')       AS free
                FROM (
                    SELECT
                        trace_id,
                        span_id,
                        start_time,
                        cost_usd,
                        CASE WHEN layer = 'llm' AND start_time >= telemetry.seconds_ago({window_hours:UInt32} * 3600) THEN ${KIND_PG} END AS kind,
                        ${
                          named
                            ? `${named.whichPg} AS which,
                        ${named.valuePg} COLLATE pg_c_utf8 AS carries`
                            : `0 AS which,
                        (attributes ->> {attribute:String}) COLLATE pg_c_utf8 AS carries`
                        }
                    FROM telemetry.spans
                    WHERE workspace_id = {workspace_id:String}
                      AND start_time >= telemetry.seconds_ago(({window_hours:UInt32} + ${LOOK_BACK_HOURS}) * 3600)
                      AND (layer = 'llm' OR ${named ? named.valuePg : "attributes ->> {attribute:String}"} <> '')
                    OFFSET 0
                ) AS span
                GROUP BY trace_id
                HAVING count(*) FILTER (WHERE kind <> '') > 0
            ) AS trace
            GROUP BY carried
        ) AS by_value
    ) AS ranked
) AS parts
GROUP BY part, shown
ORDER BY cost_usd DESC, sum(n_calls) DESC, value`;

interface AttributeRowSql {
  part: "value" | "others" | "unset";
  value: string;
  which_name: number;
  cost_usd: number;
  calls: string;
  uncounted_calls: string;
  unpriced_calls: string;
  free_calls: string;
  traces: string;
  value_count: string;
}

/**
 * In seconds. Longer than this and the page says so instead. With 3.5 million spans in
 * 30 days, on one CPU of Postgres, the slowest attribute took 4.3 after a restart.
 */
const BY_ATTRIBUTE_TIMEOUT_S = 20;

/**
 * The cost of a range by the value of one attribute. `attribute` has been through
 * `costsAttribute`. Every span of the range is read, not only the model calls, so the
 * page asks for this after `queryCosts` has answered: the same rows are then in memory,
 * and nothing else on the page waits.
 */
export async function queryCostsByAttribute(
  ch: ScopedClickHouse,
  range: CostsRange,
  attribute: string,
): Promise<CostsByAttribute> {
  const named = TWO_NAMES.get(attribute);
  const rows = await ch.queryRows<AttributeRowSql>(
    forStore(byAttributeSql(named), byAttributeSqlPg(named)),
    { window_hours: RANGES[range].windowHours, cap: COSTS_GROUP_CAP, ...(named ? {} : { attribute }) },
    BY_ATTRIBUTE_TIMEOUT_S,
    // By trace, the index leads to rows all over the table: for a month that is every page
    // of it, in no order. Postgres takes that way when it hopes to save the sort.
    "one pass",
  );
  const costOf = (row: AttributeRowSql): TracesCost => ({
    costUsd: row.cost_usd,
    calls: Number(row.calls),
    uncountedCalls: Number(row.uncounted_calls),
    unpricedCalls: Number(row.unpriced_calls),
    freeCalls: Number(row.free_calls),
    traces: Number(row.traces),
  });
  const the = (part: "others" | "unset") => rows.find((row) => row.part === part);
  const [others, unset] = [the("others"), the("unset")];
  const values = rows.filter((row) => row.part === "value");
  return {
    attribute,
    values: values.map((row) => ({ value: row.value, carriedBy: named ? named.attribute(row.which_name) : attribute, ...costOf(row) })),
    totalValues: values.length + Number(others?.value_count ?? 0),
    others: others ? costOf(others) : null,
    unset: unset ? costOf(unset) : null,
  };
}
