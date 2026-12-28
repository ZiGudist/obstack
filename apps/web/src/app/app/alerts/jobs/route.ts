import { forWorkspace } from "@/server/clickhouse";
import { dataMode } from "@/server/data";
import { jobsSeen } from "@/server/queries/jobs";
import { getSessionContext } from "@/server/session";
import { unlessLate } from "@/server/telemetry-store";

/**
 * The jobs that the rule form offers: every name that the root of a trace had, with the last
 * time it ran. It answers null when reading them takes too long, and the name is typed then. A
 * read of its own for the same reasons as `../attributes/route.ts`.
 */
export async function GET(): Promise<Response> {
  if (dataMode === "mock") {
    console.error("[alerts] jobs listed in mock mode — the demo has no rule form");
    return new Response(null, { status: 404 });
  }
  const session = await getSessionContext();
  if (!session) return new Response(null, { status: 401 });
  const jobs = await unlessLate(jobsSeen(forWorkspace(session.workspaceId)));
  return Response.json(jobs, { headers: { "cache-control": "no-store" } });
}
