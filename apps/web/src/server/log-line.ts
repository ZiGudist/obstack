import "server-only";
import { parseListClock, parseLogsUrl, toLogFilter } from "@/lib/logs-filter";
import type { WorkspaceData } from "@/server/data";

const headers = { "cache-control": "no-store" };

/**
 * The answer of `/app/logs/line`, once it is known whose data to read: the half
 * of that route a test can drive without a session. Another workspace's line is
 * the 404 that a line nobody has is, so an id cannot be used to ask whether it
 * exists somewhere.
 */
export async function logLineResponse(data: WorkspaceData, id: string): Promise<Response> {
  const found = await data.getLogLine(id);
  return found ? Response.json(found, { headers }) : new Response(null, { status: 404, headers });
}

/** The answer of `/app/logs/older`, the same way: the lines after `after`, or a 400 when that or the clock is not one of the list's. */
export async function olderLogsResponse(data: WorkspaceData, params: URLSearchParams): Promise<Response> {
  const nowMs = parseListClock(params.get("now"));
  const filter = toLogFilter(parseLogsUrl(Object.fromEntries(params)));
  const found = nowMs === null ? undefined : await data.olderLogs(filter, params.get("after") ?? "", nowMs);
  return found ? Response.json(found, { headers }) : new Response(null, { status: 400, headers });
}
