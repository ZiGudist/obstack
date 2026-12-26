/** The words and numbers of a server's page (`components/infra/ServerView.tsx`), and where its lines lead. Client-safe. */
import { fmtByteRate, fmtTick, fmtUptime } from "./format";
import { count, minuteUtc } from "./infra-words";
import { EMPTY_LOGS_FILTERS, logsHref, logsSearchString, MAX_SPAN_MS, spanLabel, type LogSpan } from "./logs-filter";
import { METRIC_MINUTES_KEPT_DAYS } from "./metrics-types";
import { SERVER_RANGES, type ContainerHistory, type ServerPage, type ServerRange, type ServerWindow } from "./server-history";

export type HistoryUnit = "share" | "percent" | "load" | "bytes" | "rate";

const percent = (v: number): string => `${v < 10 ? Number(v.toFixed(1)) : Math.round(v)}%`;

/** A number of a chart, on its axis, in its table and under the pointer. */
export function historyValue(v: number | null, unit: HistoryUnit): string {
  if (v === null) return "—";
  switch (unit) {
    case "share":
      return percent(v * 100);
    case "percent":
      return percent(v);
    case "load":
      return String(Number(v.toFixed(2)));
    case "bytes":
      return fmtTick(v, "By");
    case "rate":
      return fmtByteRate(v);
  }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The time of a point, UTC as everywhere. In a week every clock time is there seven times, so it has its day. */
export function historyTime(atS: number, range: ServerRange): string {
  const at = new Date(atS * 1000);
  const clock = at.toISOString().slice(11, 16);
  return range === "7d" ? `${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]} ${clock}` : clock;
}

export const windowSpan = (window: ServerWindow): LogSpan => ({ fromMs: window.at[0] * 1000, toMs: window.untilS * 1000 });

/** The line under the server's name. */
export function stateLine({ lastSeen, quiet, history }: ServerPage): string {
  if (quiet) return `quiet since ${minuteUtc(lastSeen)}. The charts end there.`;
  const parts = [`last seen ${lastSeen.slice(11, 16)} UTC`];
  if (history.uptimeSeconds !== null) parts.push(`up ${fmtUptime(history.uptimeSeconds)}`);
  if (history.cores !== null) parts.push(count(history.cores, "core"));
  return parts.join(" · ");
}

/** What the charts show and how, once for all of them. */
export function windowLine(window: ServerWindow): string {
  const point = window.bucketMinutes === 60 ? "an hour" : window.bucketMinutes === 1 ? "a minute" : `${window.bucketMinutes} minutes`;
  const kept =
    window.bucketMinutes > SERVER_RANGES[window.range].bucketMinutes ? `, because that is what is kept after ${METRIC_MINUTES_KEPT_DAYS} days` : "";
  return `${spanLabel(windowSpan(window))}. Each point is the average of ${point}${kept}. The highest is a single reading, and for traffic the highest point.`;
}

/** What happened to the containers, before their charts. */
export function containerLines({ stopped, restarted, quietSinceS }: ContainerHistory): string[] {
  const minute = (atS: number) => minuteUtc(`${new Date(atS * 1000).toISOString().slice(0, 16)}Z`);
  if (quietSinceS !== null) return [`No numbers about its containers since ${minute(quietSinceS)}. Look at the collector that reads Docker.`];
  return [
    ...stopped.map((c) => `${c.name} stopped, last seen ${minute(c.sinceS)}.`),
    ...restarted.map((c) => `${c.name} restarted ${count(c.times, "time")}.`),
  ];
}

/**
 * The same window on the logs page, for this server. That page takes a day at most,
 * so of a week it gets the day that ends with the newest line shown here.
 */
export function serverLogsHref(host: string, window: ServerWindow, errorsOnly: boolean, newestMs?: number): string {
  const span = windowSpan(window);
  const toMs = span.toMs - span.fromMs > MAX_SPAN_MS && newestMs !== undefined ? Math.min(span.toMs, newestMs + 60_000) : span.toMs;
  return logsHref(
    logsSearchString({
      ...EMPTY_LOGS_FILTERS,
      host,
      sev: errorsOnly ? "error" : EMPTY_LOGS_FILTERS.sev,
      span: { fromMs: Math.max(span.fromMs, toMs - MAX_SPAN_MS), toMs },
    }),
  );
}
