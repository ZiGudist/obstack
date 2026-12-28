import { utcDay } from "./logs-filter";

export function fmtMs(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
}

export function fmtTokens(n: number): string {
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

export function fmtCost(usd: number): string {
  if (usd === 0) return "—";
  if (usd >= 1) return `$${usd.toFixed(2)}`;
  // A single model call often costs around a cent, so whole cents would print a
  // $0.0158 trace as $0.02 and its two calls as $0.0035 and $0.01, which do not
  // add up. Keep four decimals, less trailing zeros, but always show cents.
  if (usd >= 0.0001) return `$${usd.toFixed(4).replace(/0{1,2}$/, "")}`;
  // A real ingested trace can cost a few hundred-thousandths of a dollar, and
  // four decimals would print that as $0.0000 — a charge shown as free. Below
  // what 4dp can express, keep two significant digits instead of rounding a
  // real cost away to nothing.
  // capped at toFixed's own maximum, not at a display width — a cap of 10 would
  // print anything under $0.0000000001 as "$0.", the very lie this branch exists
  // to prevent.
  const decimals = Math.min(100, 1 - Math.floor(Math.log10(usd)));
  return `$${usd.toFixed(decimals).replace(/0+$/, "")}`;
}

/**
 * A rate per minute, in display form — the ONE formatter for it (D409), shared
 * by the service catalog, the service detail and the live map.
 *
 * Precision follows the magnitude, because a per-minute rate over a 24h window
 * gets very small: four spans all day really is 0.003/min, and one decimal
 * would print that as "0.0" — a service that sent spans, rendered as silent.
 * There is no `<0.01` floor either: we hold the number, so we print it (D13).
 * From a million on it is short, because the map's labels hold seven characters.
 *
 * The unit belongs to the CALL SITE — a table whose column header already says
 * "spans/min" would otherwise repeat it in every cell.
 */
export function fmtPerMin(n: number): string {
  if (n === 0) return "0";
  if (Math.round(n) >= 1_000_000) return fmtTokens(Math.round(n));
  if (n >= 10) return Math.round(n).toLocaleString("en-US");
  if (n >= 0.1) return n.toFixed(1);
  return n.toFixed(3);
}

/**
 * An age against an explicit reference clock (D50/D64) — the request's server
 * time in live mode, the mock clock in mock mode — sampled once per request by
 * the page and threaded down, exactly as `/app/logs` ages its rows.
 *
 * `nowMs` is REQUIRED, and a default is what this signature exists to refuse:
 * this file used to age every row against the mock clock, which sits in the
 * past of any ingested row, so every live trace rendered "just now" (measured,
 * D64). A `Date.now()` default would be the same lie inverted — every mock row
 * aged against the wall clock. Neither clock is right for both modes, so the
 * caller that knows the mode names it.
 */
export function timeAgo(iso: string, nowMs: number): string {
  const diff = nowMs - Date.parse(iso);
  const m = Math.floor(diff / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m ago`;
}

/** An instant to the minute, "2026-12-25 09:58 UTC". For the server: a page in the browser gets the text. */
export function asMinute(at: Date): string {
  return `${at.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** The same instant in few words, "25 Dec 09:58 UTC", for a list of recent ones. The full one belongs in its `title`. */
export const shortMinute = (iso: string): string =>
  Number.isNaN(Date.parse(iso)) ? iso : `${utcDay(Date.parse(iso))} ${iso.slice(11, 16)} UTC`;

/** A moment of the last day as an age, and an older one as a date. */
export const when = (iso: string, nowMs: number): string =>
  nowMs - Date.parse(iso) < 24 * 3_600_000 ? timeAgo(iso, nowMs) : asMinute(new Date(iso));

export function fmtClock(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}:${String(d.getUTCSeconds()).padStart(2, "0")}`;
}

/** How long a machine has been up, in its two largest units: "12d 4h", "3h 20m", "5m". */
export function fmtUptime(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const [days, hours] = [Math.floor(minutes / 1440), Math.floor((minutes % 1440) / 60)];
  if (days > 0) return `${days}d ${hours}h`;
  return hours > 0 ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}

/**
 * Bytes in the unit a reader of a container limit thinks in (D468): the same
 * binary units Kubernetes accepts on the manifest, so a "128 MiB memory limit"
 * on the infra page is the `128Mi` someone wrote.
 *
 * The unit steps rather than the number: a working set of 41 943 040 reads as
 * "40 MiB", not as "0.0 GiB". One decimal starts at GiB, where the whole-number
 * form would round a 1.7 GiB node down to the same "2 GiB" as a 2.4 GiB one.
 */
export function fmtBytes(n: number): string {
  if (n < 1024 ** 2) return `${Math.round(n / 1024)} KiB`;
  if (n < 1024 ** 3) return `${Math.round(n / 1024 ** 2)} MiB`;
  if (n < 1024 ** 4) return `${(n / 1024 ** 3).toFixed(1)} GiB`;
  return `${(n / 1024 ** 4).toFixed(1)} TiB`;
}

/** Bytes with a decimal where a whole number would hide a third of them: "480 KiB", but "1.4 MiB". */
function fineBytes(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let [n, i] = [bytes, 0];
  while (n >= 1024 && i < units.length - 1) [n, i] = [n / 1024, i + 1];
  return `${n < 10 && i > 0 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

/** Traffic: "480 KiB/s", "1.4 MiB/s". */
export function fmtByteRate(bytesPerSecond: number): string {
  return `${fineBytes(bytesPerSecond)}/s`;
}

/**
 * CPU in the unit the value was written in (D468): under a core, the millicores
 * of a `cpu: 550m` request; at or above one, the cores of `cpu: "2"`. Decimals
 * are trimmed rather than padded, so a 2-core limit is "2" and not "2.00".
 *
 * The unit belongs to the CALL SITE for cores exactly as it does for
 * `fmtPerMin` — "0.55 CPU limit" would be the sentence's job to spell, and
 * "550m" carries its own.
 */
export function fmtCores(n: number): string {
  if (n < 1) return `${Math.round(n * 1000)}m`;
  return String(Number(n.toFixed(2)));
}

/**
 * The part of a metric's unit that is a unit, or "". OpenTelemetry writes units
 * in UCUM, where "1" means a plain number and curly braces hold a note on what
 * was counted: `{restart}` is a plain number too, and `{request}/s` is "/s".
 *
 * The receiver writes the same units behind the numbers of an alert
 * (`unitSuffix`, services/ingest/internal/alerting/event_text.go), and
 * `testdata/unit-fixtures.json` there holds the two together.
 */
export function unitLabel(unit: string): string {
  const bare = unit.replace(/\{[^{}]*\}/g, "").replace(/\/$/, "");
  if (bare === "1") return "";
  return bare.startsWith("1/") ? bare.slice(1) : bare;
}

/** The unit of a chart's numbers: a rate of bytes is "By/s", and of plain things "/s". */
export function seriesUnit(unit: string, agg: string): string {
  return agg === "rate" ? `${unitLabel(unit)}/s` : unitLabel(unit);
}

/**
 * A number beside a chart's axis, short enough for the room there: 10 200 547 328
 * bytes are "9.5 GiB", and 1 250 000 of anything else is "1.25M". A billion is "G"
 * and not "B", because a dashboard card does not know its metric's unit, and "12B"
 * would read as twelve bytes.
 */
export function fmtTick(v: number, unit = ""): string {
  if (!Number.isFinite(v)) return "—";
  if (v < 0) return `-${fmtTick(-v, unit)}`;
  if (v >= 1024 && unitLabel(unit) === "By") return fineBytes(v);
  for (const [size, letter] of [[1e12, "T"], [1e9, "G"], [1e6, "M"], [1e3, "k"]] as const) {
    if (v >= size * (size === 1e3 ? 10 : 1)) return `${Number((v / size).toPrecision(4))}${letter}`;
  }
  return Number(v.toPrecision(4)).toLocaleString("en-US", { maximumFractionDigits: 20 });
}

/** A chart value: whole above a thousand, two decimals below it. */
export function fmtVal(v: number): string {
  if (!Number.isFinite(v)) return "—";
  return v.toLocaleString("en-US", { maximumFractionDigits: Math.abs(v) >= 1000 ? 0 : 2 });
}
