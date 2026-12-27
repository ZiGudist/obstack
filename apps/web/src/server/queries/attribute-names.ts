import "server-only";
import { LONG_TEXT, suggestedNames } from "@/lib/attribute-names";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { forStore, unlessLate } from "@/server/telemetry-store";

/**
 * How many spans are looked at: the newest of the window, and never more, so a month
 * costs what an hour does. With 1.2 million spans of one workspace on one CPU of Postgres
 * that took 10 ms, and 70 where every span carried 20 kB and nothing was in memory.
 */
const SPANS = 2_000;
/** A sender can make up any number of names. The rarest are left where they are. */
const NAMES = 1_000;
/** In seconds. The field works without the names, so nobody waits for them longer. */
const TIMEOUT_S = 2;

/**
 * Of a long value only the start is compared: it is a text by then, whatever follows.
 *
 * ClickHouse has the spans by trace and not by time. To find the newest it reads
 * the times of the window, 8 bytes a span, and the attributes only where one of them is.
 */
const NAMES_SQL = `
SELECT
    name,
    toString(sum(n))     AS spans,
    toString(count())    AS values,
    max(length)          AS longest
FROM (
    SELECT
        name,
        leftUTF8(whole, {compared:UInt32}) AS value,
        lengthUTF8(value)                  AS length,
        count()                            AS n
    FROM (
        SELECT attributes
        FROM obstack.spans
        WHERE workspace_id = {workspace_id:String}
          AND start_time >= now() - toIntervalHour({window_hours:UInt32})
        ORDER BY start_time DESC
        LIMIT {spans:UInt32}
    )
    ARRAY JOIN mapKeys(attributes) AS name, mapValues(attributes) AS whole
    WHERE whole != ''
    GROUP BY name, value
)
GROUP BY name
ORDER BY sum(n) DESC, name
LIMIT {names:UInt32}`;

const NAMES_SQL_PG = `
SELECT
    name,
    sum(n)::text         AS spans,
    count(*)::text       AS values,
    max(length(value))   AS longest
FROM (
    SELECT
        attribute.name COLLATE pg_c_utf8                              AS name,
        left(attribute.whole, {compared:UInt32}::int) COLLATE pg_c_utf8 AS value,
        count(*)                                                      AS n
    FROM (
        SELECT attributes
        FROM telemetry.spans
        WHERE workspace_id = {workspace_id:String}
          AND start_time >= telemetry.seconds_ago({window_hours:UInt32} * 3600)
        ORDER BY start_time DESC
        LIMIT {spans:UInt32}
    ) AS newest, jsonb_each_text(newest.attributes) AS attribute(name, whole)
    WHERE attribute.whole <> ''
    GROUP BY 1, 2
) AS used
GROUP BY name
ORDER BY sum(n) DESC, name
LIMIT {names:UInt32}`;

interface NameRowSql {
  name: string;
  spans: string;
  values: string;
  longest: number;
}

/** The names to offer (`suggestedNames` has the rule). None when the store did not answer in time. */
export async function queryAttributeNames(ch: ScopedClickHouse, windowHours: number): Promise<string[]> {
  const rows = await unlessLate(
    ch.queryRows<NameRowSql>(
      forStore(NAMES_SQL, NAMES_SQL_PG),
      { window_hours: windowHours, spans: SPANS, names: NAMES, compared: LONG_TEXT + 1 },
      TIMEOUT_S,
    ),
  );
  return suggestedNames(
    (rows ?? []).map(({ name, spans, values, longest }) => ({ name, spans: Number(spans), values: Number(values), longest: Number(longest) })),
  );
}
