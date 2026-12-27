import "server-only";
import { z } from "zod";
import {
  API_KEY_PLACEHOLDER,
  connectors,
  resolveStepSnippet,
} from "@/components/connections/connectors";
import { snippetsFor } from "@/components/onboarding/snippets";
import { GITHUB_ACTIONS_DEPLOY_STEP } from "@/lib/change-types";
import type { InfraLate } from "@/lib/infra-types";
import { SEVERITY_ORDER } from "@/lib/logs-filter";
import {
  MCP_CANNOT_MINT_SENTENCE,
  MCP_KEY_NAME_PREFIX,
  MCP_SETUP_TARGETS,
  MCP_TOOL_NAMES,
  type McpSetupTarget,
  type McpToolName,
} from "@/lib/mcp-types";
import { refusalNote, shownRefusals } from "@/lib/key-refusals";
import { minuteUtc } from "@/lib/infra-words";
import { serverInNumbers } from "@/lib/server-history";
import { spanTree } from "@/lib/span-tree";
import { MAX_ATTRIBUTE_FILTERS } from "@/lib/traces-filter";
import { MAX_FILTER_KEY_CHARS, MAX_FILTER_VALUE_CHARS } from "@/lib/metric-filters";
import { metricNotes } from "@/lib/metric-notes";
import { VALID_AGGS, type MetricAgg, type MetricSeriesQuery } from "@/lib/metrics-types";
import { listAlertEvents, listAlertRules } from "@/server/alerts";
import { KEY_NAME_MAX, issueApiKey, parseKeyName } from "@/server/api-keys";
import { listChangeEvents } from "@/server/changes";
import { readIncidentTimeline } from "@/server/incident-timeline";
import { getIncident, listIncidents } from "@/server/incidents";
import { resolveIngestEndpoints } from "@/server/ingest-endpoint";
import { REFUSAL_DAYS, getIngestHealth, getRefusals, type KeyHealth, type KeyRefusals } from "@/server/ingest-health";
import { ok, refusal, type McpContext, type McpToolResult } from "@/server/mcp/context";
import { getOnboardingStatus } from "@/server/onboarding";
import { compareContainers, queryInfraSnapshot } from "@/server/queries/infra";
import { listIssues } from "@/server/queries/issues";
import type { LogSearchResult } from "@/server/queries/logs";
import { listMetricCatalog, queryMetricSeries } from "@/server/queries/metrics";
import { postgresTelemetry, ReadTimeout, unlessLate } from "@/server/telemetry-store";
import { queryServerPage } from "@/server/queries/server-history";
import { queryTopology } from "@/server/queries/topology";
import { splitSearchTerms } from "@/server/queries/traces";
import { readSloSilence } from "@/server/slo-silence";
import { listSlos } from "@/server/slos";
import { getUsage } from "@/server/usage";

/**
 * The handler map (S8.1 D648/D649/D665–D667): typed TOTAL over `McpToolName`,
 * so a name in the registry without a handler here is a compile error and
 * never a runtime "unknown tool". Each entry is a zod face that mirrors its
 * contract's own filter — every field, none invented — and ONE call into an
 * existing export with the contract object returned verbatim. Array contracts
 * ride under a named key (`{ slos }`, `{ changes }`, `{ metrics }`) because a
 * structured result is an object; nothing inside them is reshaped.
 *
 * Every failure is a product sentence (D650): a miss is the `NO_SUCH_*` shape,
 * a store that cannot be reached is `guard`'s sentence with the cause logged
 * once — never a stack, never SQL, never a host, never a workspace id. The
 * handlers close over `ctx` and see no token; the workspace is a parameter and
 * never ambient (D113/D643).
 */
export interface ToolDefinition<Args = unknown> {
  name: McpToolName;
  inputSchema: z.ZodObject<z.ZodRawShape>;
  handler: (args: Args, ctx: McpContext) => Promise<McpToolResult>;
}

/** D650: the `NO_SUCH_*` sentence shape verbatim — "no <thing> with this id in your workspace". */
export const noSuch = (thing: string) => `no ${thing} with this id in your workspace`;

/** A store the request could not read: one log line naming the tool and the cause, one sentence for the agent. */
async function guard(tool: McpToolName, store: string, read: () => Promise<McpToolResult>): Promise<McpToolResult> {
  try {
    return await read();
  } catch (error) {
    console.error(`[mcp] ${tool}: ${store} did not answer`, error);
    return refusal(`obstack could not read ${store} for this request`);
  }
}

