import "server-only";
import type { WorkspaceData } from "@/server/data";

/**
 * The answer of `/app/logs/line`, once it is known whose data to read: the half
 * of that route a test can drive without a session. Another workspace's line is
 * the 404 that a line nobody has is, so an id cannot be used to ask whether it
 * exists somewhere.
 */
export async function logLineResponse(data: WorkspaceData, id: string): Promise<Response> {
  const headers = { "cache-control": "no-store" };
  const found = await data.getLogLine(id);
  return found ? Response.json(found, { headers }) : new Response(null, { status: 404, headers });
}
