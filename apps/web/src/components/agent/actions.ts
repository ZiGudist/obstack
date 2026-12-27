"use server";

import type { AgentProposal, AgentThread } from "@/lib/agent-types";
import * as store from "@/server/agent/store";
import { decideTicket } from "@/server/agent/tickets";
import { AlertRefusal, createAlertRule } from "@/server/alerts";
import { dataMode } from "@/server/data";
import { createIncident, IncidentRefusal } from "@/server/incidents";
import { queryRows, withTransaction } from "@/server/postgres";
import { getSessionContext, type SessionContext } from "@/server/session";

/**
 * What a person can do on the agent's page. Each call finds the workspace and
 * the person from the session itself, never from its arguments, and answers
 * null in the demo or when nobody is signed in.
 */
async function signedIn(): Promise<SessionContext | null> {
  return dataMode === "live" ? getSessionContext() : null;
}

/**
 * The click that makes a proposal real, and the only path from the agent to a
 * change. An incident and a rule go through the same functions the Incidents and
 * Alerts pages use, in one transaction with the proposal's own row, so it happens
 * once. A ticket is made at Linear, which `decideTicket` keeps at one.
 */
export async function decideProposal(id: string, approve: boolean): Promise<{ proposal: AgentProposal } | { refused: string } | null> {
  const session = await signedIn();
  if (!session) return null;
  const { workspaceId, userId } = session;
  const ticket = await decideTicket(session, id, approve);
  if (ticket) return ticket;
  try {
    return await withTransaction(async (query) => {
      const proposal = await store.lockProposal(workspaceId, userId, id, query);
      if (!proposal) return { refused: "This suggestion is gone." };
      if (proposal.status !== "pending") return { proposal };
      const status = approve ? ("approved" as const) : ("dismissed" as const);
      const made = !approve
        ? null
        : proposal.kind === "incident"
          ? await createIncident(workspaceId, proposal.input, query)
          : await createAlertRule(workspaceId, proposal.input, query);
      const resultId = made?.id ?? null;
      await store.settleProposal({ workspaceId, userId, id, status, resultId }, query);
      return { proposal: { ...proposal, status, resultId } };
    });
  } catch (failure) {
    if (failure instanceof IncidentRefusal || failure instanceof AlertRefusal) return { refused: failure.message };
    throw failure;
  }
}

export async function loadThread(id: string): Promise<AgentThread | null> {
  const session = await signedIn();
  return session && store.loadThread(session.workspaceId, session.userId, id, queryRows);
}

export async function deleteThread(id: string): Promise<boolean> {
  const session = await signedIn();
  return session !== null && store.deleteThread(session.workspaceId, session.userId, id, queryRows);
}

export async function setWatch(watch: boolean): Promise<void> {
  const session = await signedIn();
  if (session) await store.setWatchesAlerts(session.workspaceId, watch, queryRows);
}

export async function markSeen(): Promise<void> {
  const session = await signedIn();
  if (session) await store.markSeen(session.workspaceId, session.userId, queryRows);
}