/** The bound every window shares: 30 days, the longest retention any plan holds (D693). */
const RANGE_MS_MAX = 30 * 24 * 60 * 60 * 1000;
/**
 * The most that a trace search with text goes back on Postgres. It reads every prompt
 * and log line of its window: at 5 million events a month, 30 days of them took about
 * as long as the 30 seconds a read may take, or longer, and then there was no answer.
 * Attributes alone have no such limit: over the same 30 days they took about 10 at most.
 */
const TEXT_RANGE_MS_MAX = 7 * 24 * 60 * 60 * 1000;
/** The list bound the trace page uses (`TRACE_PAGE_SIZE`), applied to the two lists the stores floor but do not cap. */
const LIST_MAX = 200;
const asObject = (value: unknown) => value as Record<string, unknown>;

// ---------------------------------------------------------------- the reads

/** The window that `query_traces` searches when it is asked for this one. */
export function searchedRangeMs(rangeMs: number | undefined, q: string | undefined): number | undefined {
  const cut = rangeMs !== undefined && rangeMs > TEXT_RANGE_MS_MAX && splitSearchTerms(q ?? "").length > 0 && postgresTelemetry();
  return cut ? TEXT_RANGE_MS_MAX : rangeMs;
}

/** Under the 300 characters that the assistant keeps of a string. */
function searchedOnly(rangeMs: number, nowMs: number): string {
  const [from, to] = [nowMs - rangeMs, nowMs].map((ms) => minuteUtc(new Date(ms).toISOString()));
  return `The text was searched only in the last 7 days, from ${from} to ${to}, and not in the whole range asked for. Older traces were not searched, so it is not known whether one matches. Without q the other filters cover the whole range.`;
}

const queryTraces: ToolDefinition<{
  q?: string;
  status?: "all" | "ok" | "error";
  service?: string;
  model?: string;
  minMs?: number;
  minCostUsd?: number;
  maxCostUsd?: number;
  attributes?: Record<string, string>;
  rangeMs?: number;
  page?: number;
}> = {
  name: "query_traces",
  inputSchema: z.object({
    q: z.string().max(200).optional().describe("free text, per the search contract; it can shorten rangeMs"),
    status: z.enum(["all", "ok", "error"]).optional(),
    service: z.string().max(200).optional().describe("exact membership in the trace's services"),
    model: z.string().max(200).optional().describe("exact membership in the trace's models"),
    minMs: z.number().int().nonnegative().optional(),
    minCostUsd: z.number().nonnegative().optional(),
    maxCostUsd: z.number().nonnegative().optional(),
    attributes: z
      .record(z.string().min(1).max(MAX_FILTER_KEY_CHARS), z.string().min(1).max(MAX_FILTER_VALUE_CHARS))
      .refine((attributes) => Object.keys(attributes).length <= MAX_ATTRIBUTE_FILTERS, `at most ${MAX_ATTRIBUTE_FILTERS} attributes`)
      .optional()
      .describe(`span attributes the app sent and their exact values, as text, such as {"user.id": "42"}; each has to be on a span of the trace; at most ${MAX_ATTRIBUTE_FILTERS}`),
    rangeMs: z.number().int().positive().max(RANGE_MS_MAX).optional().describe("window back from now; default 6h, at most 30 days; with q at most 7 days are searched where telemetry is in Postgres, and notes says so"),
    page: z.number().int().positive().optional().describe("1-based page of 200"),
  }),
  handler: (filter, ctx) =>
    guard("query_traces", "the trace store", async () => {
      const rangeMs = searchedRangeMs(filter.rangeMs, filter.q);
      if (rangeMs === undefined || rangeMs === filter.rangeMs) return ok(asObject(await ctx.data.searchTraces(filter)));
      const notes = [searchedOnly(rangeMs, Date.now())];
      return ok({ notes, ...(await ctx.data.searchTraces({ ...filter, rangeMs })) });
    }),
};

const getTrace: ToolDefinition<{ id: string }> = {
  name: "get_trace",
  inputSchema: z.object({ id: z.string().min(1).max(64).describe("the trace id, as the product shows it") }),
  handler: ({ id }, ctx) =>
    guard("get_trace", "the trace store", async () => {
      const trace = await ctx.data.getTrace(id);
      if (!trace) return refusal(noSuch("trace"));
      const cutOff = spanTree(trace.spans).filter((row) => row.top === "orphan").map((row) => row.span.id);
      return ok(asObject(cutOff.length ? { ...trace, parentNotReceived: cutOff } : trace));
    }),
};

