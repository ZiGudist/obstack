import { after } from "next/server";
import { readInbox } from "@/server/agent/store";
import { investigateAlerts, watchState } from "@/server/agent/turn";
import { dataMode } from "@/server/data";
import { queryRows } from "@/server/postgres";
import { isFromThisApp } from "@/server/same-origin";
import { getSessionContext } from "@/server/session";

/** One investigation runs after the answer has gone out. Two in a row could outlive this limit; the next poll takes the next alert. */
export const maxDuration = 300;

/**
 * The bell. It answers with this workspace's alerts and what the agent found,
 * then looks into any alert nobody has. POST, because asking may spend a run.
 */
export async function POST(request: Request): Promise<Response> {
  if (dataMode === "mock") return new Response(null, { status: 404 });
  if (!isFromThisApp(request.headers)) return new Response(null, { status: 403 });
  const session = await getSessionContext();
  if (!session) return new Response(null, { status: 401 });

  const { workspaceId, userId } = session;
  const [inbox, watch] = await Promise.all([readInbox(workspaceId, userId, queryRows), watchState(workspaceId)]);
  if (watch === "on") {
    after(() => investigateAlerts(workspaceId, 1).catch((error) => console.error("[agent] investigation failed:", error)));
  }
  return Response.json({ ...inbox, watch }, { headers: { "cache-control": "no-store" } });
}
