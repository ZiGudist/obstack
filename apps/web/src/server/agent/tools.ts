import "server-only";
import { z } from "zod";
import { clip, MAX_STRING, tracePanel } from "@/lib/agent-panels";
import type { AgentPanel, AgentProposalInput, AgentStep } from "@/lib/agent-types";
import {
  ALERT_OPS,
  ALERT_WINDOWS,
  JOB_INTERVALS,
  LOG_SEVERITIES,
  MAX_LOG_TEXT,
  ON_NO_DATA_ALERT,
  TRACE_SIGNALS,
  validateAlertCondition,
  type AlertCondition,
  type AlertEventRow,
} from "@/lib/alert-types";
import { GROUP_KINDS, MAX_GROUP_BY } from "@/lib/alert-groups";
import type { ChangeEventRow } from "@/lib/change-types";
import { fmtBytes, fmtMs } from "@/lib/format";
import { costCell } from "@/lib/llm-labels";
import { INCIDENT_SEVERITIES, type IncidentRow, type IncidentTimeline } from "@/lib/incident-types";
import type { InfraContainer, InfraSnapshot } from "@/lib/infra-types";
import { count, minuteUtc } from "@/lib/infra-words";
import type { IssuesResult } from "@/lib/issues-types";
import { lookBackOver } from "@/lib/look-back";
import { MCP_TOOLS, type McpToolName } from "@/lib/mcp-types";
import type { MetricSeriesQuery, MetricSeriesResult } from "@/lib/metrics-types";
import { serverHref, type ServerNumbers } from "@/lib/server-history";
import { historyValue, type HistoryUnit } from "@/lib/server-words";
import type { SloRow } from "@/lib/slo-types";
import { peerLabel, peerSystem, type Topology } from "@/lib/topology-types";
import { EMPTY_TRACES_FILTERS, tracesHref, tracesSearchString } from "@/lib/traces-filter";
import type { Layer, Trace } from "@/lib/types";
import { listNotificationChannels } from "@/server/alerts";
import { describeTrace, MARGIN, masked } from "@/server/explain/prompt";
import { readModelTextsOfEach } from "@/server/fixes/evidence";
import { isMessage, isOneWord, LEFT_OUT, MAY_REPEAT, saidIn, utterances, withoutSaid } from "@/server/fixes/model-text";
import { MAX_INCIDENT_TITLE } from "@/server/incidents";
import { searchedRangeMs } from "@/server/look-back";
import { LinearProblem, type Ticket } from "@/server/linear/types";
import type { McpContext } from "@/server/mcp/context";
import { TOOL_DEFINITIONS } from "@/server/mcp/tools";
import { jobsSeen } from "@/server/queries/jobs";
import type { LogSearchResult } from "@/server/queries/logs";
import { appOrigin } from "@/server/sso/switch";
import { unlessLate } from "@/server/telemetry-store";
import type { ModelTool } from "./model";
import { ticketDraft } from "./ticket-text";
import type { Tickets } from "./tickets";

/**
 * What the agent may do: the MCP server's own reads, over a context built from
 * a signed-in session, two reads of the tickets in Linear, and tools that write
 * down a PROPOSAL. No tool here changes the workspace. `issue_ingest_key` is left
 * out because its result is a live credential, which must reach neither a model
 * nor a stored conversation.
 */
type ReadTool = Exclude<McpToolName, "issue_ingest_key">;

/** The MCP tools' context, and what only the agent reads. */
export interface AgentContext extends McpContext {
  tickets: Tickets;
}

export interface ToolOutcome {
  /** What the model reads. */
  text: string;
  refused: boolean;
  panel?: AgentPanel;
  proposal?: AgentProposalInput;
}

/** One server's day: a row for each line of its page. */
function serverPanel(s: ServerNumbers): AgentPanel {
  const row = (name: string, line: ServerNumbers["processorUsed"], unit: HistoryUnit) =>
    line === null
      ? []
      : [
          {
            cells: [
              name,
              historyValue(line.now, unit),
              historyValue(line.lowest, unit),
              historyValue(line.highest, unit),
              line.highestAt === null ? "" : minuteUtc(line.highestAt),
            ],
            bad: false,
          },
        ];
  return table(
    `server:${s.server.name}`,
    s.server.quiet ? `${s.server.name}, quiet since ${minuteUtc(s.server.lastSeen)}` : `${s.server.name}, the last 24 hours`,
    serverHref(s.server.name),
    ["Reading", s.server.quiet ? "Last" : "Now", "Lowest", "Highest", "Highest at"],
    [
      ...row("processor", s.processorUsed, "share"),
      ...row("memory", s.memoryUsed, "share"),
      ...row("load over 5 minutes", s.load5m, "load"),
      ...s.disksUsed.flatMap((disk) => row(`disk ${disk.name}`, disk, "share")),
      ...row("read from disks", s.diskReadBytesPerSecond, "rate"),
      ...row("written to disks", s.diskWrittenBytesPerSecond, "rate"),
      ...row("network in", s.networkInBytesPerSecond, "rate"),
      ...row("network out", s.networkOutBytesPerSecond, "rate"),
      ...(s.containers?.memoryBytes ?? []).flatMap((c) => row(`memory of ${c.name}`, c, "bytes")),
      ...(s.containers?.cpuPercent ?? []).flatMap((c) => row(`processor of ${c.name}`, c, "percent")),
    ],
  );
}

