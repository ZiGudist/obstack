import type { AlertCondition, AlertSeverity } from "./alert-types";
import type { IncidentSeverity } from "./incident-types";
import { linearHref } from "./linear-text";
import type { LinearTeam } from "./linear-types";
import type { Unfinished } from "./metrics-types";
import type { TopReason } from "./span-tree";
import type { Layer, SpanStatus } from "./types";

/**
 * What the agent's server and its page agree on. Importable from the browser,
 * so it holds types and the two frame functions and nothing server-side.
 */

/** One read or proposal the agent made, as the page draws it. */
export interface AgentStep {
  id: string;
  /** Plain words for the reader: "Searched traces". */
  label: string;
  detail: string;
  layer: Layer;
  state: "running" | "done" | "refused";
}

export interface PanelSpan {
  id: string;
  name: string;
  service: string;
  layer: Layer;
  depth: number;
  startMs: number;
  durationMs: number;
  status: SpanStatus;
  statusMessage?: string;
  /** `SpanRow.top`. */
  top?: TopReason;
}

/** Something the agent pulled up. Built from what a tool returned, never from what the model wrote. */
export type AgentPanel = { key: string; title: string; href: string | null } & (
  | { kind: "trace"; durationMs: number; status: SpanStatus; spanCount: number; spans: PanelSpan[] }
  | { kind: "logs"; total: number; rows: { ts: number; severity: string; body: string; pod: string; traceId?: string }[] }
  | { kind: "metric"; series: { name: string; points: { t: string; v: number | null }[] }[]; unfinished?: Unfinished; notes?: string[] }
  | { kind: "table"; total: number; columns: string[]; rows: { cells: string[]; href?: string; bad?: boolean }[] }
);

export type AgentProposalInput =
  | {
      kind: "incident";
      input: { title: string; severity: IncidentSeverity; summary: string; impact: string; startedAt: string };
    }
  | {
      kind: "alert_rule";
      input: { name: string; condition: AlertCondition; severity: AlertSeverity; channelId: string; runbook: string | null };
      channelName: string;
    }
  | {
      kind: "linear_ticket";
      /** Word for word what Linear is sent. */
      input: { title: string; description: string };
      team: LinearTeam;
      /** This app's address, which the links in the description begin with. */
      app: string | null;
    };

export type AgentProposal = AgentProposalInput & {
  id: string;
  status: "pending" | "approved" | "dismissed";
  /** The incident, the rule or the ticket's number that the approval made. */
  resultId: string | null;
  /** The ticket in Linear. */
  resultHref?: string | null;
};

export type AgentOutcome = "running" | "answered" | "stopped" | "failed" | "refused";

export interface AgentTurn {
  id: string;
  question: string;
  outcome: AgentOutcome;
  answer: string;
  steps: AgentStep[];
  panels: AgentPanel[];
  proposals: AgentProposal[];
  createdAt: string;
}

export interface AgentThreadSummary {
  id: string;
  title: string;
  /** True when the agent opened it for an alert. */
  fromAlert: boolean;
  severity: AlertSeverity | null;
  outcome: AgentOutcome | null;
  updatedAt: string;
}

export interface AgentThread extends AgentThreadSummary {
  turns: AgentTurn[];
}

/** One row of the bell: a real alert, and what the agent found out about it. */
export interface InboxItem {
  id: string;
  title: string;
  detail: string;
  severity: AlertSeverity;
  at: string;
  isNew: boolean;
  thread: { id: string; outcome: AgentOutcome | null; finding: string } | null;
  /** The request it is about, or all of them, when Horus announced it: an address in this app. */
  request: string | null;
}

/** Where one of them leads: to its request, to what the agent found, or to all alerts. */
export const hrefOf = ({ request, thread }: Pick<InboxItem, "request" | "thread">): string =>
  request ?? (thread ? `/app/agent?thread=${encodeURIComponent(thread.id)}` : "/app/alerts");

/**
 * Whether the agent looks into alerts by itself: "paused" is half of the
 * month's runs being gone, "no-model" is a deployment with no model behind it.
 */
export type WatchState = "on" | "off" | "paused" | "no-model";

export interface AgentInbox {
  items: InboxItem[];
  unseen: number;
  watch: WatchState;
}

