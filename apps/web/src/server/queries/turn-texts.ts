import "server-only";
import type { TurnText } from "@/lib/sessions-types";
import { ANSWERED_NAMES, ASKED_NAMES, readTurn, type StoredText } from "@/lib/turn-text";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { forStore } from "@/server/telemetry-store";

/**
 * What went into the traces of a conversation and what came out of them, for the page of
 * a session. Prompts and answers can be megabytes and a page has up to a hundred turns, so
 * the store cuts each one before it leaves it, and no text is here whole that is longer
 * than these.
 *
 * Which end of a long one is kept depends on what it is. A prompt written as a list of
 * messages has the whole conversation so far in it, after the same instructions every
 * time, and what was asked now is at its end. An answer, and any plain text, starts at
 * its start.
 */
export const INPUT_CHARS = 6_000;
export const OUTPUT_CHARS = 4_000;

const firstOf = (names: string[]) =>
  `multiIf(${names.map((name) => `attributes['${name}'] != '', attributes['${name}']`).join(", ")}, '')`;
const firstOfPg = (names: string[]) => `coalesce(${names.map((name) => `nullif(attributes ->> '${name}', '')`).join(", ")}, '')`;

/** One text for each trace, side and kind of span: an agent's own, and a model call's. */
const PICK = "trace_id, side, by_agent";

/**
 * The first input is on the span that starts first and the last output on the one that
 * ends last, so of agents within agents it is the outermost one's. `at` is that order.
 * A model call's words can also be in a log record of its own (D38 in `traces.ts`), which
 * stands in for the call here.
 */
const TEXTS_SQL = `
SELECT ${PICK}, span_id, part, text
FROM (
    SELECT
        trace_id,
        span_id,
        by_agent,
        words.1 AS side,
        words.2 AS at,
        words.3 AS whole,
        multiIf(
            lengthUTF8(whole) <= if(side = 'in', {input:UInt32}, {output:UInt32}), 'all',
            startsWith(whole, '{') OR (side = 'in' AND match(whole, '^\\[[^A-Za-z]')), 'end',
            'start') AS part,
        multiIf(
            part = 'all', whole,
            part = 'end', rightUTF8(whole, if(side = 'in', {input:UInt32}, {output:UInt32})),
            leftUTF8(whole, if(side = 'in', {input:UInt32}, {output:UInt32}))) AS text
    FROM (
        SELECT
            trace_id,
            span_id,
            layer = 'agent' AS by_agent,
            arrayJoin([
                ('in', toUnixTimestamp64Nano(start_time), if(by_agent, ${firstOf(ASKED_NAMES)}, prompt)),
                ('out', -(toUnixTimestamp64Nano(start_time) + toInt64(duration_ns)), if(by_agent, ${firstOf(ANSWERED_NAMES)}, completion))
            ]) AS words
        FROM obstack.spans
        WHERE workspace_id = {workspace_id:String}
          AND trace_id IN {trace_ids:Array(String)}
          AND layer IN ('agent', 'llm')
        UNION ALL
        SELECT
            trace_id,
            span_id,
            0 AS by_agent,
            arrayJoin([
                ('in', toUnixTimestamp64Nano(timestamp), prompt),
                ('out', -toUnixTimestamp64Nano(timestamp), completion)
            ]) AS words
        FROM obstack.logs
        WHERE workspace_id = {workspace_id:String}
          AND trace_id IN {trace_ids:Array(String)}
          AND trace_id != ''
          AND (prompt != '' OR completion != '')
    )
    WHERE words.3 != ''
)
ORDER BY ${PICK}, at, span_id, whole
LIMIT 1 BY ${PICK}`;

/**
 * The span is chosen first and its text read after: a sort that carried the texts, or the
 * attributes they are in, would hold every one of a trace to keep one.
 */
const TEXTS_SQL_PG = `
SELECT
    ${PICK}, span_id, part,
    CASE part WHEN 'all' THEN whole WHEN 'end' THEN right(whole, most) ELSE left(whole, most) END AS text
FROM (
    SELECT
        *,
        CASE
            WHEN length(whole) <= most THEN 'all'
            WHEN whole LIKE '{%' OR (side = 'in' AND whole ~ '^\\[[^A-Za-z]') THEN 'end'
            ELSE 'start'
        END AS part
    FROM (
        SELECT
            ${PICK}, span_id,
            CASE WHEN by_agent = 0 THEN own WHEN side = 'in' THEN ${firstOfPg(ASKED_NAMES)} ELSE ${firstOfPg(ANSWERED_NAMES)} END AS whole,
            (CASE WHEN side = 'in' THEN {input:UInt32} ELSE {output:UInt32} END)::int AS most
        FROM (
            SELECT DISTINCT ON (${PICK}) *
            FROM (
                SELECT
                    trace_id, span_id, (layer = 'agent')::int AS by_agent, side, at, own,
                    CASE WHEN layer = 'agent' THEN attributes END AS attributes
                FROM telemetry.spans
                CROSS JOIN LATERAL (VALUES
                    ('in', start_time, prompt),
                    ('out', -(start_time + duration_ns), completion)
                ) AS words (side, at, own)
                WHERE workspace_id = {workspace_id:String}
                  AND trace_id = ANY ({trace_ids:Array(String)})
                  AND ((layer = 'llm' AND own <> '')
                       OR (layer = 'agent' AND attributes ?| CASE side WHEN 'in' THEN ARRAY['${ASKED_NAMES.join("', '")}'] ELSE ARRAY['${ANSWERED_NAMES.join("', '")}'] END
                           AND CASE side WHEN 'in' THEN ${firstOfPg(ASKED_NAMES)} ELSE ${firstOfPg(ANSWERED_NAMES)} END <> ''))
                UNION ALL
                SELECT trace_id, span_id, 0, side, at, own, NULL
                FROM telemetry.logs
                CROSS JOIN LATERAL (VALUES
                    ('in', timestamp, prompt),
                    ('out', -timestamp, completion)
                ) AS words (side, at, own)
                WHERE workspace_id = {workspace_id:String}
                  AND trace_id = ANY ({trace_ids:Array(String)})
                  AND trace_id <> ''
                  AND own <> ''
            ) AS said
            ORDER BY ${PICK}, at, span_id, own
        ) AS chosen
        OFFSET 0
    ) AS texts
    OFFSET 0
) AS parts`;

interface TextRow {
  trace_id: string;
  side: "in" | "out";
  by_agent: number;
  span_id: string;
  part: StoredText["part"];
  text: string;
}

/** In seconds. The page is complete without them, and says so. */
const TIMEOUT_S = 10;

/** By trace. One that is not in the map has recorded no words. */
export async function queryTurnTexts(ch: ScopedClickHouse, traceIds: string[]): Promise<Map<string, TurnText>> {
  if (traceIds.length === 0) return new Map();
  const rows = await ch.queryRows<TextRow>(
    forStore(TEXTS_SQL, TEXTS_SQL_PG),
    { trace_ids: traceIds, input: INPUT_CHARS, output: OUTPUT_CHARS },
    TIMEOUT_S,
  );
  const byTrace = Map.groupBy(rows, (row) => row.trace_id);
  return new Map(
    [...byTrace].map(([traceId, texts]) => {
      const of = (side: TextRow["side"], agent: number): StoredText | null => {
        const row = texts.find((text) => text.side === side && Number(text.by_agent) === agent);
        return row ? { text: row.text, part: row.part, spanId: row.span_id } : null;
      };
      return [traceId, readTurn({ agent: of("in", 1), call: of("in", 0) }, { agent: of("out", 1), call: of("out", 0) })];
    }),
  );
}
