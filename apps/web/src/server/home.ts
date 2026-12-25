import "server-only";
import { homeHealth, type HomeHealth } from "@/lib/home-health";
import { readInbox } from "@/server/agent/store";
import { forWorkspace } from "@/server/clickhouse";
import type { WorkspaceData } from "@/server/data";
import { listIncidents } from "@/server/incidents";
import { queryRows } from "@/server/postgres";
import { whoReports } from "@/server/queries/infra";
import { listIssues } from "@/server/queries/issues";
import type { SessionContext } from "@/server/session";

/**
 * What the agent-led home says and shows: four reads the other pages already make, a
 * fifth and small one where no app sends anything, and no model call.
 */
export async function readHomeHealth({ workspaceId, userId }: SessionContext, data: WorkspaceData): Promise<HomeHealth> {
  const [inbox, { incidents }, { issues, total }, { requests }] = await Promise.all([
    readInbox(workspaceId, userId, queryRows),
    listIncidents(workspaceId, queryRows),
    listIssues(forWorkspace(workspaceId)),
    data.getOverview(),
  ]);
  return homeHealth({
    inbox: inbox.items,
    incidents,
    issues,
    issuesCut: total > issues.length,
    requests,
    infra: requests === 0 ? await whoReports(forWorkspace(workspaceId)) : null,
    nowMs: Date.now(),
  });
}
