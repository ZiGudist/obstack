import "server-only";
import {
  SESSIONS_CAP,
  SESSIONS_RANGES,
  SESSION_RANGES,
  TURNS_CAP,
  type SessionPage,
  type SessionRange,
  type SessionRow,
  type SessionsFilter,
  type SessionsResult,
  type Turn,
} from "@/lib/sessions-types";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { KIND, KIND_PG } from "@/server/queries/costs";
import { SESSION, SESSION_IS_OTHER, SESSION_IS_OTHER_PG, SESSION_PG, sessionIdAttribute } from "@/server/queries/session-id";
import { querySummaries } from "@/server/queries/traces";
import { USER_ID, USER_ID_PG } from "@/server/queries/user-id";
import { forStore } from "@/server/telemetry-store";

/**
 * A trace that began before the range is not in it, as on the Traces page. Its spans can
 * be, and this much before the range is read to tell the two apart.
 */
const LOOK_BACK_HOURS = 1;

/**
 * The sessions of a range, one row each; both pages read this one statement, so a session
 * has the same numbers in the list and on its own page. The page also takes the ids of its
 * newest traces along.
 *
 * From the inside: the spans that say anything about a session, which are the ones that
 * carry it or a user, the model calls and the errors; one row for each trace, with the
 * session on its earliest span that names one (`session-id.ts`) and its user by the same
 * rule (`user-id.ts`); one for each session. There is no join, so there is none that
 * Postgres could turn into a loop over the workspace (`trace-roots.ts`), and two spans
 * that start together are told apart by their ids, so both stores choose the same one.
 *
 * Spans without a trace id have nothing to do with each other and are no trace.
 */
const sessionsSql = (turns: boolean): string => `
SELECT
    id,
    other_name,
    first_user                           AS user_id,
    toString(n_users)                    AS users,
    toString(intDiv(first_ns, 1000000))  AS first_ms,
    toString(intDiv(last_ns, 1000000))   AS last_ms,
    toString(n_traces)                   AS traces,
    toString(n_failed)                   AS failed,
    toString(n_calls)                    AS calls,
    toString(n_uncounted)                AS uncounted_calls,
    toString(n_unpriced)                 AS unpriced_calls,
    toString(n_free)                     AS free_calls,
    cost                                 AS cost_usd,
    toString(count() OVER ())            AS total${turns ? `,
    trace_ids` : ""}
FROM (
    SELECT
        named.1                                                  AS id,
        min(named.2)                                             AS other_name,
        argMinIf(who, (began, trace_id), who != '')              AS first_user,
        uniqExactIf(who, who != '')                              AS n_users,
        countIf(who = {user:String})                             AS n_of_user,
        min(began)                                               AS first_ns,
        max(ended)                                               AS last_ns,
        count()                                                  AS n_traces,
        sum(trace_failed)                                        AS n_failed,
        sum(called)                                              AS n_calls,
        sum(uncounted)                                           AS n_uncounted,
        sum(unpriced)                                            AS n_unpriced,
        sum(free)                                                AS n_free,
        sum(trace_cost)                                          AS cost${turns ? `,
        arrayMap(t -> t.2, arraySlice(arrayReverseSort(groupArray((began, trace_id))), 1, {turns:UInt32})) AS trace_ids` : ""}
    FROM (
        SELECT
            trace_id,
            argMinIf((session, other), (start_time, span_id), session != '') AS named,
            argMinIf(person, (start_time, span_id), person != '')            AS who,
            min(toUnixTimestamp64Nano(start_time))                           AS began,
            max(toUnixTimestamp64Nano(start_time) + duration_ns)             AS ended,
            max(status_code = 'error')                                       AS trace_failed,
            countIf(kind != '')                                              AS called,
            countIf(kind = 'uncounted')                                      AS uncounted,
            countIf(kind = 'unpriced')                                       AS unpriced,
            countIf(kind = 'free')                                           AS free,
            sumIf(cost_usd, kind != '')                                      AS trace_cost
        FROM (
            SELECT
                trace_id, span_id, start_time, duration_ns, status_code, cost_usd,
                if(layer = 'llm', ${KIND}, '') AS kind,
                ${SESSION} AS session,
                ${SESSION_IS_OTHER} AS other,
                ${USER_ID} AS person
            FROM obstack.spans
            WHERE workspace_id = {workspace_id:String}
              AND trace_id != ''
              AND start_time >= now() - toIntervalHour({window_hours:UInt32} + ${LOOK_BACK_HOURS})
              AND (layer = 'llm' OR status_code = 'error' OR session != '' OR person != '')
        )
        GROUP BY trace_id
        HAVING named.1 != '' AND min(start_time) >= now() - toIntervalHour({window_hours:UInt32})
    )
    GROUP BY id
)
WHERE ({session:String} = '' OR id = {session:String})
  AND ({user:String} = '' OR n_of_user > 0)
  AND ({errors:UInt8} = 0 OR n_failed > 0)
ORDER BY last_ns DESC, id
LIMIT {cap:UInt32}`;

