import "server-only";
import { homeHealth, horusLead, type HomeHealth, type HomeLead } from "@/lib/home-health";
import { readInbox } from "@/server/agent/store";
import { forWorkspace } from "@/server/clickhouse";
import type { WorkspaceData } from "@/server/data";
import { listRequests } from "@/server/fixes/store";
import { fixesOn } from "@/server/fixes/switch";
import { listIncidents } from "@/server/incidents";
import { queryRows } from "@/server/postgres";
import { whoReports } from "@/server/queries/infra";
import { listIssues } from "@/server/queries/issues";
import type { SessionContext } from "@/server/session";

/**
 * What the agent-led home says and shows: the reads the other pages already make, one
 * more small one where no app sends anything, and no model call.
 */
export async function readHomeHealth({ workspaceId, userId }: SessionContext, data: WorkspaceData): Promise<HomeHealth> {
  const [inbox, { incidents }, { issues, total }, { requests }, horus] = await Promise.all([
    readInbox(workspaceId, userId, queryRows),
    listIncidents(workspaceId, queryRows),
    listIssues(forWorkspace(workspaceId)),
    data.getOverview(),
    openAtHorus(workspaceId),
  ]);
  return homeHealth({
    inbox: inbox.items,
    incidents,
    issues,
    issuesCut: total > issues.length,
    horus,
    requests,
    infra: requests === 0 ? await whoReports(forWorkspace(workspaceId)) : null,
    nowMs: Date.now(),
  });
}

const openAtHorus = async (workspaceId: string) => (fixesOn() ? listRequests(workspaceId, queryRows) : []);

/** The same words for the dashboard, which has no other sentence to say them in. */
export const readHorusLead = async (workspaceId: string): Promise<HomeLead | null> => horusLead(await openAtHorus(workspaceId));
