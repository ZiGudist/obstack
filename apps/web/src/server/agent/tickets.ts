import "server-only";
import type { LinearTeam } from "@/lib/linear-types";
import { fixesOn } from "@/server/fixes/switch";
import { openConnection, theLinear, withKey } from "@/server/linear/connect";
import { readConnection, readKeys } from "@/server/linear/store";
import { NotAccepted, SaidNo, type Linear, type OpenTicket, type Ticket } from "@/server/linear/types";
import { queryRows } from "@/server/postgres";

/**
 * The tickets in Linear as the agent sees them: those of the one team that an owner chose on the
 * Horus page. A tool of the MCP server would open them to everybody with an API key, so these are
 * the agent's own. What stands in the way is thrown as a `LinearProblem` with one sentence, which
 * the model reads and can pass on.
 */
export interface Tickets {
  /** Where a new ticket would go. Asks only our own rows. */
  place(): Promise<TicketPlace>;
  search(term: string, first: number): Promise<{ team: LinearTeam; tickets: Ticket[] }>;
  open(identifier: string): Promise<{ team: LinearTeam; ticket: OpenTicket | null }>;
}

export interface TicketPlace {
  /** The workspace in Linear. */
  linearId: string;
  team: LinearTeam;
}

const NOT_SET_UP = "This server is not set up for tickets in Linear.";
const NOT_CONNECTED = "Linear is not connected to this workspace. An owner connects it on [Horus](/app/horus).";
const BROKEN = "Linear does not accept the connection any more. An owner connects it again on [Horus](/app/horus).";
const NO_TEAM = "No team in Linear is chosen yet. An owner chooses one on [Horus](/app/horus).";

export function ticketsOf(workspaceId: string, linear: Linear = theLinear()): Tickets {
  async function place(): Promise<TicketPlace> {
    // The connection belongs to Horus. Where that is off, nothing is asked of Linear, and there is no page to send anybody to.
    if (!fixesOn() || !linear.available()) throw new SaidNo(NOT_SET_UP);
    const [connection, keys] = await Promise.all([readConnection(workspaceId, queryRows), readKeys(workspaceId, queryRows)]);
    if (!connection || !keys) throw new SaidNo(NOT_CONNECTED);
    if (connection.isBroken) throw new SaidNo(BROKEN);
    if (!connection.team) throw new SaidNo(NO_TEAM);
    return { linearId: keys.linearId, team: connection.team };
  }

  async function ask<T>(work: (accessToken: string, teamId: string) => Promise<T>): Promise<{ team: LinearTeam; found: T }> {
    const { team } = await place();
    const access = await openConnection(workspaceId, linear);
    if (!access) throw new SaidNo(BROKEN);
    try {
      return { team, found: await withKey(access, (key) => work(key, team.id)) };
    } catch (error) {
      throw error instanceof NotAccepted ? new SaidNo(BROKEN) : error;
    }
  }

  return {
    place,
    async search(term, first) {
      const { team, found } = await ask((key, teamId) => linear.searchIssues(key, { teamId, term, first }));
      return { team, tickets: found };
    },
    async open(identifier) {
      const { team, found } = await ask((key, teamId) => linear.readIssue(key, { teamId, identifier }));
      return { team, ticket: found };
    },
  };
}
