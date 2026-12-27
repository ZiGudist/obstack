import "server-only";
import type { LinearTeam } from "@/lib/linear-types";

export type { LinearTeam };

/** Linear, as the rest of obstack uses it. `client.ts` is the real one and `fake.ts` its stand-in. */
export interface Linear {
  /** Whether this server has what connecting needs. */
  available(): boolean;
  /** Linear's page where a person allows the connection. */
  authorizeUrl(state: string): string;
  /** The first pair of keys, for the `code` that a person comes back with. */
  exchange(code: string): Promise<Tokens>;
  /** The next pair. With the same refresh token it can be asked again for 30 minutes, when an answer got lost. */
  refresh(refreshToken: string): Promise<Tokens>;
  /** Ends the access at Linear. Also done when it was over already. */
  revoke(tokens: Pick<Tokens, "accessToken" | "refreshToken">): Promise<void>;
  /** The workspace in Linear that a key opens. */
  workspace(accessToken: string): Promise<LinearWorkspace>;
  /** The teams that can take an issue. */
  teams(accessToken: string): Promise<LinearTeam[]>;
}

export interface Tokens {
  accessToken: string;
  refreshToken: string;
  /** How long the access token is good for. */
  seconds: number;
}

export interface LinearWorkspace {
  id: string;
  name: string;
}

/** What went wrong, as one sentence of ours for the person. Linear's own words are never kept. */
export class LinearProblem extends Error {}

/** Linear doesn't take the key any more. Only somebody who connects it again can change that. */
export class NotAccepted extends LinearProblem {
  constructor() {
    super(NOT_ACCEPTED);
  }
}

/** Linear answered, and the answer was no. Asking the same again is worth only a few tries. */
export class SaidNo extends LinearProblem {}

/** Nobody can say whether Linear did what it was asked: an outage, a timeout, a limit. The next turn asks again. */
export class NoAnswer extends LinearProblem {}

export const NOT_ACCEPTED = "Linear doesn't accept the connection any more. Connect it again.";
