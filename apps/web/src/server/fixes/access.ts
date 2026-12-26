import "server-only";
import type { QueryRows } from "@/server/postgres";
import type { SessionContext } from "@/server/session";
import { FixRefusal } from "./types";

/**
 * An owner is somebody whose own row in the session's organization says so. Asked again in
 * every action that needs one: a page that hides a button protects nothing, and a role can
 * change while the page is open.
 */
export async function isOwner(session: Pick<SessionContext, "userId" | "orgId" | "workspaceId">, query: QueryRows): Promise<boolean> {
  const rows = await query(
    `SELECT 1 FROM "member" m JOIN workspaces w ON w.org_id = m."organizationId"
      WHERE m."userId" = $1 AND m."organizationId" = $2 AND w.id = $3 AND m.role = 'owner' LIMIT 1`,
    [session.userId, session.orgId, session.workspaceId],
  );
  return rows.length > 0;
}

/** The same question about somebody who is not here to ask it: they clicked earlier, and what they asked for is done now. */
export async function isStillOwner(workspaceId: string, userId: string, query: QueryRows): Promise<boolean> {
  const rows = await query(
    `SELECT 1 FROM "member" m JOIN workspaces w ON w.org_id = m."organizationId" WHERE w.id = $1 AND m."userId" = $2 AND m.role = 'owner' LIMIT 1`,
    [workspaceId, userId],
  );
  return rows.length > 0;
}

export const NOT_OWNER = "Only an owner of this workspace can do that.";

export async function requireOwner(session: SessionContext, query: QueryRows): Promise<void> {
  if (!(await isOwner(session, query))) throw new FixRefusal(NOT_OWNER);
}
