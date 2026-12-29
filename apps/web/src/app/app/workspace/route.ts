import { dataMode } from "@/server/data";
import { getSessionContext } from "@/server/session";

/** Which workspace the session reads now, for a tab that was drawn before a switch in another one (`DrawnWorkspace`). */
export async function GET(): Promise<Response> {
  if (dataMode === "mock") return new Response(null, { status: 404 });
  const session = await getSessionContext();
  if (!session) return new Response(null, { status: 401 });
  return Response.json({ workspaceId: session.workspaceId }, { headers: { "cache-control": "no-store" } });
}
