import "server-only";
import type { FixesPage, FixPage } from "@/lib/fix-types";
import { listNotificationChannels } from "@/server/alerts";
import { theLinear } from "@/server/linear/connect";
import { readConnection } from "@/server/linear/store";
import { queryRows } from "@/server/postgres";
import type { SessionContext } from "@/server/session";
import { usesSlack } from "@/server/slack/connect";
import { readPanel } from "@/server/slack/store";
import { isOwner } from "./access";
import { seenEnvironments } from "./environments";
import { shownPatch } from "./patch";
import { fixContext, fixerState } from "./providers";
import * as store from "./store";
import { withTickets } from "./tickets";

/** Everything the two pages draw, for a session in live mode. */
export async function loadFixesPage(session: SessionContext): Promise<FixesPage> {
  const { workspaceId } = session;
  const linearNow = theLinear();
  const [requests, settings, seen, channels, connections, linear, slack, state, owner] = await Promise.all([
    store.listRequests(workspaceId, queryRows).then((requests) => withTickets(workspaceId, requests, linearNow)),
    store.readSettings(workspaceId, queryRows),
    // It reads a day of spans, and the list of requests is worth showing without it.
    seenEnvironments(fixContext(workspaceId)).catch((error) => {
      console.error("[fixes] the environments could not be read:", error);
      return { environments: [], unnamedServices: [] };
    }),
    listNotificationChannels(workspaceId, queryRows),
    store.listConnections(workspaceId, queryRows),
    linearNow.available() ? readConnection(workspaceId, queryRows).then((connection) => ({ connection })) : null,
    usesSlack(workspaceId) ? readPanel(workspaceId, session.userId, queryRows) : null,
    fixerState(workspaceId),
    isOwner(session, queryRows),
  ]);
  return {
    requests,
    settings,
    ...seen,
    channels: channels.map(({ id, name, kind }) => ({ id, name, isSlack: kind === "slack_webhook" })),
    connections: connections.map(({ id, account, connectedAt }) => ({ id, account, connectedAt })),
    linear,
    slack,
    ...state,
    isOwner: owner,
  };
}

/** Null for an id that is not one of this workspace's, whether it exists or not. */
export async function loadFixPage(session: SessionContext, id: string): Promise<FixPage | null> {
  const { workspaceId } = session;
  if (!isFixId(id)) return null;
  const [[request], state, owner] = await Promise.all([
    store.loadRequest(workspaceId, id, queryRows).then((request) => withTickets(workspaceId, request ? [request] : [], theLinear())),
    fixerState(workspaceId),
    isOwner(session, queryRows),
  ]);
  if (!request) return null;
  // Kept as the agent wrote it, because it has to fit the code. A line it takes away can hold a key, so that is hidden here.
  const result = request.result && { ...request.result, patch: shownPatch(request.result.patch) };
  return { request: { ...request, result }, ...state, isOwner: owner };
}

/** Anything can stand in an address or an action's arguments. */
export const isFixId = (id: unknown): id is string => typeof id === "string" && /^fix_[0-9a-f]{16}$/.test(id);