/** How long the lines wait for the names of the servers. */
const SERVERS_WAIT_MS = 2_000;

/** The answer with the servers, and with the services and pods of the chosen one. `hosts` is null when they took too long. */
async function withServers({ servers, late, ...found }: LogSearchResult) {
  let timer: NodeJS.Timeout | undefined;
  const waited = new Promise<null>((resolve) => (timer = setTimeout(resolve, SERVERS_WAIT_MS, null)));
  const known = late ? await Promise.race([late, waited]) : servers;
  clearTimeout(timer);
  return { ...found, hosts: null, ...known };
}

const searchLogs: ToolDefinition<{
  q?: string;
  minSeverity?: (typeof SEVERITY_ORDER)[number];
  namespace?: string;
  host?: string;
  service?: string;
  pod?: string;
  onTraceOnly?: boolean;
  rangeMs?: number;
  after?: string;
  nowMs?: number;
}> = {
  name: "search_logs",
  inputSchema: z.object({
    q: z.string().max(200).optional().describe("free text over the log body"),
    minSeverity: z.enum(SEVERITY_ORDER as unknown as [string, ...string[]]).optional().describe("severity floor"),
    namespace: z.string().max(253).optional().describe("exact Kubernetes namespace"),
    host: z.string().max(253).optional().describe("exact name of a server or a device, the host.name its lines carry"),
    service: z.string().max(200).optional().describe("exact service name"),
    pod: z.string().max(253).optional().describe("exact pod name; two namespaces can have a pod of the same name"),
    onTraceOnly: z.boolean().optional().describe("only lines carrying a trace id"),
    rangeMs: z.number().int().positive().max(RANGE_MS_MAX).optional(),
    after: z.string().max(200).optional().describe("id of the last line you have: answers with the older lines that follow it"),
    nowMs: z.number().int().positive().max(Date.UTC(2200, 0)).optional().describe("with after: the nowMs of the first answer, so that the window does not move"),
  }),
  handler: ({ after, nowMs = Date.now(), ...filter }, ctx) =>
    guard("search_logs", "the log store", async () => {
      if (after === undefined) return ok(asObject(await withServers(await ctx.data.searchLogs(filter))));
      const older = await ctx.data.olderLogs(filter, after, nowMs);
      return older ? ok(asObject(older)) : refusal("after is not the id of a log line: take it from a line of search_logs");
    }),
};

const getServiceMap: ToolDefinition<Record<string, never>> = {
  name: "get_service_map",
  inputSchema: z.object({}),
  handler: (_args, ctx) => guard("get_service_map", "the trace store", async () => ok(asObject(await queryTopology(ctx.ch)))),
};

/** In words, because the null and the empty list in their place would be taken for none. */
const NOT_READ: Record<keyof InfraLate, string> = {
  restarts: "restarts: counting them for all containers took too long, so every null there is unknown, not zero. With a server's name this tool counts that server's",
  rightsizing: "recs: going through a day of usage took too long, so the empty list does not mean that there is no advice",
};

const getInfrastructure: ToolDefinition<{ server?: string }> = {
  name: "get_infrastructure",
  inputSchema: z.object({
    server: z.string().max(253).optional().describe("exact server name, its host.name: that server's last 24 hours instead of the list"),
  }),
  // The page shows more pods and containers than a list here holds, so the rest is
  // counted. The containers of all servers are one list: the biggest anywhere first.
  handler: ({ server }, ctx) =>
    guard("get_infrastructure", "the metrics store", async () => {
      if (server) {
        const page = await queryServerPage(ctx.ch, server, "24h");
        return page ? ok(serverInNumbers(page)) : refusal("no server reports under this name in your workspace; get_infrastructure({}) lists them");
      }
      const snapshot = await queryInfraSnapshot(ctx.ch);
      const { nodes, recs, notRead } = snapshot;
      const pods = snapshot.pods.slice(0, LIST_MAX);
      const servers = snapshot.servers.map(({ containers, ...row }) => ({
        ...row,
        containers: containers && { total: containers.total, stopped: containers.stopped, quietSince: containers.quietSince },
      }));
      const containers = snapshot.servers
        .flatMap((s) => (s.containers?.list ?? []).map((c) => ({ server: s.name, ...c })))
        .sort(compareContainers)
        .slice(0, LIST_MAX);
      const notListed = {
        servers: snapshot.totalServers - servers.length,
        containers: servers.reduce((sum, s) => sum + (s.containers?.total ?? 0), 0) - containers.length,
        nodes: snapshot.totalNodes - nodes.length,
        pods: snapshot.totalPods - pods.length,
        recs: snapshot.totalRecs - recs.length,
      };
      return ok({ ...snapshot, servers, containers, pods, notListed, notRead: notRead.map((part) => NOT_READ[part]) });
    }),
};