/**
 * `OFFSET 0` keeps Postgres from working out the attributes again in every place that
 * uses them, and from carrying them whole through the sort by trace.
 */
const sessionsSqlPg = (turns: boolean): string => `
SELECT
    id,
    other_name,
    coalesce(first_user, '')    AS user_id,
    n_users::text               AS users,
    (first_ns / 1000000)::text  AS first_ms,
    (last_ns / 1000000)::text   AS last_ms,
    n_traces::text              AS traces,
    n_failed::text              AS failed,
    n_calls::text               AS calls,
    n_uncounted::text           AS uncounted_calls,
    n_unpriced::text            AS unpriced_calls,
    n_free::text                AS free_calls,
    cost                        AS cost_usd,
    (count(*) OVER ())::text    AS total${turns ? `,
    trace_ids` : ""}
FROM (
    SELECT
        session                                                                  AS id,
        min(other)                                                               AS other_name,
        (array_agg(who ORDER BY began, trace_id) FILTER (WHERE who <> ''))[1]    AS first_user,
        count(DISTINCT who) FILTER (WHERE who <> '')                             AS n_users,
        count(*) FILTER (WHERE who = {user:String})                              AS n_of_user,
        min(began)                                                               AS first_ns,
        max(ended)                                                               AS last_ns,
        count(*)                                                                 AS n_traces,
        count(*) FILTER (WHERE trace_failed)                                     AS n_failed,
        sum(called)                                                              AS n_calls,
        sum(uncounted)                                                           AS n_uncounted,
        sum(unpriced)                                                            AS n_unpriced,
        sum(free)                                                                AS n_free,
        coalesce(sum(trace_cost), 0)                                             AS cost${turns ? `,
        (array_agg(trace_id ORDER BY began DESC, trace_id DESC))[1:{turns:UInt32}] AS trace_ids` : ""}
    FROM (
        SELECT
            trace_id,
            (array_agg(session ORDER BY start_time, span_id) FILTER (WHERE session <> ''))[1] AS session,
            (array_agg(other ORDER BY start_time, span_id) FILTER (WHERE session <> ''))[1]   AS other,
            coalesce((array_agg(person ORDER BY start_time, span_id) FILTER (WHERE person <> ''))[1], '') AS who,
            min(start_time)                             AS began,
            max(start_time + duration_ns)               AS ended,
            bool_or(status_code = 'error')              AS trace_failed,
            count(*) FILTER (WHERE kind <> '')          AS called,
            count(*) FILTER (WHERE kind = 'uncounted')  AS uncounted,
            count(*) FILTER (WHERE kind = 'unpriced')   AS unpriced,
            count(*) FILTER (WHERE kind = 'free')       AS free,
            sum(cost_usd) FILTER (WHERE kind <> '')     AS trace_cost
        FROM (
            SELECT
                trace_id, span_id, start_time, duration_ns, status_code, cost_usd,
                CASE WHEN layer = 'llm' THEN ${KIND_PG} END AS kind,
                ${SESSION_PG} COLLATE pg_c_utf8 AS session,
                ${SESSION_IS_OTHER_PG} AS other,
                ${USER_ID_PG} COLLATE pg_c_utf8 AS person
            FROM telemetry.spans
            WHERE workspace_id = {workspace_id:String}
              AND trace_id <> ''
              AND start_time >= telemetry.seconds_ago(({window_hours:UInt32} + ${LOOK_BACK_HOURS}) * 3600)
              AND (layer = 'llm' OR status_code = 'error' OR ${SESSION_PG} <> '' OR ${USER_ID_PG} <> '')
            OFFSET 0
        ) AS span
        GROUP BY trace_id
        HAVING bool_or(session <> '') AND min(start_time) >= telemetry.seconds_ago({window_hours:UInt32} * 3600)
    ) AS trace
    GROUP BY session
) AS found
WHERE ({session:String} = '' OR id = {session:String})
  AND ({user:String} = '' OR n_of_user > 0)
  AND ({errors:UInt8} = 0 OR n_failed > 0)
ORDER BY last_ns DESC, id
LIMIT {cap:UInt32}`;

interface SessionRowSql {
  id: string;
  other_name: number;
  user_id: string;
  users: string;
  first_ms: string;
  last_ms: string;
  traces: string;
  failed: string;
  calls: string;
  uncounted_calls: string;
  unpriced_calls: string;
  free_calls: string;
  cost_usd: number;
  total: string;
  trace_ids?: string[];
}

