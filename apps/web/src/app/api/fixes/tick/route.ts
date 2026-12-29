import { isCron } from "@/server/cron";
import { dataMode } from "@/server/data";
import { tick, windDown } from "@/server/fixes/lifecycle";
import { requestDeps } from "@/server/fixes/providers";
import { fixesOn, fixesWasSetUp } from "@/server/fixes/switch";

export const maxDuration = 300;

const NO_STORE = { headers: { "cache-control": "no-store" } };

/**
 * One turn of the fixes: looks at the workspaces that watch, moves on what is running, and ends
 * what nobody answered. A scheduler calls it every five minutes (`deploy/vercel/web.vercel.json`) with
 * `Authorization: Bearer $CRON_SECRET`. A missed or a doubled call does no harm: everything it
 * does is claimed in the database first.
 *
 * On a server without Horus this is an address that does not exist, for everybody but the
 * scheduler. Where Horus was set up before, the scheduler's call ends what is still open.
 */
export async function GET(request: Request): Promise<Response> {
  if (!fixesOn()) {
    if (dataMode === "mock" || !isCron(request)) return new Response(null, { status: 404 });
    return Response.json({ ran: false, ...(fixesWasSetUp() ? await windDown(requestDeps()) : {}) }, NO_STORE);
  }
  // The demo answers before the secret is asked for: it is built from the same folder and may have the same schedule.
  if (dataMode === "mock") return Response.json({ ran: false, reason: "this deployment has no workspaces" });
  if (!isCron(request)) return new Response(null, { status: 401 });
  return Response.json({ ran: true, ...(await tick(requestDeps())) }, NO_STORE);
}
