import "server-only";
import { LINK, type AgentProposal } from "@/lib/agent-types";
import type { LinearTeam } from "@/lib/linear-types";
import { fixesOn } from "@/server/fixes/switch";
import { openConnection, theLinear, withKey } from "@/server/linear/connect";
import { readConnection } from "@/server/linear/store";
import { LinearProblem, NotAccepted, SaidNo, type Issue, type Linear, type OpenTicket, type Ticket } from "@/server/linear/types";
import { queryRows } from "@/server/postgres";
import { agentMode } from "./provider";
import { dismissTicket, readTicket, setTicketAsked, setTicketMade } from "./store";

/**
 * The tickets in Linear as the agent sees them: those of the one team that an owner chose on the
 * Horus page. A tool of the MCP server would open them to everybody with an API key, so these are
 * the agent's own. What stands in the way is thrown as a `LinearProblem` with one sentence, which
 * the model reads and can pass on.
 */
export interface Tickets {
  /** The team that a new ticket would go to. Asks only our own rows. */
  place(): Promise<LinearTeam>;
  search(term: string, first: number): Promise<{ team: LinearTeam; tickets: Ticket[] }>;
  open(identifier: string): Promise<{ team: LinearTeam; ticket: OpenTicket | null }>;
}

const NOT_SET_UP = "This server is not set up for tickets in Linear.";
const NOT_CONNECTED = "Linear is not connected to this workspace. An owner connects it on [Horus](/app/horus).";
const BROKEN = "Linear does not accept the connection any more. An owner connects it again on [Horus](/app/horus).";
const NO_TEAM = "No team in Linear is chosen yet. An owner chooses one on [Horus](/app/horus).";

async function placeOf(workspaceId: string, linear: Linear): Promise<LinearTeam> {
  // The connection belongs to Horus. Where that is off, nothing is asked of Linear, and there is no page to send anybody to.
  if (!fixesOn() || !linear.available()) throw new SaidNo(NOT_SET_UP);
  const connection = await readConnection(workspaceId, queryRows);
  if (!connection) throw new SaidNo(NOT_CONNECTED);
  if (connection.isBroken) throw new SaidNo(BROKEN);
  if (!connection.team) throw new SaidNo(NO_TEAM);
  return connection.team;
}

/** Whether the agent can find tickets here and suggest new ones, so that a page offers it only then. Asks only our own rows. */
export async function hasTickets(workspaceId: string, linear: Linear = theLinear()): Promise<boolean> {
  if (agentMode(workspaceId) === "none") return false;
  try {
    await placeOf(workspaceId, linear);
    return true;
  } catch (error) {
    // The shell asks on every page, so whatever goes wrong here takes away an offer and never the page.
    if (!(error instanceof LinearProblem)) console.error("[agent] the connection to Linear could not be read:", error);
    return false;
  }
}

/** The team, and a way to ask Linear with the workspace's key. */
async function opened(workspaceId: string, linear: Linear) {
  const team = await placeOf(workspaceId, linear);
  const access = await openConnection(workspaceId, linear);
  if (!access) throw new SaidNo(BROKEN);
  const ask = async <T>(work: (accessToken: string) => Promise<T>): Promise<T> => {
    try {
      return await withKey(access, work);
    } catch (error) {
      throw error instanceof NotAccepted ? new SaidNo(BROKEN) : error;
    }
  };
  return { team, ask };
}

export const ticketsOf = (workspaceId: string, linear: Linear = theLinear()): Tickets => ({
  place: () => placeOf(workspaceId, linear),
  async search(term, first) {
    const { team, ask } = await opened(workspaceId, linear);
    return { team, tickets: await ask((key) => linear.searchIssues(key, { teamId: team.id, term, first })) };
  },
  async open(identifier) {
    const { team, ask } = await opened(workspaceId, linear);
    return { team, ticket: await ask((key) => linear.readIssue(key, { teamId: team.id, identifier })) };
  },
});

// ------------------------------------------------------------- the suggestion

export type Decision = { proposal: AgentProposal } | { refused: string };

const TEAM_CHANGED = "An owner has chosen another team since this was suggested. Ask the agent to suggest the ticket again.";
const AGAIN = "You can press the button again: it never makes a second ticket.";
/** The sentences are written for an answer of the agent, where a page can be a link. A card shows only words. */
const inWords = (sentence: string) => sentence.replace(LINK, "$1");

/**
 * The click on a suggested ticket. Null when it is another kind of suggestion, or none.
 *
 * Linear is asked outside of every transaction, and so nothing here holds the row. What keeps it at
 * one ticket is the id that was chosen with the suggestion: Linear refuses one that it has. So two
 * clicks at once, or a second one after a lost answer, find the ticket of the first.
 */
export async function decideTicket(who: { workspaceId: string; userId: string }, id: string, approve: boolean, linear: Linear = theLinear()): Promise<Decision | null> {
  const { workspaceId, userId } = who;
  const read = () => readTicket(workspaceId, userId, id, queryRows);
  const suggested = await read();
  if (!suggested) return null;
  const { proposal, issueId, wasAsked } = suggested;
  if (proposal.status !== "pending") return { proposal };
  /** The row as somebody else has left it meanwhile, or null while it is still open. */
  const settled = async (): Promise<Decision | null> => {
    const now = await read();
    if (!now) return { refused: "This suggestion is gone." };
    return now.proposal.status === "pending" ? null : { proposal: now.proposal };
  };
  const made = async ({ identifier, url }: Issue): Promise<Decision> => {
    await setTicketMade({ workspaceId, userId, id, identifier, url }, queryRows);
    return { proposal: { ...proposal, status: "approved", resultId: identifier, resultHref: url } };
  };
  const dismiss = async (isLookedFor: boolean) => ((await dismissTicket({ workspaceId, userId, id, isLookedFor }, queryRows)) ? { proposal: { ...proposal, status: "dismissed" as const } } : settled());

  if (!approve && !wasAsked) {
    const dismissed = await dismiss(false);
    if (dismissed) return dismissed;
    // Somebody has pressed the other button in between.
  }
  try {
    const { team, ask } = await opened(workspaceId, linear);
    const lookUp = async () => (await ask((key) => linear.issues(key, [issueId]))).find((issue) => issue.id === issueId);
    const known = wasAsked || !approve ? await lookUp() : undefined;
    if (known) return await made(known);
    if (!approve) return (await dismiss(true)) ?? { proposal };
    if (team.id !== proposal.team.id) return { refused: TEAM_CHANGED };
    if (!(await setTicketAsked(workspaceId, id, queryRows))) return (await settled()) ?? { proposal };
    try {
      return await made(await ask((key) => linear.createIssue(key, { id: issueId, teamId: team.id, ...proposal.input })));
    } catch (error) {
      if (!(error instanceof LinearProblem)) throw error;
      const found = await lookUp().catch((second) => {
        if (!(second instanceof LinearProblem)) throw second;
      });
      if (found) return await made(found);
      return (await settled()) ?? { refused: `${inWords(error.message)} ${AGAIN}` };
    }
  } catch (error) {
    if (!(error instanceof LinearProblem)) throw error;
    if (approve) return { refused: inWords(error.message) };
    // Without a connection nobody can look, now or later. With one, the ticket may be there.
    if (error instanceof SaidNo) return (await dismiss(true)) ?? { proposal };
    return { refused: `${inWords(error.message)} Linear was asked to make this ticket before, so it may be there.` };
  }
}
