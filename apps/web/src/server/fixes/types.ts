import "server-only";
import type { FixEvidence, ProblemSource, Repository, StepKind } from "@/lib/fix-types";
import type { EnvironmentKind } from "@/lib/environments";

/**
 * The two things a fix needs from outside, as interfaces. Everything on this side of them,
 * the asking, the yes, the record and the checks, is the same code whatever answers. The
 * real ones are in `src/ee/fixes`; `fake.ts` is the stand-in for tests and for a server
 * that has neither.
 */

/** A failure with a sentence for the person. Anything else is logged and shown as "obstack could not do that". */
export class FixRefusal extends Error {}

/**
 * The agent's host was asked for a run, and nobody can say whether there is one now. Not a
 * refusal: a run that nobody knows of costs money, and keeps the code and the evidence.
 */
export class UnclearStart extends Error {}

// ------------------------------------------------------------------ problems

/** One problem as it stands now, before anyone decides whether to ask about it. */
export interface Problem {
  /** Stable for the same problem in the same service and environment. */
  key: string;
  source: ProblemSource;
  title: string;
  /**
   * What an error said in its newest run, as it was sent. The title has no numbers and quotes any
   * more, so only here can the words of a model be recognised. It is compared, and never shown.
   */
  message?: string;
  service: string;
  environment: string;
  environmentKind: EnvironmentKind;
  /** How often in the last 24 hours. 1 for an alert or a target. */
  occurrences: number;
  /** In how many different hours of the last 24 it was seen. */
  hoursSeen: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
  /** The newest run it happened in, and when its span began there: of two problems in one run, the later is the nearer to the cause. */
  traceId: string | null;
  spanStartedAt: Date | null;
  /** True when it was not seen earlier in the window. An alert that is firing and a target that is missed count as new. */
  isNew: boolean;
}

// ----------------------------------------------------------------- code host

export interface PullRequestDraft {
  repositoryId: string;
  repository: string;
  baseBranch: string;
  baseSha: string;
  branch: string;
  title: string;
  body: string;
  /** Whole files after the change; null deletes the path. Already checked by `patch.ts`. */
  files: { path: string; content: string | null }[];
}

export type PullRequestState = "open" | "merged" | "closed";

/** An account where the app is installed, as the person who came back from the host sees it. */
export interface Installation {
  installationId: string;
  account: string;
  /** This person's own number on the host. Their name there can change and go to somebody else, and the number cannot. */
  hostUserId: string;
  /** Why this person may not connect it, as a sentence. Null when they may. */
  problem: string | null;
}

export interface CodeHost {
  readonly mode: "github" | "fake";
  /** False when the server has no app configured. */
  available(): boolean;
  /** Where an owner says who they are. They come back with a `code`, and with `state` untouched. */
  authorizeUrl(state: string): string;
  /** Where an owner puts the app on an account and chooses repositories. What comes back from there proves nothing. */
  installUrl(): string;
  /**
   * The installations that the person who came back with `code` can see, and whether they may
   * connect each. An installation's id is a small number in a URL that anyone can type, so without
   * this a stranger could connect somebody else's repositories. At most 20 are looked at. With
   * `only`, just that one is, wherever it is in their list.
   */
  installations(code: string, only?: string): Promise<Installation[]>;
  /**
   * The repositories the owner chose on the host that `hostUserId`, who connected them, can write
   * to now. The host is asked about at most 200, the ones that changed last. It throws when the
   * host does not say, because a list with some of them missing looks like all there is.
   */
  repositories(installationId: string, hostUserId: string): Promise<Omit<Repository, "connectionId">[]>;
  /**
   * One of them, as it is now. Null when the app may not use it, or when this person cannot write
   * to it any more. Asked before anything is done there in their name.
   */
  repository(installationId: string, repositoryId: string, hostUserId: string): Promise<Omit<Repository, "connectionId"> | null>;
  head(installationId: string, repositoryId: string, branch: string): Promise<string>;
  /** A key that reads one repository, for an hour at most, and can write nothing. */
  readKey(installationId: string, repositoryId: string): Promise<string>;
  cancelKey(key: string): Promise<void>;
  /** The files at a commit; null for one that is not there. */
  readFiles(installationId: string, repositoryId: string, sha: string, paths: string[]): Promise<Map<string, string | null>>;
  /** Makes the branch and a DRAFT pull request, with a key of its own that it cancels before it returns. There is no method that merges. */
  openPullRequest(installationId: string, draft: PullRequestDraft): Promise<{ number: number; url: string }>;
  pullRequestState(installationId: string, repositoryId: string, number: number): Promise<{ state: PullRequestState; mergedAt: Date | null }>;
}

// --------------------------------------------------------------------- agent

export interface FixJob {
  requestId: string;
  title: string;
  service: string;
  environment: string;
  repository: string;
  baseBranch: string;
  baseSha: string;
  readKey: string;
  evidence: FixEvidence;
  budgetUsd: number;
}

export interface RunStep {
  kind: Extract<StepKind, "read" | "command" | "edit" | "note">;
  text: string;
  detail: string;
}

/** What the agent says it did, before anything has been checked. */
export interface RunOutput {
  title: string;
  summary: string;
  cause: string;
  tests: { command: string; passed: boolean }[];
  unsure: string[];
  /** A unified diff against the job's `baseSha`. "" when it found nothing it could fix. */
  patch: string;
}

export interface RunProgress {
  state: "running" | "finished" | "failed";
  /** Steps since the cursor that was handed in. */
  steps: RunStep[];
  cursor: string;
  costUsd: number;
  /** With `finished`. With `failed` only when it said what it found, and its change is one that obstack cannot take: then `patch` is "". */
  output?: RunOutput;
  /** With `failed`: a sentence for the person. */
  problem?: string;
}

export interface FixAgent {
  readonly mode: "hosted" | "fake";
  available(): boolean;
  /** Makes a new run each time. Throws `UnclearStart` when it cannot say whether it did, and `find` then can, later. */
  start(job: FixJob): Promise<{ runRef: string }>;
  /** The run of a request whose start was not heard of again. Null when there is none, and then what the start left behind is deleted too. */
  find(requestId: string): Promise<string | null>;
  /** Safe to call as often as one likes; it never moves the run on by itself. */
  progress(runRef: string, cursor: string | null): Promise<RunProgress>;
  /** Ends the run for good. A run that is over already is not an error. */
  stop(runRef: string): Promise<void>;
  /** Deletes what the agent's host keeps of a run that is over: code, evidence and transcript. */
  forget(runRef: string): Promise<void>;
}
