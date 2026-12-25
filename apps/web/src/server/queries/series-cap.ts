import "server-only";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { METRIC_LIST_TIMEOUT_S } from "@/server/queries/metrics";
import { forStore, unlessLate } from "@/server/telemetry-store";

/**
 * How many series `metric_series` currently counts as active for this
 * workspace, against `WorkspaceUsage.seriesLimit` (`server/usage.ts`) — "last_seen within the current UTC day" (packet §2), the exact
 * definition and UTC boundary `write.go`'s boot reconciliation
 * (`selectActiveSeries`) reads at startup. Never estimated (packet §2's
 * honest-UI rule): a real count over the real table, never derived from the
 * health counters or guessed from a drop having happened in the past.
 *
 * Same merge discipline as `queries/metrics.ts`'s `CATALOG_SQL` (never FINAL,
 * never a bare SELECT): the inner query groups by the table's full physical
 * merge key (D374 — `workspace_id, name, series_hash, type, unit, service`)
 * and finalizes `last_seen`'s own aggregate before the outer query filters by
 * the UTC day and counts the true series identity, `series_hash`.
 */
const ACTIVE_SERIES_SQL = `
SELECT toString(count(DISTINCT series_hash)) AS active
FROM (
    SELECT workspace_id, name, series_hash, toString(type) AS type, unit, service,
           max(last_seen) AS last_seen
    FROM obstack.metric_series
    WHERE workspace_id = {workspace_id:String}
    GROUP BY workspace_id, name, series_hash, type, unit, service
)
WHERE last_seen >= toStartOfDay(now('UTC'))`;

const ACTIVE_SERIES_SQL_PG = `
SELECT count(*)::text AS active
FROM telemetry.metric_series
WHERE workspace_id = {workspace_id:String}
  AND last_seen >= telemetry.utc_day_start(0)`;

/** The count for a page that opens without it: null when it took too long. */
export const activeSeriesInTime = (ch: ScopedClickHouse) => unlessLate(activeSeriesCount(ch, METRIC_LIST_TIMEOUT_S));

export async function activeSeriesCount(ch: ScopedClickHouse, timeoutSeconds?: number): Promise<number> {
  const [row] = await ch.queryRows<{ active: string }>(forStore(ACTIVE_SERIES_SQL, ACTIVE_SERIES_SQL_PG), {}, timeoutSeconds);
  return Number(row?.active ?? 0);
}