const listIssuesTool: ToolDefinition<Record<string, never>> = {
  name: "list_issues",
  inputSchema: z.object({}),
  handler: (_args, ctx) => guard("list_issues", "the trace store", async () => ok(asObject(await listIssues(ctx.ch)))),
};

const listMetrics: ToolDefinition<Record<string, never>> = {
  name: "list_metrics",
  inputSchema: z.object({}),
  handler: (_args, ctx) =>
    guard("list_metrics", "the metrics store", async () => {
      const metrics = await unlessLate(listMetricCatalog(ctx.ch));
      return metrics ? ok({ metrics }) : refusal(LIST_TOO_LONG);
    }),
};

const LIST_TOO_LONG =
  "the list of metrics took too long to read; try again, or ask get_metric_series for a metric whose name and type you know";

const METRIC_AGGS = ["avg", "min", "max", "last", "sum", "rate", "p50", "p90", "p95", "p99"] as const satisfies readonly MetricAgg[];

const TOO_MUCH_DATA =
  "this chart is too much data for one read; ask for a shorter range, or filter by one of the metric's attributes (list_metrics has their names)";

const getMetricSeries: ToolDefinition<MetricSeriesQuery> = {
  name: "get_metric_series",
  inputSchema: z.object({
    metric: z.string().min(1).max(200),
    type: z.enum(["gauge", "sum", "histogram"]).describe("REQUIRED — the catalog's type for the name (D384)"),
    range: z.enum(["1h", "6h", "24h"]),
    agg: z.enum(METRIC_AGGS),
    groupBy: z.string().max(200).nullable().default(null).describe("an attribute to group by, or null"),
    filters: z.record(z.string().max(MAX_FILTER_KEY_CHARS), z.string().max(MAX_FILTER_VALUE_CHARS)).default({}).describe("attribute equals value"),
  }),
  handler: (q, ctx) => {
    // The contract's own request error, stated before the store is asked
    // (D363 §0): an aggregation the type cannot take is a product sentence.
    if (!VALID_AGGS[q.type].includes(q.agg)) {
      return Promise.resolve(refusal(`invalid aggregation "${q.agg}" for metric "${q.metric}" (type "${q.type}")`));
    }
    return guard("get_metric_series", "the metrics store", () =>
      queryMetricSeries(ctx.ch, q).then(
        (result) => {
          const notes = metricNotes(q, result);
          return ok(asObject(notes.length ? { ...result, notes } : result));
        },
        (error: unknown) => {
          if (error instanceof ReadTimeout) return refusal(TOO_MUCH_DATA);
          throw error;
        },
      ),
    );
  },
};

const getSloStatus: ToolDefinition<Record<string, never>> = {
  name: "get_slo_status",
  inputSchema: z.object({}),
  // `note` is the sentence the page has on the card: a status alone says nothing
  // about a service that sends no traces.
  handler: (_args, ctx) =>
    guard("get_slo_status", "the SLO store", async () => {
      const slos = await listSlos(ctx.workspaceId, ctx.query);
      const silence = await readSloSilence(ctx.ch, slos);
      return ok({ slos: slos.map((slo) => ({ ...slo, note: silence.get(slo.id)?.text ?? null })) });
    }),
};

const listIncidentsTool: ToolDefinition<Record<string, never>> = {
  name: "list_incidents",
  inputSchema: z.object({}),
  handler: (_args, ctx) =>
    guard("list_incidents", "the incident store", async () => ok(asObject(await listIncidents(ctx.workspaceId, ctx.query)))),
};

