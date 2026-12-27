import type { LinearConnection } from "./linear-types";
import type { SlackConnection } from "./slack-types";

/**
 * The tools that obstack works with, as the Connections page lists them. They are not sources:
 * nothing arrives from them, and each is set up on the page of the feature that uses it.
 */

export interface Tool {
  name: "Linear" | "GitHub" | "Slack";
  mark: string;
  blurb: string;
  state: "connected" | "attention" | "none";
  /** What it is connected to and what is missing there, or "" when it is not connected. */
  detail: string;
  href: string;
  action: string;
}

export interface ToolFacts {
  /** Null where this server has no Horus. Linear and GitHub are its tools. */
  horus: {
    /** Null where this server is not set up for Linear. */
    linear: { connection: LinearConnection | null } | null;
    /** Null where this server has no GitHub App. */
    github: { accounts: string[]; isIncluded: boolean } | null;
    /** Where Horus posts its requests. Null where it doesn't, and where this workspace can't have that. */
    slack: SlackConnection | null;
  } | null;
  /** The notification channels that lead to Slack. */
  slack: { name: string; enabled: boolean }[];
}

const SHOWN = 3;
const listed = (names: string[]) => (names.length > SHOWN ? `${names.slice(0, SHOWN).join(", ")} and ${names.length - SHOWN} more` : names.join(", "));

export function toolsOf({ horus, slack }: ToolFacts): Tool[] {
  return [...(horus?.linear ? [linearTool(horus.linear.connection)] : []), ...(horus?.github ? [githubTool(horus.github)] : []), slackTool(slack, horus !== null, horus?.slack ?? null)];
}

function linearTool(connection: LinearConnection | null): Tool {
  const tool = { name: "Linear", mark: "LI", blurb: "Requests from Horus get a ticket, and its status shows in obstack.", href: "/app/horus#linear" } as const;
  if (!connection) return { ...tool, state: "none", detail: "", action: "Set up" };
  if (connection.problem) return { ...tool, state: "attention", detail: connection.problem, action: "Open settings" };
  if (!connection.team) return { ...tool, state: "attention", detail: `${connection.workspace}, no team chosen yet`, action: "Choose a team" };
  return { ...tool, state: "connected", detail: `${connection.workspace}, team ${connection.team.name}`, action: "Open settings" };
}

function githubTool({ accounts, isIncluded }: { accounts: string[]; isIncluded: boolean }): Tool {
  const tool = {
    name: "GitHub",
    mark: "GH",
    blurb: isIncluded ? "Horus prepares a fix in the repository you choose, after an owner says yes." : "Horus can't prepare fixes in your workspace yet.",
    href: "/app/horus#github",
  } as const;
  if (accounts.length > 0) return { ...tool, state: "connected", detail: listed(accounts), action: "Open settings" };
  return { ...tool, state: "none", detail: "", action: isIncluded ? "Set up" : "Open Horus" };
}

function slackTool(channels: ToolFacts["slack"], horus: boolean, connection: SlackConnection | null): Tool {
  const tool = { name: "Slack", mark: "SL", blurb: horus ? "Alerts and urgent requests from Horus go to a channel." : "Alerts go to a channel.", href: "/app/alerts" } as const;
  const on = channels.filter(({ enabled }) => enabled);
  if (connection) {
    const here = { ...tool, blurb: "Requests from Horus go to a channel, where an owner can answer them. Alerts can go to one too.", href: "/app/horus#slack", action: "Open settings" };
    if (connection.problem) return { ...here, state: "attention", detail: connection.problem };
    return { ...here, state: "connected", detail: listed([...new Set([connection.channel, ...on.map(({ name }) => name)])]) };
  }
  if (on.length > 0) return { ...tool, state: "connected", detail: listed(on.map(({ name }) => name)), action: "Open settings" };
  if (channels.length > 0) return { ...tool, state: "attention", detail: `${listed(channels.map(({ name }) => name))}, turned off`, action: "Open settings" };
  return { ...tool, state: "none", detail: "", action: "Set up" };
}
