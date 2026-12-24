import { createHash, timingSafeEqual } from "node:crypto";
import { getAgentModel } from "@/server/agent/provider";
import { workspacesWithAlerts } from "@/server/agent/store";
import { investigateAlerts } from "@/server/agent/turn";
import { dataMode } from "@/server/data";
import { queryRows } from "@/server/postgres";

export const maxDuration = 300;

/**
 * Looks into waiting alerts when nobody has the product open. A scheduler calls
 * it with `Authorization: Bearer $CRON_SECRET`, the usage report's own rule.
 * Nothing in the repository calls it yet: turning it on is a deployment choice,
 * because every alert it takes is a paid model run.
 */
export async function GET(request: Request): Promise<Response> {
  if (dataMode === "mock" || !getAgentModel().available()) {
    return Response.json({ investigated: 0, reason: "this deployment has no agent" });
  }
  if (!isCron(request.headers.get("authorization"))) return new Response(null, { status: 401 });

  const workspaces = await workspacesWithAlerts(5, queryRows);
  const taken = await Promise.all(
    workspaces.map((id) =>
      investigateAlerts(id, 1).catch((error) => {
        console.error("[agent] investigation failed:", error);
        return 0;
      }),
    ),
  );
  return Response.json({ investigated: taken.reduce((sum, n) => sum + n, 0) });
}

function isCron(authorization: string | null): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret || !authorization) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(authorization), digest(`Bearer ${secret}`));
}
