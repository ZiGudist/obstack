import "server-only";
import { after } from "next/server";
import type { FixAllowance, FixerState } from "@/lib/fix-types";
import { codeHost, fixAgent } from "@/ee/fixes";
import { forWorkspace } from "@/server/clickhouse";
import { dataForWorkspace, referenceNowMs } from "@/server/data";
import { theLinear } from "@/server/linear/connect";
import type { Linear } from "@/server/linear/types";
import { queryRows, type QueryRows } from "@/server/postgres";
import { theSlack } from "@/server/slack/connect";
import type { Slack } from "@/server/slack/types";
import { decide } from "./decide";
import { gatherEvidence } from "./evidence";
import { fakeCodeHost, fakeFixAgent } from "./fake";
import { findProblem, readProblems, stillHappening, type FixContext } from "./problems";
import { readAllowance } from "./store";
import type { CodeHost, FixAgent } from "./types";

/** The code host and the agent: the real ones, or the stand-ins that a developer or a test asks for. */
export interface Providers {
  host: CodeHost;
  agent: FixAgent;
}

/** What a fix is made with, handed in so that a test can bring its own. */
export interface Deps extends Providers {
  /** Where the tickets go. Also there on a server that is not set up for it, and then not `available`. */
  linear: Linear;
  /** Where Horus says what it sees and how far it is, the same way. */
  slack: Slack;
  problems: {
    context(workspaceId: string): FixContext;
    read: typeof readProblems;
    find: typeof findProblem;
    decide: typeof decide;
    gather: typeof gatherEvidence;
    stillHappening: typeof stillHappening;
  };
  /** Told of work that goes on after the answer. Without it nobody waits for that work, which is right where no request is answered. */
  goOn?: (work: Promise<unknown>) => void;
}

/**
 * `OBSTACK_FIXES_SCRIPTED=1` is the only way to the stand-ins. A server without an agent has
 * none, rather than one that plays: a made-up fix in a customer's list would be a lie.
 */
export function providers(): Providers {
  if (process.env.OBSTACK_FIXES_SCRIPTED === "1") return { host: fakeCodeHost, agent: fakeFixAgent };
  return { host: codeHost, agent: fixAgent };
}

export function fixContext(workspaceId: string): FixContext {
  return { workspaceId, ch: forWorkspace(workspaceId), query: queryRows, data: dataForWorkspace(workspaceId), nowMs: referenceNowMs() };
}

export function realDeps(): Deps {
  return {
    ...providers(),
    linear: theLinear(),
    slack: theSlack(),
    problems: { context: fixContext, read: readProblems, find: findProblem, decide, gather: gatherEvidence, stillHappening },
  };
}

/**
 * The same for whoever answers a request. Vercel freezes a server when it has answered, and what
 * was still going on would stand still until the next request, if one comes. `after` makes it
 * wait, up to the `maxDuration` of the route.
 */
export function requestDeps(): Deps {
  const goOn = (work: Promise<unknown>) =>
    after(() => work.catch((error) => console.error("[fixes] what went on after an answer failed:", error)));
  return { ...realDeps(), goOn };
}

/** Whether work costs one of the month's fixes. The stand-ins do not. */
export const isScripted = ({ host, agent }: Providers): boolean => host.mode === "fake" && agent.mode === "fake";

/**
 * Whether the agent can work for this workspace, with what is left of the month. A setting that
 * is wrong reads as no agent here and is named in the log, so that the page still opens.
 */
export async function fixerState(
  workspaceId: string,
  query: QueryRows = queryRows,
  from: Providers = providers(),
): Promise<{ fixer: FixerState; allowance: FixAllowance }> {
  const allowance = await readAllowance(workspaceId, query);
  return { fixer: stateOf(allowance, from), allowance };
}

function stateOf({ monthly, used }: FixAllowance, from: Providers): FixerState {
  try {
    if (!from.host.available() || !from.agent.available()) return "not_connected";
  } catch (error) {
    console.error("[fixes] the agent or the code host is not set up correctly:", error);
    return "not_connected";
  }
  if (isScripted(from)) return "scripted";
  if (monthly === null) return "ready";
  if (monthly === 0) return "not_included";
  return used < monthly ? "ready" : "used_up";
}
