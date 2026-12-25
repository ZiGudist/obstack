import "server-only";
import type { ScopedClickHouse } from "@/server/clickhouse";
import type { QueryRows } from "@/server/postgres";
import { queryTopSender, type TopSender } from "@/server/queries/top-sender";
import { getUsage, periodEnd, resetsOn } from "@/server/usage";

const HOUR_MS = 3_600_000;

/** The two full hours before the one that is running, in UTC like the ledger's own (0005_metering.sql). */
const FULL_HOURS_SQL = `
  SELECT l.period_start, l.spans, l.logs, h.this_hour - INTERVAL '1 hour' AS last_hour, now() AS now
    FROM (SELECT date_trunc('hour', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS this_hour) h
    JOIN usage_ledger l
      ON l.workspace_id = $1
     AND l.period_start >= h.this_hour - INTERVAL '2 hours'
     AND l.period_start < h.this_hour`;

type HourRow = { period_start: Date; spans: string; logs: string; last_hour: Date; now: Date };

/**
 * The events of the last full hour. Null when the hour before it has none: then the
 * sending began somewhere in the last one, and less than an hour was measured.
 */
async function lastFullHour(
  workspaceId: string,
  query: QueryRows,
): Promise<{ from: Date; events: number; now: Date } | null> {
  const rows = await query<HourRow>(FULL_HOURS_SQL, [workspaceId]);
  if (rows.length < 2) return null;
  const last = rows.find((row) => row.period_start.getTime() === row.last_hour.getTime());
  return last ? { from: last.last_hour, events: Number(last.spans) + Number(last.logs), now: last.now } : null;
}

const count = (n: number) => n.toLocaleString("en-US");

function inAbout(hours: number): string {
  if (hours < 1) return "in less than an hour";
  if (hours < 1.5) return "in about an hour";
  return hours < 48 ? `in about ${Math.round(hours)} hours` : `in about ${Math.round(hours / 24)} days`;
}

/**
 * The ledger counts when a record arrived, the store has the record's own time. If the
 * store has less than half of what arrived in that hour, the two are about different
 * records, and what it shows says nothing about who used the events.
 */
function whoSends(top: TopSender | null, events: number): string {
  if (!top || top.total * 2 < events) return "";
  const from = top.service ? `from ${top.service}` : "without a service name";
  return ` The most came ${from}: ${count(top.records)} ${top.kind === "logs" ? "log records" : "spans"}.`;
}

/**
 * What Connections says when the plan's events are used up before the month is over, at
 * the rate of the last full hour; null when they last, when no plan applies, and when
 * they are used up already, which the banner says.
 *
 * Two reads by key answer that. Only a workspace that is running out pays for the third,
 * which finds what sends the most.
 */
export async function getEventOutlook(
  workspaceId: string,
  query: QueryRows,
  ch: ScopedClickHouse,
): Promise<string | null> {
  const [usage, hour] = await Promise.all([getUsage(workspaceId, query), lastFullHour(workspaceId, query)]);
  if (usage.eventQuota === null || !hour || hour.events === 0) return null;

  const left = usage.eventQuota - usage.eventsUsed;
  const hours = left / hour.events;
  if (left <= 0 || hour.now.getTime() + hours * HOUR_MS >= periodEnd(usage.periodStart).getTime()) return null;

  const top = await queryTopSender(ch, hour.from).catch((error: unknown) => {
    console.error("[connections] what sends the most not read", error);
    return null;
  });
  return (
    `At the rate of the last full hour, ${count(hour.events)} events, this month's ${count(usage.eventQuota)} events ` +
    `are used up ${inAbout(hours)}. From then until ${resetsOn(usage.periodStart)}, obstack keeps only a sample.` +
    whoSends(top, hour.events)
  );
}
