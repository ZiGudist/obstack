import "server-only";
import { toolsOf, type Tool } from "@/lib/tools";
import { listNotificationChannels } from "@/server/alerts";
import { fixerState } from "@/server/fixes/providers";
import { listConnections } from "@/server/fixes/store";
import { fixesOn } from "@/server/fixes/switch";
import { theLinear } from "@/server/linear/connect";
import { readConnection } from "@/server/linear/store";
import { queryRows } from "@/server/postgres";

/** Which tools this workspace has connected. It reads our own rows and asks none of the tools. */
export async function readTools(workspaceId: string): Promise<Tool[]> {
  const [channels, horus] = await Promise.all([listNotificationChannels(workspaceId, queryRows), fixesOn() ? readHorusTools(workspaceId) : null]);
  return toolsOf({ horus, slack: channels.filter(({ kind }) => kind === "slack_webhook").map(({ name, enabled }) => ({ name, enabled })) });
}

async function readHorusTools(workspaceId: string) {
  const [linear, accounts, { fixer }] = await Promise.all([
    theLinear().available() ? readConnection(workspaceId, queryRows).then((connection) => ({ connection })) : null,
    listConnections(workspaceId, queryRows),
    fixerState(workspaceId),
  ]);
  return { linear, github: fixer === "not_connected" ? null : { accounts: accounts.map(({ account }) => account), isIncluded: fixer !== "not_included" } };
}