const getIncidentTool: ToolDefinition<{ id: string }> = {
  name: "get_incident",
  inputSchema: z.object({ id: z.string().min(1).max(64) }),
  handler: ({ id }, ctx) =>
    guard("get_incident", "the incident store", async () => {
      const incident = await getIncident(ctx.workspaceId, id, ctx.query);
      if (!incident) return refusal(noSuch("incident"));
      // The incident page's own two trips (D530): the row, then the stitch
      // under the plan's retention floor — the same clock, the same legs.
      const usage = await getUsage(ctx.workspaceId, ctx.query);
      const timeline = await readIncidentTimeline(
        ctx.workspaceId,
        incident,
        usage.retentionDays,
        usage.planName,
        ctx.ch,
        ctx.query,
      );
      return ok({ incident, timeline });
    }),
};

const listAlerts: ToolDefinition<{ eventLimit: number }> = {
  name: "list_alerts",
  inputSchema: z.object({
    eventLimit: z.number().int().min(1).max(LIST_MAX).default(50).describe("how many recent events, newest first"),
  }),
  handler: ({ eventLimit }, ctx) =>
    guard("list_alerts", "the alert store", async () => {
      const [rules, events] = await Promise.all([
        listAlertRules(ctx.workspaceId, ctx.query),
        listAlertEvents(ctx.workspaceId, eventLimit, ctx.query),
      ]);
      return ok({ rules, events });
    }),
};

const listChanges: ToolDefinition<{ limit: number }> = {
  name: "list_changes",
  inputSchema: z.object({
    limit: z.number().int().min(1).max(LIST_MAX).default(50).describe("how many events, newest first"),
  }),
  handler: ({ limit }, ctx) =>
    guard("list_changes", "the change store", async () => ok({ changes: await listChangeEvents(ctx.workspaceId, limit, ctx.query) })),
};

// ----------------------------------------------------------------- the setup

const getSetupRecipe: ToolDefinition<{ target: string }> = {
  name: "get_setup_recipe",
  inputSchema: z.object({
    target: z.string().min(1).max(40).describe(`one of: ${MCP_SETUP_TARGETS.join(", ")}`),
  }),
  async handler({ target }) {
    if (!(MCP_SETUP_TARGETS as readonly string[]).includes(target)) {
      return refusal(`no recipe for "${target}" — the targets are ${MCP_SETUP_TARGETS.join(", ")}`);
    }
    // The deployment's REAL endpoints (D277) and the key placeholder — D673:
    // the placeholder stays, and the user puts the key in their env file; a
    // token never travels in a tool argument or a recipe body.
    if (target === "github-actions") {
      // D671 (T5): the deploy step from the constant the docs page's fence is
      // pinned to — it names the workflow's own variables, never an endpoint
      // of ours, so nothing here is substituted.
      return ok({
        target: "github-actions" as McpSetupTarget,
        kind: "recipe",
        label: "GitHub Actions deploys",
        code: GITHUB_ACTIONS_DEPLOY_STEP,
        docs: "/docs/connectors/github-actions",
        keyPlaceholder: API_KEY_PLACEHOLDER,
      });
    }
    const endpoints = resolveIngestEndpoints();
    const tab = snippetsFor(API_KEY_PLACEHOLDER, endpoints).find((t) => t.id === target);
    if (tab) {
      if (tab.absence) return refusal(tab.absence);
      return ok({ target: target as McpSetupTarget, kind: "sdk", label: tab.label, code: tab.code, keyPlaceholder: API_KEY_PLACEHOLDER });
    }
    const connector = connectors.find((c) => c.slug === target);
    if (!connector || connector.status !== "available" || !connector.connectSteps?.length) {
      return refusal(`no recipe for "${target}" — the targets are ${MCP_SETUP_TARGETS.join(", ")}`);
    }
    const steps = connector.connectSteps.map((step) => {
      if (!step.snippet) return { title: step.title, body: step.body ?? null, code: null, absence: null };
      const resolved = resolveStepSnippet(step.snippet, endpoints);
      return "code" in resolved
        ? { title: step.title, body: step.body ?? null, code: resolved.code, absence: null }
        : { title: step.title, body: step.body ?? null, code: null, absence: resolved.absence };
    });
    return ok({ target: target as McpSetupTarget, kind: "connector", label: connector.name, steps, ...(connector.guide && { docs: connector.guide }), keyPlaceholder: API_KEY_PLACEHOLDER });
  },
};

