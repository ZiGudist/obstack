/** Linear, as the pages see it. Client-safe, types only: no key, and nothing that names one, is among them. */

export interface LinearTeam {
  id: string;
  /** What its issues begin with: "ENG". */
  key: string;
  name: string;
}

export interface LinearConnection {
  /** The name of the workspace in Linear. */
  workspace: string;
  /** Where tickets go. Null until an owner has chosen one, and nothing is made before that. */
  team: LinearTeam | null;
  /** What an owner has to know or do, in one sentence. */
  problem: string | null;
  /** Nothing is asked of Linear until somebody connects it again. */
  isBroken: boolean;
  /** Whether the channel hears of tickets. */
  tellChannel: boolean;
  connectedAt: string;
}
