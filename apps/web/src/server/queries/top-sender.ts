import "server-only";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { forStore } from "@/server/telemetry-store";

/** The service and the kind of record that an hour has the most of. */
export interface TopSender {
  /** Empty when the records name no service. */
  service: string;
  kind: "spans" | "logs";
  records: number;
  /** Everything stored of that hour. */
  total: number;
}

const HOUR_S = 3_600;

const TOP_SENDER_SQL = `
SELECT service, kind, toString(n) AS records, toString(sum(n) OVER ()) AS total
FROM (
    SELECT toString(service) AS service, 'spans' AS kind, count() AS n
    FROM obstack.spans
    WHERE workspace_id = {workspace_id:String}
      AND start_time >= fromUnixTimestamp({from_s:UInt32})
      AND start_time <  fromUnixTimestamp({until_s:UInt32})
    GROUP BY service
    UNION ALL
    SELECT toString(service) AS service, 'logs' AS kind, count() AS n
    FROM obstack.logs
    WHERE workspace_id = {workspace_id:String}
      AND timestamp >= fromUnixTimestamp({from_s:UInt32})
      AND timestamp <  fromUnixTimestamp({until_s:UInt32})
    GROUP BY service
)
ORDER BY n DESC, service, kind
LIMIT 1`;

const TOP_SENDER_SQL_PG = `
SELECT service, kind, n::text AS records, (sum(n) OVER ())::text AS total
FROM (
    SELECT service, 'spans' AS kind, count(*) AS n
    FROM telemetry.spans
    WHERE workspace_id = {workspace_id:String}
      AND start_time >= {from_s:UInt32} * 1000000000
      AND start_time <  {until_s:UInt32} * 1000000000
    GROUP BY service
    UNION ALL
    SELECT service, 'logs' AS kind, count(*) AS n
    FROM telemetry.logs
    WHERE workspace_id = {workspace_id:String}
      AND timestamp >= {from_s:UInt32} * 1000000000
      AND timestamp <  {until_s:UInt32} * 1000000000
    GROUP BY service
) counted
ORDER BY n DESC, service, kind
LIMIT 1`;

/**
 * What sent the most in the hour that starts at `from`, by the records' own time. Null
 * when nothing of that hour is stored.
 *
 * It reads each row of one hour, over the index on workspace and time. The callers ask
 * it of a workspace that is on its way to its quota, and that quota bounds the rows.
 */
export async function queryTopSender(ch: ScopedClickHouse, from: Date): Promise<TopSender | null> {
  const from_s = from.getTime() / 1000;
  const [row] = await ch.queryRows<{ service: string; kind: TopSender["kind"]; records: string; total: string }>(
    forStore(TOP_SENDER_SQL, TOP_SENDER_SQL_PG),
    { from_s, until_s: from_s + HOUR_S },
  );
  return row ? { ...row, records: Number(row.records), total: Number(row.total) } : null;
}