const issueIngestKey: ToolDefinition<{ name: string }> = {
  name: "issue_ingest_key",
  inputSchema: z.object({
    name: z.string().min(1).max(KEY_NAME_MAX - MCP_KEY_NAME_PREFIX.length).describe("what the key is for, e.g. checkout-api"),
  }),
  async handler({ name }, ctx) {
    // D666: the one mutation, gated on the scope — a refusal, never a 401 (the
    // caller is authenticated, just not allowed).
    if (ctx.scope !== "setup") return refusal(MCP_CANNOT_MINT_SENTENCE);
    const parsed = parseKeyName(`${MCP_KEY_NAME_PREFIX}${name}`);
    if (!parsed) return refusal(`give the key a name — 1 to ${KEY_NAME_MAX - MCP_KEY_NAME_PREFIX.length} characters`);
    return guard("issue_ingest_key", "the key store", async () => {
      // Always an `ingest` key: a setup key mints the credential the app exports
      // with and nothing that reads or sets up. Shown once, here (D98).
      const { token, key } = await issueApiKey(ctx.workspaceId, parsed, "ingest", ctx.query);
      return ok({
        token,
        key: { id: key.id, name: key.name, prefix: key.prefix, scope: key.scope, createdAt: key.createdAt.toISOString() },
        shownOnce: true,
      });
    });
  },
};

/**
 * What was refused last on a key, with the sentence that Connections has under it. The
 * reason stays a field of its own: ingest wrote it, but a name in it is the sender's.
 */
function lastRefusal(key: KeyHealth, refusals: KeyRefusals | undefined) {
  const note = refusalNote({ ...key, refusals: refusals ? shownRefusals(refusals) : null }, REFUSAL_DAYS);
  return note && { at: refusals?.last.toISOString() ?? null, note, reason: refusals?.why ?? null };
}

const checkArrival: ToolDefinition<{ keyId?: string }> = {
  name: "check_arrival",
  inputSchema: z.object({ keyId: z.string().min(1).max(64).optional().describe("narrow to one key") }),
  handler: ({ keyId }, ctx) =>
    guard("check_arrival", "the health store", async () => {
      const [status, health, refusals] = await Promise.all([
        getOnboardingStatus(ctx.workspaceId, ctx.data, ctx.query),
        getIngestHealth(ctx.workspaceId, ctx.query),
        getRefusals(ctx.workspaceId, ctx.query),
      ]);
      const keys = (keyId ? health.keys.filter((k) => k.keyId === keyId) : health.keys).map((k) => ({
        keyId: k.keyId,
        name: k.name,
        prefix: k.prefix,
        revoked: k.revoked,
        accepted: k.accepted,
        droppedDecode: k.droppedDecode,
        droppedUnsupported: k.droppedUnsupported,
        droppedQuota: k.droppedQuota,
        droppedCardinality: k.droppedCardinality,
        lastEventAt: k.lastEventAt ? k.lastEventAt.toISOString() : null,
        lastRefusal: lastRefusal(k, refusals.get(k.keyId)),
      }));
      if (keyId && keys.length === 0) return refusal(noSuch("key"));
      return ok({
        arrived: keyId ? keys.some((k) => k.lastEventAt !== null) : status.arrived,
        firstTrace: status.firstTrace,
        asOf: health.asOf ? health.asOf.toISOString() : null,
        keys,
      });
    }),
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyDefinition = ToolDefinition<any>;

export const TOOL_DEFINITIONS: Readonly<Record<McpToolName, AnyDefinition>> = {
  query_traces: queryTraces,
  get_trace: getTrace,
  search_logs: searchLogs,
  get_service_map: getServiceMap,
  get_infrastructure: getInfrastructure,
  list_issues: listIssuesTool,
  list_metrics: listMetrics,
  get_metric_series: getMetricSeries,
  get_slo_status: getSloStatus,
  list_incidents: listIncidentsTool,
  get_incident: getIncidentTool,
  list_alerts: listAlerts,
  list_changes: listChanges,
  get_setup_recipe: getSetupRecipe,
  issue_ingest_key: issueIngestKey,
  check_arrival: checkArrival,
};

/** T3's `notYet()` set — empty since T4, and `tools.test.ts` pins it empty. */
export const NOT_YET_SERVED: readonly McpToolName[] = MCP_TOOL_NAMES.filter((name) => !(name in TOOL_DEFINITIONS));
