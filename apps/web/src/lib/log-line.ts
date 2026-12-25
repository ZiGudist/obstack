/**
 * One log line's address: the id `/app/logs` gives each row, the request that
 * opens it, and the one that reads on from it. Client-safe, because the row builds the request and the query
 * layer reads it.
 *
 * A stored line has no key, so its id is `<time in ns>-<trace id>-<print>-<n>`,
 * where the print is an md5 of what else the row shows (`queries/logs.ts`) and
 * `n` counts rows that agree on all of that, from 0. The trace id is there because it is
 * half of what ClickHouse needs to find the line without reading its day.
 */
const LINE_ID = /^(\d{1,19})-([^]*)-([0-9a-f]{32})-(\d{1,9})$/;

/** The last nanosecond both stores can hold. */
const MAX_NS = BigInt("9223372036854775807");

export interface LogLineKey {
  atNs: string;
  traceId: string;
  print: string;
  copy: number;
}

/** Null for anything that is not one of this surface's ids, whatever a caller sent. */
export function parseLogLineId(id: string): LogLineKey | null {
  const [, atNs, traceId, print, copy] = LINE_ID.exec(id) ?? [];
  if (atNs === undefined || BigInt(atNs) > MAX_NS) return null;
  return { atNs, traceId, print, copy: Number(copy) };
}

/** Where a row's details are read from. */
export function logLineHref(id: string): string {
  return `/app/logs/line?${new URLSearchParams({ id })}`;
}

/** `2026-08-09 13:39:41.165000000 UTC`: the time as stored, to the nanosecond. */
export function exactTime(atNs: string): string {
  const ns = BigInt(atNs);
  const second = BigInt(1_000_000_000);
  const day = new Date(Number(ns / second) * 1000).toISOString().slice(0, 19).replace("T", " ");
  return `${day}.${String(ns % second).padStart(9, "0")} UTC`;
}

/** The start of a long value, or the value itself. Never half of a character. */
export function cutText(text: string, limit = 300): string {
  if (text.length <= limit) return text;
  const high = text.charCodeAt(limit - 1);
  return text.slice(0, high >= 0xd800 && high <= 0xdbff ? limit - 1 : limit);
}

/**
 * What to say when an id fits more than one stored line. `shown` are the ones
 * that differ, each with its number of copies; `total` counts every stored line,
 * which can be more than were read.
 */
export function copiesNote(total: number, shown: readonly { copies: number }[]): string | null {
  if (total <= 1) return null;
  const read = shown.reduce((sum, line) => sum + line.copies, 0);
  const all = read === total;
  const first = all ? "" : ` These are the first ${read}.`;
  if (shown.length === 1) {
    return `This line is stored ${total} times${all ? ", the same in every field" : ""}.${first}`;
  }
  return `${total} stored lines share this time, trace, service, server, pod and text, so any of them can be this row.${first}`;
}
