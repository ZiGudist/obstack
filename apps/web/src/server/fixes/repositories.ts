import "server-only";
import type { Repository } from "@/lib/fix-types";
import type { QueryRows } from "@/server/postgres";
import { listConnections } from "./store";
import type { CodeHost } from "./types";

/** The repositories that a workspace can choose from. Read from the code host each time, because only its answer of now counts. */
export async function repositoriesOf(workspaceId: string, host: CodeHost, query: QueryRows): Promise<Repository[]> {
  const connections = await listConnections(workspaceId, query);
  const lists = await Promise.allSettled(
    connections.map(async ({ id, installationId, hostUserId }) => (await host.repositories(installationId, hostUserId)).map((repository) => ({ ...repository, connectionId: id }))),
  );
  const failed = lists.filter((list) => list.status === "rejected");
  // One account that took the app away does not hide the others.
  if (failed.length > 0 && failed.length === lists.length) throw failed[0].reason;
  for (const { reason } of failed) console.error("[fixes] the repositories of one connection could not be read:", reason);
  return lists.flatMap((list) => (list.status === "fulfilled" ? list.value : []));
}