/** Rows a list keeps, both for the model and on the page, so an answer can only cite what the page holds. */
const MAX_ROWS = 50;
const MAX_TEXT = 16_000;

// ------------------------------------------------------------ for the model

/**
 * A result as text the model can afford to read. Long lists keep their first
 * rows, and the cut is stated so the answer can say it saw a slice. Prompts and
 * completions are dropped wherever they appear, also as log lines of their own: they
 * are the customer's own model traffic, and Explain's rule about them holds here too.
 */
export function forModel(result: unknown): string {
  for (let rows = MAX_ROWS; ; rows = Math.floor(rows / 2)) {
    const cuts: string[] = [];
    const text = JSON.stringify(result, (key, value) => {
      if (key === "prompt" || key === "completion") return undefined;
      if (typeof value === "string") return key === "body" && isMessage(value) ? LEFT_OUT : clip(value, MAX_STRING);
      if (!Array.isArray(value)) return value;
      if (value.length === 0 && (key === "spans" || key === "logs")) return undefined;
      if (value.length <= rows) return value;
      cuts.push(`${key}: the first ${rows} of ${value.length}`);
      return value.slice(0, rows);
    });
    if (text.length <= MAX_TEXT || rows <= 1) {
      return clip(text, MAX_TEXT) + (cuts.length ? `\nShortened to fit. ${[...new Set(cuts)].join("; ")}.` : "");
    }
  }
}

/**
 * A series as its shape: the ends, the extremes, and at most 40 points along it. A point
 * whose time still runs is among the points, and is neither the last value nor the lowest.
 */
function metricForModel(result: MetricSeriesResult & { notes?: string[] }): string {
  return forModel({
    totalGroups: result.totalGroups,
    ...(result.notes && { notes: result.notes }),
    series: result.series.map(({ group, points }) => {
      const known = points.filter((p): p is { t: string; v: number } => p.v !== null);
      const whole = result.unfinished ? known.filter((p) => p !== points.at(-1)) : known;
      const step = Math.max(1, Math.ceil(points.length / 40));
      const values = known.map((p) => p.v);
      return {
        group,
        min: whole.length ? Math.min(...whole.map((p) => p.v)) : null,
        max: values.length ? Math.max(...values) : null,
        last: whole.at(-1) ?? null,
        // Counted from the end, so the newest point is always one of them.
        points: points.filter((_, i) => (points.length - 1 - i) % step === 0).map((p) => [p.t, p.v]),
      };
    }),
  });
}

// ------------------------------------------------------------- for the page

const when = (iso: string | null) => (iso ? iso.slice(0, 16).replace("T", " ") : "never");
const pct = (value: number | null) => (value === null ? "not measured" : `${Number(value.toFixed(2))}%`);
type Row = Extract<AgentPanel, { kind: "table" }>["rows"][number];

function table(key: string, title: string, href: string | null, columns: string[], rows: Row[], total = rows.length): AgentPanel {
  return {
    kind: "table",
    key,
    title,
    href,
    total,
    columns,
    rows: rows.slice(0, MAX_ROWS).map((row) => ({ ...row, cells: row.cells.map((cell) => clip(cell, 160)) })),
  };
}

