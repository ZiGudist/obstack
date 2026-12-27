import type { EnvironmentKind, NamedKind } from "./environments";
import type { LinearConnection } from "./linear-types";
import type { SlackPanel } from "./slack-types";

/**
 * Horus, as the pages see it: it sees a problem, asks to work on it, and prepares a change
 * that a person reviews. Client-safe, types and constants only. The
 * tables are `services/ingest/pgmigrations/0028_fixes.sql`, whose header draws the states.
 */
export type FixStatus = "waiting" | "working" | "ready" | "opened" | "merged" | "closed" | "declined" | "expired" | "stopped" | "failed";

/** A request that is still going: a problem it covers opens no other one. */
export const OPEN_STATUSES: readonly FixStatus[] = ["waiting", "working", "ready", "opened"];

export type FixUrgency = "now" | "quiet";
/** What obstack saw after the merge. `no_traffic` is "cannot tell": the service sent nothing. */
export type FixVerdict = "stopped" | "continues" | "no_traffic";
export type ProblemSource = "error" | "rule" | "slo";

/** One line of the record. */
export type StepKind =
  | "opened" | "seen" | "approved" | "declined" | "started" | "read" | "command" | "edit" | "note"
  | "finished" | "stopped" | "failed" | "expired" | "pull_request" | "merged" | "closed" | "checked";

export interface FixStep {
  id: string;
  at: string;
  actor: "obstack" | "agent" | "person";
  /** The person's name, when the actor is one. */
  who: string | null;
  kind: StepKind;
  text: string;
  /** A command's output, the end of it; "" when there is nothing more to say. */
  detail: string;
}

export interface FixProblem {
  key: string;
  source: ProblemSource;
  main: boolean;
  title: string;
  service: string;
  occurrences: number;
  traceId: string | null;
  firstSeenAt: string;
  lastSeenAt: string;
}

/**
 * What a request shows as its reason, and what the agent is given. It is made of text that
 * strangers can write into a log line, so it is only ever shown and quoted, never followed,
 * and it has been through `maskSecrets` before it is stored.
 */
export interface FixEvidence {
  /** The few lines a person decides by: "Runs affected", "First seen". */
  facts: { label: string; value: string }[];
  /** Runs it happened in, as the plain text Explain reads. */
  runs: { traceId: string; title: string; text: string }[];
  /** Log lines around it, oldest first. */
  logs: { at: string; severity: string; service: string; body: string }[];
  /** What changed shortly before it began, newest first. */
  changes: { at: string; title: string; who: string; ref: string | null; href: string | null }[];
  /** What could not be read, in words. */
  missing: string[];
}

export interface FixFile {
  path: string;
  change: "added" | "changed" | "deleted";
  added: number;
  removed: number;
  /** What an added line could hold that is private, such as "email". obstack is not sure, so a person looks. */
  suspects?: string[];
}

/** What the agent hands back, after obstack has checked it. */
export interface FixResult {
  /** The pull request exactly as it will be opened, so the person reads what others will. */
  title: string;
  body: string;
  /** One paragraph: what was wrong. */
  cause: string;
  /** What it ran to check the change, and what came of it. */
  tests: { command: string; passed: boolean }[];
  /** What it is not certain of. */
  unsure: string[];
  /** A unified diff against `baseSha`. */
  patch: string;
  files: FixFile[];
}

/**
 * What stays readable of a change that obstack refused. Nobody can open it, so it is not word for
 * word: what could be a secret is hidden, and `body` is what Horus said it changed.
 */
export interface RefusedChange extends FixResult {
  /** Why, in one sentence. */
  refused: string;
}

/** A request's ticket in Linear. */
export interface FixTicket {
  /** "ENG-12". */
  identifier: string;
  /** Its page in Linear. */
  url: string | null;
  /** Where it stands there, or null when obstack does not know that at this moment. */
  status: string | null;
}

export interface FixRequestSummary {
  id: string;
  status: FixStatus;
  urgency: FixUrgency;
  title: string;
  service: string;
  environment: string;
  environmentKind: EnvironmentKind;
  occurrences: number;
  firstSeenAt: string;
  lastSeenAt: string;
  createdAt: string;
  updatedAt: string;
  repository: string | null;
  prUrl: string | null;
  verdict: FixVerdict | null;
  /** Only where this server is set up for Linear and the request has one. */
  ticket?: FixTicket;
}

export interface FixRequest extends FixRequestSummary {
  /** Null when obstack opened it itself. */
  openedBy: string | null;
  decidedBy: string | null;
  decidedAt: string | null;
  problems: FixProblem[];
  /** Null once the workspace's plan no longer keeps the telemetry it quotes. */
  evidence: FixEvidence | null;
  suggestedRepository: string | null;
  repositoryPublic: boolean | null;
  baseBranch: string | null;
  costUsd: number;
  result: FixResult | null;
  /** Kept for as long as the evidence is. */
  refused: RefusedChange | null;
  outcome: string;
  branch: string | null;
  prNumber: number | null;
  verdictAt: string | null;
  steps: FixStep[];
}

/** Can the agent work for this workspace, and if not, why not. */
export type FixerState =
  /** This server has no agent or no GitHub App. The requests still work. */
  | "not_connected"
  /** The plan includes none. */
  | "not_included"
  /** This month's are used. */
  | "used_up"
  | "ready"
  /** The stand-in: it changes nothing on GitHub. */
  | "scripted";

export interface FixAllowance {
  /** Null where nothing limits it. */
  monthly: number | null;
  used: number;
}

export interface Repository {
  connectionId: string;
  id: string;
  /** "owner/name" */
  name: string;
  isPublic: boolean;
  defaultBranch: string;
}

export interface GitConnection {
  id: string;
  account: string;
  connectedAt: string;
}

/** An account on the code host that an owner can connect, once the host has said which ones they see. */
export interface AccountChoice {
  installationId: string;
  account: string;
  /** Why they may not connect it. */
  problem: string | null;
  isConnected: boolean;
}

export interface FixSettings {
  watching: boolean;
  channelId: string | null;
  /** When obstack last looked. */
  checkedAt: string | null;
}

/** A name seen in the last day of spans, and what it is taken to mean. */
export interface SeenEnvironment {
  name: string;
  kind: EnvironmentKind;
  /** True when an owner said so. */
  chosen: boolean;
  services: string[];
}

/** Everything `/app/horus` draws. */
export interface FixesPage {
  requests: FixRequestSummary[];
  settings: FixSettings;
  environments: SeenEnvironment[];
  /** Services that name no environment. */
  unnamedServices: string[];
  channels: { id: string; name: string; isSlack: boolean }[];
  connections: GitConnection[];
  /** Null where this server is not set up for Linear, and then the page doesn't name it. */
  linear: { connection: LinearConnection | null } | null;
  /** Null where this workspace can't have Horus in Slack, and then the page doesn't name it. */
  slack: SlackPanel | null;
  fixer: FixerState;
  allowance: FixAllowance;
  isOwner: boolean;
}

/** Everything `/app/horus/[id]` draws. */
export interface FixPage {
  request: FixRequest;
  fixer: FixerState;
  allowance: FixAllowance;
  isOwner: boolean;
}

/** What every action answers: the sentence to show, or nothing went wrong. */
export type ActionResult = { ok: true } | { ok: false; problem: string };

export type { EnvironmentKind, NamedKind };