export type AgentEvent =
  | { type: "thread"; threadId: string; turnId: string; title: string }
  | { type: "step"; step: AgentStep }
  | { type: "panel"; panel: AgentPanel }
  | { type: "proposal"; proposal: AgentProposal }
  | { type: "delta"; text: string }
  /** What was streamed so far was a note between two reads, not the answer. */
  | { type: "clear" }
  /** Terminal. `answer` replaces the streamed text: its links have been checked. */
  | { type: "done"; outcome: Exclude<AgentOutcome, "running">; answer: string; runsLeft: number | null };

/** Pages an answer may link to by name. Everything else needs an id a tool returned. */
const LINKABLE_PAGES = new Set(
  ["", "/alerts", "/changes", "/connections", "/costs", "/dashboards", "/explore", "/horus", "/incidents", "/infra", "/issues", "/logs"]
    .concat(["/map", "/mcp", "/onboarding", "/services", "/settings", "/slos", "/traces", "/users"])
    .map((path) => `/app${path}`),
);

/** Every page the evidence itself points at. */
export function panelLinks(panel: AgentPanel): string[] {
  const links = panel.href ? [panel.href] : [];
  if (panel.kind === "table") for (const row of panel.rows) if (row.href) links.push(row.href);
  if (panel.kind === "logs") for (const row of panel.rows) if (row.traceId) links.push(`/app/traces/${row.traceId}`);
  return links;
}

/** Fenced blocks and inline code, which are never read for links or emphasis. */
export const FENCED = /(```[\s\S]*?(?:```|$))/;
export const INLINE_CODE = /(`[^`\n]+`)/;
/** A text in the pieces that the page draws, every second one code. Blocks go first: a mark inside a line could else end at the start of one. */
export const piecesOf = (text: string): string[] => text.split(FENCED).flatMap((part, i) => (i % 2 === 1 ? part : part.split(INLINE_CODE)));
export const LINK = /\[([^\]\n]+)\]\(([^)\s]+)\)/g;

/** Whether a link may stay one: the evidence led there, or it is a page of obstack. Outside obstack only a ticket in Linear can be evidence. */
export const isBacked = (href: string, backed: ReadonlySet<string>): boolean =>
  (backed.has(href) && (href.startsWith("/app") || linearHref(href) === href)) || LINKABLE_PAGES.has(href.split(/[?#]/)[0]);

/** A link the evidence does not back becomes its own words. Code is left alone. */
export const checkLinks = (answer: string, backed: ReadonlySet<string>): string =>
  untilNothingChanges(
    (text) =>
      piecesOf(text)
        .map((part, i) =>
          i % 2 === 1
            ? part
            : part.replace(LINK, (whole, label: string, href: string) => (isBacked(href, backed) ? whole : label)),
        )
        .join(""),
    answer,
  );

/** What one pass takes away can leave something behind for the next: a link whose label was one, or a secret that had a link in the middle. */
export function untilNothingChanges(pass: (text: string) => string, text: string): string {
  for (let passes = 0; passes < 20; passes++) {
    const next = pass(text);
    if (next === text) return text;
    text = next;
  }
  // Nobody nests links so deeply for a reader. Without its brackets there is none.
  return pass(text.replace(/[[\]]/g, ""));
}

export const AGENT_CONTENT_TYPE = "application/x-ndjson";
export const MAX_QUESTION = 4000;

/** What stands behind the agent in this deployment. */
export type AgentMode = "demo" | "ready" | "scripted" | "none";

/**
 * Offered before anything has been asked. Each one can be answered from any workspace that has sent
 * data. The one about tickets needs a team in Linear, and is early enough for the bar, which has room for four.
 */
export const liveSuggestions = (tickets: boolean): string[] => [
  "Is anything wrong right now?",
  "Why did the last run fail?",
  ...(tickets ? ["Does our newest error have a ticket in Linear?"] : []),
  "What changed in the last day?",
  "What is costing the most?",
];

export function encodeAgentEvent(event: AgentEvent): string {
  return `${JSON.stringify(event)}\n`;
}

/** Reads the frame. A line cut off by the end of the stream is dropped, so a run that died looks unfinished. */
export async function* readAgentStream(body: ReadableStream<Uint8Array>): AsyncGenerator<AgentEvent> {
  const reader = body.pipeThrough(new TextDecoderStream() as ReadableWritablePair<string, Uint8Array>).getReader();
  let buffered = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffered += value;
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) if (line.trim()) yield JSON.parse(line) as AgentEvent;
  }
}