const toSession = (row: SessionRowSql): SessionRow => ({
  id: row.id,
  carriedBy: sessionIdAttribute(row.other_name),
  user: row.user_id,
  users: Number(row.users),
  firstAt: new Date(Number(row.first_ms)).toISOString(),
  lastAt: new Date(Number(row.last_ms)).toISOString(),
  traces: Number(row.traces),
  failed: Number(row.failed),
  calls: Number(row.calls),
  uncountedCalls: Number(row.uncounted_calls),
  unpricedCalls: Number(row.unpriced_calls),
  freeCalls: Number(row.free_calls),
  costUsd: row.cost_usd,
});

/** In seconds. Longer than this and the page says so instead. */
const TIMEOUT_S = 20;

/**
 * The same way through the table as for the costs by an attribute: by trace, the index
 * leads to rows all over it (`queryCostsByAttribute`).
 */
const read = (ch: ScopedClickHouse, turns: boolean, params: Record<string, unknown>): Promise<SessionRowSql[]> =>
  ch.queryRows<SessionRowSql>(forStore(sessionsSql(turns), sessionsSqlPg(turns)), params, TIMEOUT_S, "one pass");

/** The sessions of a range, the one with the newest activity first. */
export async function querySessions(ch: ScopedClickHouse, filter: SessionsFilter): Promise<SessionsResult> {
  const rows = await read(ch, false, {
    window_hours: SESSIONS_RANGES[filter.range],
    session: filter.session,
    user: filter.user,
    errors: filter.errors ? 1 : 0,
    cap: SESSIONS_CAP,
  });
  return { sessions: rows.map(toSession), total: rows.length === 0 ? 0 : Number(rows[0].total) };
}

/**
 * What the spans of the turns say that their summaries do not: how many of them called a
 * model, and where the error began, which is the error span that ended first. One with a
 * message goes before one without.
 */
const TURNS_SQL = `
SELECT
    trace_id,
    toString(countIf(layer = 'llm')) AS calls,
    argMinIf((name, substringUTF8(status_message, 1, {message:UInt32})),
             (status_message = '', toUnixTimestamp64Nano(start_time) + duration_ns, span_id), status_code = 'error').1 AS error_span,
    argMinIf((name, substringUTF8(status_message, 1, {message:UInt32})),
             (status_message = '', toUnixTimestamp64Nano(start_time) + duration_ns, span_id), status_code = 'error').2 AS error_message
FROM obstack.spans
WHERE workspace_id = {workspace_id:String}
  AND trace_id IN {trace_ids:Array(String)}
  AND (layer = 'llm' OR status_code = 'error')
GROUP BY trace_id`;

const TURNS_SQL_PG = `
SELECT
    trace_id,
    (count(*) FILTER (WHERE layer = 'llm'))::text AS calls,
    coalesce((array_agg(name ORDER BY status_message = '', start_time + duration_ns, span_id)
        FILTER (WHERE status_code = 'error'))[1], '') AS error_span,
    coalesce((array_agg(left(status_message, {message:UInt32}::int) ORDER BY status_message = '', start_time + duration_ns, span_id)
        FILTER (WHERE status_code = 'error'))[1], '') AS error_message
FROM telemetry.spans
WHERE workspace_id = {workspace_id:String}
  AND trace_id = ANY ({trace_ids:Array(String)})
  AND (layer = 'llm' OR status_code = 'error')
GROUP BY trace_id`;

/** How much of an error's message a turn shows. */
const MESSAGE_CHARS = 300;

/**
 * One session: its totals over the whole range, and its newest turns. Null when no trace
 * of the range is in it. `range` decides how far back that is; the page says so.
 */
export async function querySession(ch: ScopedClickHouse, id: string, range: SessionRange): Promise<SessionPage | null> {
  // The statement takes an empty id for "any session".
  if (id === "") return null;
  const [row] = await read(ch, true, {
    window_hours: SESSION_RANGES[range],
    session: id,
    user: "",
    errors: 0,
    cap: 1,
    turns: TURNS_CAP,
  });
  if (!row) return null;

  const ids = row.trace_ids ?? [];
  const [summaries, details] = await Promise.all([
    querySummaries(ch, ids),
    ch.queryRows<{ trace_id: string; calls: string; error_span: string; error_message: string }>(
      forStore(TURNS_SQL, TURNS_SQL_PG),
      { trace_ids: ids, message: MESSAGE_CHARS },
    ),
  ]);
  const byTrace = new Map(details.map((detail) => [detail.trace_id, detail]));
  const turns = summaries
    .map((trace): Turn => {
      const detail = byTrace.get(trace.id);
      return {
        traceId: trace.id,
        name: trace.rootName,
        startedAt: trace.startedAt,
        durationMs: trace.durationMs,
        costUsd: trace.costUsd,
        callsWithoutCost: trace.callsWithoutCost,
        freeCalls: trace.freeCalls,
        calls: Number(detail?.calls ?? 0),
        error: trace.status === "error" ? { span: detail?.error_span ?? "", message: detail?.error_message ?? "" } : null,
      };
    })
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt) || (a.traceId < b.traceId ? -1 : 1));
  return { session: toSession(row), turns };
}
