import { isCron } from "@/server/cron";
import { dataMode } from "@/server/data";
import { tick } from "@/server/fixes/lifecycle";
import { fixesOn } from "@/server/fixes/switch";

export const maxDuration = 300;

/**
 * One turn of the fixes: looks at the workspaces that watch, moves on what is running, and ends
 * what nobody answered. A scheduler calls it every five minutes (`apps/web/vercel.json`) with
 * `Authorization: Bearer $CRON_SECRET`. A missed or a doubled call does no harm: everything it
 * does is claimed in the database first.
 *
 * A server without Fixes and the demo answer before the secret is asked for: they are built from
 * the same `vercel.json`, so their scheduler calls too.
 */
export async function GET(request: Request): Promise<Response> {
  if (!fixesOn()) return Response.json({ ran: false, reason: "Fixes is off on this server" });
  if (dataMode === "mock") return Response.json({ ran: false, reason: "this deployment has no workspaces" });
  if (!isCron(request)) return new Response(null, { status: 401 });
  return Response.json({ ran: true, ...(await tick()) }, { headers: { "cache-control": "no-store" } });
}
