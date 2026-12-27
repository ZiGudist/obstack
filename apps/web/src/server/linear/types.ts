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
  /** A new issue, under an id that the caller has chosen. Linear refuses one that is there already. */
  createIssue(accessToken: string, issue: NewIssue): Promise<Issue>;
  /** At most `MOST_ISSUES` at once. One that is not among the answers was deleted, or the app can't see it. */
  issues(accessToken: string, ids: readonly string[]): Promise<Issue[]>;
  /** Puts a link on an issue. The same address on the same issue again only changes its words, so this can be repeated. */
  attach(accessToken: string, link: IssueLink): Promise<void>;
  /** A team's tickets about something, the best match first, also those that Linear has put away. */
  searchIssues(accessToken: string, wanted: { teamId: string; term: string; first: number }): Promise<Ticket[]>;
  /** The team's ticket with this number, "ENG-12". Null when the team has none, also when another team does. */
  readIssue(accessToken: string, wanted: { teamId: string; identifier: string }): Promise<OpenTicket | null>;
}

/** What `issues` can be asked for in one request. */
export const MOST_ISSUES = 50;

export interface NewIssue {
  /** A UUID v4. */
  id: string;
  teamId: string;
  title: string;
  /** Markdown. */
  description: string;
}

export interface IssueLink {
  issueId: string;
  title: string;
  subtitle: string;
  url: string;
}

export interface Issue {
  id: string;
  /** "ENG-12". It changes when somebody moves the issue to another team. */
  identifier: string;
  /** Null when what Linear sent is no address of its own. */
  url: string | null;
  /** The state's name is the team's own word, "In Review". Its type is one of Linear's: "started". */
  state: { name: string; type: string };
  /** Somebody deleted it, and Linear still keeps it for a while. */
  trashed: boolean;
}

/** A ticket as the agent reads it. It names no person, and Linear is not asked for one, nor for a comment. */
export interface Ticket extends Pick<Issue, "identifier" | "url" | "state"> {
  title: string;
  createdAt: string;
  updatedAt: string;
  /** When it was done or cancelled. */
  closedAt: string | null;
}

export interface OpenTicket extends Ticket {
  /** Markdown, as somebody wrote it. */
  description: string;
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