const hours = (ms: unknown) => (typeof ms === "number" ? ` in the last ${ms < 3_600_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.round(ms / 3_600_000)} hours`}` : "");
/** The model's own arguments: nothing has checked them yet when the step is named. */
const searchedMs = ({ rangeMs, q }: Args) => (typeof rangeMs === "number" && typeof q === "string" ? searchedRangeMs(rangeMs, q) : rangeMs);
const words = (...parts: unknown[]) => parts.filter((part) => typeof part === "string" && part !== "").join(" ");

type Args = Record<string, unknown>;

/** `user.id = 42 and session.id = s_1`, of arguments that nothing has checked yet. */
const carried = ({ attributes }: Args) =>
  typeof attributes === "object" && attributes !== null ? Object.entries(attributes).map(([key, value]) => `${key} = ${value}`).join(" and ") : "";

/** The page behind a list of runs, over the range that was asked for. With attributes and no range, over a day. */
function runsHref({ status, attributes, rangeMs }: Args): string {
  const carries = Object.entries((attributes ?? {}) as Record<string, string>).map(([key, value]) => ({ key, value }));
  return tracesHref(
    tracesSearchString({
      ...EMPTY_TRACES_FILTERS,
      status: status === "error" ? "error" : "all",
      attributes: carries,
      ...(typeof rangeMs === "number" ? { range: lookBackOver(rangeMs) } : carries.length > 0 && { range: "24h" }),
    }),
  );
}

/** For what a person or their CI wrote. It can hold a password, and Explain hides it in the same incident. */
const maskedForModel = (result: unknown): string =>
  forModel(JSON.parse(JSON.stringify(result, (_, value) => (typeof value === "string" ? masked(value.slice(0, MAX_STRING + MARGIN)) : value))));

/** How each read is named while it runs, and what the page draws from it. */
const READS: Record<ReadTool, { label: string; layer: Layer; detail: (args: Args) => string; panel?: (result: unknown, args: Args) => AgentPanel | undefined; text?: (result: unknown) => string }> = {
  query_traces: {
    label: "Searched traces",
    layer: "api",
    detail: (a) => words(a.status === "error" ? "failed runs" : "runs", a.service && `on ${a.service}`, a.model && `using ${a.model}`, carried(a) && `with ${carried(a)}`, a.q && `matching "${a.q}"`) + hours(searchedMs(a)),
    panel: (result, a) => {
      const { traces, total, notes } = result as { traces: Trace[]; total: number; notes?: string[] };
      return table(
        `traces:${JSON.stringify(a)}`,
        `${a.status === "error" ? "Failed runs" : "Runs"}${notes ? ", the last 7 days" : ""}`,
        runsHref(a),
        ["Run", "Service", "Started, UTC", "Took", "Cost"],
        traces.map((t) => ({ cells: [t.rootName, t.service, when(t.startedAt), fmtMs(t.durationMs), costCell(t.costUsd, t)], href: `/app/traces/${t.id}`, bad: t.status === "error" })),
        total,
      );
    },
  },
  get_trace: {
    label: "Opened a trace",
    layer: "agent",
    detail: (a) => String(a.id ?? "").slice(0, 12),
    panel: (result) => tracePanel(result as Trace),
    text: (result) => clip(describeTrace(result as Trace, 40_000), 40_000),
  },
  search_logs: {
    label: "Searched logs",
    layer: "infra",
    detail: (a) => words(a.minSeverity && `${a.minSeverity} and above`, a.service && `of ${a.service}`, a.pod && `on ${a.pod}`, a.namespace && `in ${a.namespace}`, a.host && `from ${a.host}`, a.q && `matching "${a.q}"`, a.after && "further back") + hours(a.rangeMs),
    panel: (result, a) => {
      const { logs } = result as LogSearchResult;
      return {
        kind: "logs",
        key: `logs:${JSON.stringify(a)}`,
        title: "Log lines",
        href: "/app/logs",
        total: logs.length,
        rows: logs.slice(0, MAX_ROWS).map((l) => ({ ts: l.ts, severity: l.severity, body: clip(l.body, MAX_STRING), pod: l.pod, ...(l.traceId ? { traceId: l.traceId } : {}) })),
      };
    },
  },
  get_service_map: {
    label: "Read the service map",
    layer: "infra",
    detail: () => "",
    panel: (result) => {
      const { nodes, totalServices, peers, totalPeers } = result as Topology;
      const row = (name: string, perMin: number, m: { errorPct: number; p95Ms: number }) => ({ cells: [name, String(Number(perMin.toFixed(1))), pct(m.errorPct), fmtMs(m.p95Ms)], bad: m.errorPct >= 5 });
      return table("map", "Services and what they call", "/app/map", ["Name", "Spans a minute", "Errors", "95% finish within"], [
        ...nodes.map((n) => ({ ...row(n.service, n.spansPerMin, n), href: `/app/services/${encodeURIComponent(n.service)}` })),
        ...peers.map((p) => row(`${peerLabel(p)} (${peerSystem(p.system)})`, p.callsPerMin, p)),
      ], totalServices + totalPeers);
    },
  },
  get_infrastructure: {
    label: "Read servers and the cluster",
    layer: "infra",
    detail: (a) => words(a.server),
    panel: (result, a) => {
      if (a.server) return serverPanel(result as ServerNumbers);
      const s = result as InfraSnapshot & { containers: (InfraContainer & { server: string })[]; notRead: string[] };
      const uncounted = s.notRead.some((part) => part.startsWith("restarts"));
      const share = (part: number | null, whole: number | null = 1) => (part === null || !whole ? "not measured" : `${Math.round((part / whole) * 100)}%`);
      return table(
        "infra",
        "Servers and cluster",
        "/app/infra",
        ["Name", "State", "Processor", "Memory", "Fullest disk"],
        [
          ...s.servers.map((h) => ({
            cells: [h.name, h.quiet ? `server, quiet since ${minuteUtc(h.lastSeen)}` : "server, reporting", share(h.cpuUsed), share(h.memoryUsed), h.fullestDisk ? `${share(h.fullestDisk.used)} of ${h.fullestDisk.mountpoint}` : "not measured"],
            bad: h.quiet,
          })),
          // The biggest ones: a hundred of them would push the cluster off the table.
          ...s.containers.slice(0, 10).map((c) => ({
            cells: [
              `${c.server}/${c.name}`,
              words(c.stoppedSince ? `container, stopped since ${minuteUtc(c.stoppedSince)}` : `container, running${c.restarts || uncounted ? "," : ""}`, c.restarts ? count(c.restarts, "restart") : uncounted ? "restarts not read" : ""),
              c.cpuPercent === null ? "not measured" : `${Math.round(c.cpuPercent)}% of one core`,
              c.memoryBytes === null ? "not measured" : words(fmtBytes(c.memoryBytes), c.memoryLimitBytes ? `(${share(c.memoryBytes, c.memoryLimitBytes)} of its limit)` : ""),
              "",
            ],
            bad: false,
          })),
          ...s.nodes.map((n) => ({
            cells: [n.name, `node, ${n.ready === null ? "readiness not measured" : n.ready ? "ready" : "not ready"}`, share(n.cpuUsageCores, n.cpuAllocatableCores), share(n.memWorkingSetBytes, n.memAllocatableBytes), ""],
            bad: n.ready === false,
          })),
          ...s.pods.map((p) => ({
            cells: [`${p.namespace}/${p.name}`, words(`pod, ${p.phase ?? "phase not measured"}${p.restarts ? "," : ""}`, p.restarts ? count(p.restarts, "restart") : ""), p.cpuLimitCores ? `${share(p.cpuUsageCores, p.cpuLimitCores)} of its limit` : "no limit known", p.memLimitBytes ? `${share(p.memWorkingSetBytes, p.memLimitBytes)} of its limit` : "no limit known", ""],
            bad: p.phase === "failed",
          })),
        ],
        s.totalServers + s.servers.reduce((sum, h) => sum + (h.containers?.total ?? 0), 0) + s.totalNodes + s.totalPods,
      );
    },
  },
  list_issues: {
    label: "Read recurring errors",
    layer: "tool",
    detail: () => "last 24 hours",
    panel: (result) => {
      const { issues, total } = result as IssuesResult;
      return table("issues", "Recurring errors", "/app/issues", ["Error", "Service", "Times", "Last seen, UTC"], issues.map((i) => ({ cells: [i.title, i.service, String(i.count), when(i.lastSeenAt)], href: `/app/traces/${i.exampleTraceId}`, bad: true })), total);
    },
  },
  list_metrics: { label: "Read the list of metrics", layer: "infra", detail: () => "" },
  get_metric_series: {
    label: "Charted a metric",
    layer: "llm",
    detail: (a) => words(a.agg, a.metric, a.range && `over ${a.range}`),
    panel: (result, a) => {
      const q = a as unknown as MetricSeriesQuery;
      const { series, unfinished, notes } = result as MetricSeriesResult & { notes?: string[] };
      return {
        kind: "metric",
        key: `metric:${JSON.stringify(a)}`,
        title: `${q.metric}, ${q.agg}`,
        href: "/app/explore",
        series: series.slice(0, 5).map((s) => ({ name: clip(s.group ?? q.metric, 80), points: s.points })),
        ...(unfinished && { unfinished }),
        ...(notes && { notes }),
      };
    },
    text: (result) => metricForModel(result as MetricSeriesResult),
  },
  get_slo_status: {
    label: "Read objectives",
    layer: "llm",
    detail: () => "",
    panel: (result) => {
      const { slos } = result as { slos: (SloRow & { note?: string | null })[] };
      return table("slos", "Objectives", "/app/slos", ["Objective", "Status", "Now", "Target"], slos.map((s) => ({ cells: [s.name, words(s.status + (s.note ? "." : ""), s.note), pct(s.currentPct), pct(s.target)], bad: s.status === "breached" })));
    },
  },
  list_incidents: {
    label: "Read incidents",
    layer: "tool",
    detail: () => "",
    text: maskedForModel,
    panel: (result) => {
      const { incidents } = result as { incidents: IncidentRow[] };
      return table("incidents", "Incidents", "/app/incidents", ["Incident", "Status", "Started, UTC"], incidents.map((i) => ({ cells: [i.title, i.status, when(i.startedAt)], href: `/app/incidents/${i.id}`, bad: i.status === "ongoing" })));
    },
  },
  get_incident: {
    label: "Opened an incident",
    layer: "tool",
    detail: () => "",
    panel: (result) => {
      const { incident, timeline } = result as { incident: IncidentRow; timeline: IncidentTimeline };
      return table(`incident:${incident.id}`, incident.title, `/app/incidents/${incident.id}`, ["Time, UTC", "What", "Detail"], timeline.entries.map((e) => ({ cells: [when(e.at), e.title, e.detail], bad: e.kind === "alert" || e.kind === "trace" })));
    },
    text: maskedForModel,
  },
  list_alerts: {
    label: "Read alerts",
    layer: "tool",
    detail: () => "",
    text: maskedForModel,
    panel: (result) => {
      const { events } = result as { events: AlertEventRow[] };
      return table("alerts", "Alerts that fired", "/app/alerts", ["Alert", "Severity", "Fired, UTC"], events.map((e) => ({ cells: [e.title, e.severity, when(e.at)], bad: e.severity === "critical" })));
    },
  },
  list_changes: {
    label: "Read recent changes",
    layer: "agent",
    detail: () => "",
    text: maskedForModel,
    panel: (result) => {
      const { changes } = result as { changes: ChangeEventRow[] };
      return table("changes", "Recent changes", "/app/changes", ["Time, UTC", "Change", "Service", "Kind"], changes.map((c) => ({ cells: [when(c.at), c.title, c.service ?? "", c.kind] })));
    },
  },
  get_setup_recipe: { label: "Looked up setup steps", layer: "other", detail: (a) => words(a.target) },
  check_arrival: { label: "Checked what is arriving", layer: "infra", detail: () => "" },
};

// ------------------------------------------------------- tickets in Linear

const searchTickets = z.object({
  query: z.string().trim().min(1).max(300).describe("what the ticket is about, in a few words: the error, the service, what a customer sees"),
  limit: z.number().int().min(1).max(20).default(10),
});
const openTicket = z.object({
  ticket: z.string().trim().regex(/^[A-Za-z]\w{0,19}-\d{1,9}$/, 'a ticket\'s number, such as "ENG-12"').describe('its number, such as "ENG-12"'),
});

/** Far more than anybody reads of one ticket, and little beside one trace. */
const MAX_DESCRIPTION = 8_000;

const ticketForModel = ({ identifier, state, ...ticket }: Ticket) => ({ ticket: identifier, status: state.name, statusType: state.type, ...ticket });

const ticketPanel = (key: string, title: string, tickets: Ticket[]) =>
  table(
    `tickets:${key}`,
    title,
    null,
    ["Ticket", "Title", "Status", "Updated, UTC"],
    tickets.map(({ identifier, title, state, updatedAt, url }) => ({ cells: [identifier, title, state.name, when(updatedAt)], ...(url ? { href: url } : {}) })),
  );

/** What stands in the way of Linear is an answer too: the sentence says who can change it. */
async function runTicketRead(name: TicketRead, input: unknown, { tickets }: AgentContext): Promise<ToolOutcome> {
  const parsed = TICKET_READS[name].safeParse(input);
  if (!parsed.success) return { text: badInput(parsed.error), refused: true };
  try {
    if ("query" in parsed.data) {
      const { query, limit } = parsed.data;
      const found = await tickets.search(query, limit);
      const nothing = found.tickets.length === 0 ? "\nNothing matched. The same problem can have a ticket in other words." : "";
      return {
        text: JSON.stringify({ team: found.team.name, tickets: found.tickets.map(ticketForModel) }) + nothing,
        refused: false,
        panel: ticketPanel(query, `Tickets in Linear, ${found.team.name}`, found.tickets),
      };
    }
    const { team, ticket } = await tickets.open(parsed.data.ticket.toUpperCase());
    if (!ticket) return { text: `Not found: the team ${team.name} has no ticket ${parsed.data.ticket.toUpperCase()}, and obstack reads that team alone.`, refused: true };
    return {
      text: JSON.stringify({ team: team.name, ...ticketForModel(ticket), description: clip(ticket.description, MAX_DESCRIPTION) }),
      refused: false,
      panel: ticketPanel(ticket.identifier, `${ticket.identifier} in Linear`, [ticket]),
    };
  } catch (error) {
    if (error instanceof LinearProblem) return { text: error.message, refused: true };
    throw error;
  }
}

const TICKET_READS = { search_linear_tickets: searchTickets, get_linear_ticket: openTicket };
type TicketRead = keyof typeof TICKET_READS;
const isTicketRead = (name: string): name is TicketRead => Object.hasOwn(TICKET_READS, name);

// ------------------------------------------------------------ the proposals

const proposeIncident = z.object({
  title: z.string().trim().min(1).max(MAX_INCIDENT_TITLE).describe("what is broken, in the words a customer would use"),
  severity: z.enum(INCIDENT_SEVERITIES as unknown as [string, ...string[]]),
  summary: z.string().max(2000).describe("what is known so far and what is not"),
  impact: z.string().max(500).describe("who or what is affected, measured; empty when it has not been measured"),
  startedAt: z.string().describe("when it began, as an ISO UTC instant"),
});

const window = z.enum(ALERT_WINDOWS as unknown as [string, ...string[]]);
const op = z.enum(ALERT_OPS as unknown as [string, ...string[]]);
const onNoData = z
  .literal(ON_NO_DATA_ALERT)
  .optional()
  .describe("also fire when the data stops arriving; leave out to stay silent then");
const groupByMeans = `Watch each of these on its own, by the attributes that tell them apart: ${GROUP_KINDS.map(
  ({ labels, each }) => `${JSON.stringify(labels)} for ${each}`,
).join(", ")}, or an attribute of the metric. Choose it whenever the metric has more than one of them and any one can be in trouble: each fires and recovers by itself, new ones are covered, and the message says which one it is. Without it all of them are one number, and the rule cannot say which. A histogram then takes only avg`;
const proposeAlertRule = z.object({
  name: z.string().trim().min(1).max(120),
  severity: z.enum(["critical", "warning", "info"]),
  condition: z.union([
    z.object({
      source: z.literal("trace"),
      signal: z.enum(TRACE_SIGNALS as unknown as [string, ...string[]]),
      service: z.string().nullable().describe("one service, or null for all of them"),
      window,
      op,
      threshold: z.number(),
      onNoData,
    }),
    z.object({
      source: z.literal("metric"),
      metric: z.string().min(1),
      type: z.enum(["gauge", "sum", "histogram"]),
      agg: z.string().describe("an aggregation the type allows, as get_metric_series takes it; last is the average of what each series read last, so take max or min to catch one of several, such as a full disk"),
      window,
      op,
      threshold: z.number(),
      filters: z.record(z.string(), z.string()).describe("attribute equals value; {} for the whole metric"),
      groupBy: z.array(z.string()).min(1).max(MAX_GROUP_BY).optional().describe(groupByMeans),
      onNoData: onNoData.describe(
        "also fire when the data stops arriving; leave out to stay silent then. Together with groupBy it names the one that stopped, if it had sent regularly for a day; not for each pod, whose name every release changes",
      ),
    }),
    z
      .object({
        source: z.literal("log"),
        service: z.string().nullable().describe("one service, or null for all of them"),
        minSeverity: z.enum(LOG_SEVERITIES).nullable().describe("this severity or worse, or null for every line"),
        text: z.string().max(MAX_LOG_TEXT).nullable().describe("words that all have to be in the line, in any order, or null"),
        window,
        op: z.literal(">"),
        threshold: z.number().describe("a number of lines"),
      })
      .describe("how many log lines match; set at least one of service, minSeverity and text"),
    z
      .object({
        source: z.literal("job"),
        job: z.string().min(1).describe("the name of its runs, exactly as the traces list shows it: the name of the root span, and for n8n that of the workflow"),
        service: z.string().nullable().describe("the service its runs come from; null when the name is enough"),
        every: z.enum(JOB_INTERVALS).describe("the longest time between the ends of two runs that is still fine, so more than the schedule: 25h for a job of every day, 2h for one of every hour, 8d for one of every week"),
      })
      .describe("something that runs on a schedule and stopped: a cron job, a backup, an import, an n8n workflow. It fires when no run has ended for that long. A run that failed counts as a run"),
  ]),
  channelId: z.string().optional().describe("where it notifies; leave out unless you were told which channel to use"),
});

const proposeTicket = z.object({
  title: z.string().trim().min(1).max(200).describe("what is wrong, in one line"),
  description: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .describe("Markdown: what is wrong, since when, how often, the evidence with links to the obstack pages you read, and what to check after the fix. No secrets and no personal data"),
});

async function runTicketProposal(input: unknown, { tickets }: AgentContext, backed: ReadonlySet<string>): Promise<ToolOutcome> {
  const parsed = proposeTicket.safeParse(input);
  if (!parsed.success) return { text: badInput(parsed.error), refused: true };
  const app = appOrigin();
  const draft = ticketDraft(parsed.data, backed, app);
  if (!draft.title || !draft.description) return { text: "INVALID_INPUT: the title or the description has nothing in it that a person can read", refused: true };
  try {
    const team = await tickets.place();
    return { text: WAITING, refused: false, proposal: { kind: "linear_ticket", input: draft, team, app } };
  } catch (error) {
    if (error instanceof LinearProblem) return { text: error.message, refused: true };
    throw error;
  }
}

const WAITING = "Proposed. The engineer now sees it as a card and decides. Nothing has changed yet.";

/** A rule on a job that has never run would wait for ever, and a card does not show that. The names that did run say so to the model. */
async function withKnownJob(condition: AlertCondition, ctx: McpContext): Promise<{ condition: AlertCondition; problem?: string }> {
  if (condition.source !== "job") return { condition };
  const seen = await unlessLate(jobsSeen(ctx.ch));
  const runs = seen?.jobs.filter((j) => j.name === condition.job && (condition.service === null || j.service === condition.service)) ?? [];
  if (runs.length === 1) return { condition: { ...condition, service: runs[0].service || null } };
  if (runs.length > 1) return { condition, problem: `More than one service has runs called "${condition.job}". Pass one of them: ${runs.map((j) => j.service || "null").join(", ")}` };
  // Without the whole list nobody can say that the name is wrong.
  if (!seen || seen.more) return { condition };
  const names = seen.jobs.filter((j) => !j.request).slice(0, 40).map((j) => `"${j.name}"${j.service && ` of ${j.service}`}`);
  return {
    condition,
    problem: `obstack has seen no run of "${condition.job}"${condition.service === null ? "" : ` of ${condition.service}`}, so the rule could not alert. ${
      names.length > 0 ? `These have run: ${names.join(", ")}. Take one of them, or ask the engineer.` : "Nothing has reported a run yet."
    } How a cron job reports its runs: [the guide](/docs/guides/cron-jobs)`,
  };
}

async function runProposal(name: string, input: unknown, ctx: McpContext): Promise<ToolOutcome> {
  const refused = (text: string): ToolOutcome => ({ text, refused: true });

  if (name === "propose_incident") {
    const parsed = proposeIncident.safeParse(input);
    if (!parsed.success) return refused(badInput(parsed.error));
    const started = Date.parse(parsed.data.startedAt);
    if (!Number.isFinite(started) || started > ctx.nowMs + 60_000) return refused("startedAt must be an ISO instant that is not in the future");
    const input_ = { ...parsed.data, startedAt: new Date(started).toISOString() };
    return { text: WAITING, refused: false, proposal: { kind: "incident", input: input_ as Extract<AgentProposalInput, { kind: "incident" }>["input"] } };
  }

  const parsed = proposeAlertRule.safeParse(input);
  if (!parsed.success) return refused(badInput(parsed.error));
  const condition = validateAlertCondition(parsed.data.condition);
  if (!condition.ok) return refused(condition.error);
  const { condition: wantedCondition, problem } = await withKnownJob(condition.condition, ctx);
  if (problem) return refused(problem);
  const channels = (await listNotificationChannels(ctx.workspaceId, ctx.query)).filter((channel) => channel.enabled);
  const wanted = parsed.data.channelId;
  const channel = wanted ? channels.find((c) => c.id === wanted) : channels.length === 1 ? channels[0] : undefined;
  if (!channel) {
    return refused(
      channels.length === 0
        ? "This workspace has no notification channel, and a rule needs one. The engineer can add it on [Alerts](/app/alerts)."
        : `Ask the engineer which channel to notify, then pass its id: ${channels.map((c) => `${c.name} (${c.id})`).join(", ")}`,
    );
  }
  const { name: ruleName, severity } = parsed.data;
  return {
    text: WAITING,
    refused: false,
    proposal: { kind: "alert_rule", channelName: channel.name, input: { name: ruleName, severity, condition: wantedCondition, channelId: channel.id, runbook: null } },
  };
}

// --------------------------------------------------------------- the surface

const badInput = (error: z.ZodError) =>
  `INVALID_INPUT: ${error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ")}`;

const schema = (shape: z.ZodType) => {
  const json = z.toJSONSchema(shape, { io: "input" }) as Record<string, unknown>;
  delete json.$schema;
  return json;
};

/** The same tools in the same order on every request: the model holds a conversation to the list it began with. */
export const AGENT_TOOLS: readonly ModelTool[] = [
  ...MCP_TOOLS.filter((spec) => spec.name in READS).map((spec) => ({
    name: spec.name,
    description:
      spec.name === "get_trace"
        ? "One trace by id: every span across the api, agent, tool, llm and infra layers, with its timing, error, tokens, correlated logs and Kubernetes events. Prompts and completions are withheld."
        : `${spec.description}. Example: ${spec.example}`,
    input_schema: schema(TOOL_DEFINITIONS[spec.name].inputSchema),
  })),
  {
    name: "search_linear_tickets",
    description:
      "Search the tickets in Linear, open and closed ones, by what they are about. It finds words and what means the same, best match first, and answers each one's number, title, status, dates and link. obstack reads the one team that an owner of this workspace chose. Use it when somebody asks whether there is a ticket, and before you suggest a new one.",
    input_schema: schema(searchTickets),
  },
  {
    name: "get_linear_ticket",
    description: "Open one ticket in Linear by its number, with its description. Comments and people are not read.",
    input_schema: schema(openTicket),
  },
  {
    name: "propose_incident",
    description: "Suggest opening an incident. The engineer sees a card and decides; this opens nothing by itself. Check list_incidents first so one is not opened twice.",
    input_schema: schema(proposeIncident),
  },
  {
    name: "propose_alert_rule",
    description: "Suggest an alert rule over a trace signal, a metric, a count of log lines or a job that has to run on a schedule. For servers, containers or nodes make one metric rule with groupBy, and not one rule for each of them. The engineer sees a card and decides; this creates nothing by itself.",
    input_schema: schema(proposeAlertRule),
  },
  {
    name: "propose_linear_ticket",
    description:
      "Suggest a ticket in Linear for the team that this workspace chose. Call search_linear_tickets first, so that no second ticket is made for the same thing: when there is one, name it instead. Write for somebody who was not here: what is wrong, since when, how often, the evidence with links to the obstack pages you read, and what to check after the fix. The engineer sees a card and decides; this makes no ticket by itself.",
    input_schema: schema(proposeTicket),
  },
];

const isRead = (name: string): name is ReadTool => Object.hasOwn(READS, name);

/** How the agent's own tools are named while they run. */
const OWN: Record<string, { label: string; detail: (args: Args) => string }> = {
  search_linear_tickets: { label: "Searched tickets in Linear", detail: (a) => words(a.query && `matching "${a.query}"`) },
  get_linear_ticket: { label: "Opened a ticket in Linear", detail: (a) => words(a.ticket) },
  propose_incident: { label: "Suggested an incident", detail: (a) => words(a.title) },
  propose_alert_rule: { label: "Suggested an alert rule", detail: (a) => words(a.name) },
  propose_linear_ticket: { label: "Suggested a ticket", detail: (a) => words(a.title) },
};

/** The line the page shows while a tool runs. */
export function describeStep(id: string, name: string, input: unknown): AgentStep {
  const args = (typeof input === "object" && input !== null ? input : {}) as Args;
  if (isRead(name)) {
    const { label, layer, detail } = READS[name];
    return { id, label, layer, detail: clip(detail(args), 120), state: "running" };
  }
  const { label, detail } = Object.hasOwn(OWN, name) ? OWN[name] : { label: "Tried something it cannot do", detail: () => "" };
  return { id, label, layer: "tool", detail: clip(detail(args), 120), state: "running" };
}

/** `backed`: what the evidence in this conversation has led to so far, for the links in a ticket. */
export async function runTool(name: string, input: unknown, ctx: AgentContext, backed: ReadonlySet<string> = new Set()): Promise<ToolOutcome> {
  if (isTicketRead(name)) return runTicketRead(name, input, ctx);
  if (name === "propose_linear_ticket") return runTicketProposal(input, ctx, backed);
  if (name === "propose_incident" || name === "propose_alert_rule") return runProposal(name, input, ctx);
  if (!isRead(name)) return { text: `There is no tool called "${clip(name, 60)}".`, refused: true };

  const tool = TOOL_DEFINITIONS[name];
  const parsed = tool.inputSchema.safeParse(input);
  if (!parsed.success) return { text: badInput(parsed.error), refused: true };
  const result = await tool.handler(parsed.data, ctx);
  if (result.isError || !result.structuredContent) return { text: result.content[0]?.text ?? "No result.", refused: true };

  const { panel, text } = READS[name];
  const told = name === "list_issues" ? await withoutSaidIn(result.structuredContent as unknown as IssuesResult, ctx) : result.structuredContent;
  return { text: (text ?? forModel)(told), refused: false, panel: panel?.(result.structuredContent, parsed.data as Args) };
}

/**
 * What was said, as it would stand in a title: with one word for each quote, number and id
 * (`queries/issues.ts`). An error that begins with "Can't" has a mark in front of it, and
 * then the marks in the text pair up the other way.
 */
function* asInTitles(texts: string[]): Generator<string> {
  for (const said of texts.flatMap(utterances)) {
    yield said;
    for (const mark of ["", "'", '"'].filter((one) => said.includes(one))) {
      yield `${mark}${said}`.replace(/'[^']*'|"[^"]*"/g, "<str>").replace(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b|\b[\da-f]{8,}\b|\d+/gi, "<num>");
    }
  }
}

/**
 * An error can repeat what was said in its run. The page shows it all the same, and the model
 * reads it without. One word alone is mostly the name of an error, and is told of a long run too.
 */
async function withoutSaidIn({ issues, total }: IssuesResult, ctx: AgentContext): Promise<IssuesResult> {
  const read = await readModelTextsOfEach(ctx, issues.map((issue) => issue.exampleTraceId)).catch(() => null);
  const told = [...issues];
  // One run after another, because what a title is compared with is many times as large as what was said.
  for (const traceId of new Set(issues.map((issue) => issue.exampleTraceId))) {
    const texts = read?.get(traceId) ?? null;
    const said = saidIn(asInTitles(texts ?? []));
    for (const [i, issue] of issues.entries()) {
      if (issue.exampleTraceId !== traceId) continue;
      const isSure = (texts !== null && said.isWhole) || isOneWord(issue.title);
      told[i] = { ...issue, title: isSure ? withoutSaid(issue.title.slice(0, 2 * MAX_STRING), said) : MAY_REPEAT };
    }
    // Whoever else is waiting for this process gets their turn.
    await new Promise((resolve) => setImmediate(resolve));
  }
  return { issues: told, total };
}
