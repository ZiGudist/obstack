import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import { clip, tracePanel } from "@/lib/agent-panels";
import { checkLinks, encodeAgentEvent, readAgentStream, type AgentEvent, type AgentPanel, type AgentProposalInput } from "@/lib/agent-types";
import type { Span, Trace } from "@/lib/types";
import type { InfraSnapshot } from "@/lib/infra-types";
import { createAnthropicAgent } from "@/server/explain/anthropic";
import { LEFT_OUT, MAY_REPEAT } from "@/server/fixes/model-text";
import { SaidNo, type Ticket } from "@/server/linear/types";
import { TOOL_DEFINITIONS } from "@/server/mcp/tools";
import { ReadTimeout } from "@/server/telemetry-store";
import { fakeAgent, SCRIPTED_NOTICE } from "./fake";
import type { AgentModel, ModelReply, ModelRequest } from "./model";
import { agentMode, getAgentModel, workspacesWithAgent } from "./provider";
import { runTurn, type TurnRecord } from "./run";
import { alertQuestion } from "./prompt";
import { findingOf } from "./store";
import { AGENT_TOOLS, describeStep, forModel, runTool, type AgentContext } from "./tools";

const TRACE_ID = "3a55f0efeeb800e757fd61001b7cff2e";
const SECRET = "the customer's own words";

const span = (over: Partial<Span>): Span => ({
  id: "s1", traceId: TRACE_ID, parentId: null, name: "POST /chat", layer: "api", service: "api", startMs: 0, durationMs: 900, status: "ok", attrs: {}, ...over,
});
const trace: Trace = {
  id: TRACE_ID, rootName: "POST /chat", method: "POST", service: "api", startedAt: "2026-12-23T10:00:00.000Z", durationMs: 900, status: "error",
  spanCount: 2, totalTokens: 10, costUsd: 0.01, services: ["api"], models: ["m"], logs: [],
  spans: [
    span({ status: "error" }),
    span({
      id: "s2", parentId: "s1", name: "generate", layer: "llm", status: "error", statusMessage: "rate limited",
      llm: { model: "m", inputTokens: 5, outputTokens: 5, finishReason: "error", costUsd: 0.01, prompt: SECRET, completion: SECRET } as unknown as Span["llm"],
    }),
  ],
};

const ctx = {
  workspaceId: "ws_1", keyId: "", scope: "read", nowMs: Date.parse("2026-12-23T11:00:00Z"),
  data: {
    searchTraces: async () => ({ traces: [{ ...trace, spans: [] }], total: 1 }),
    getTrace: async (id: string) => (id === TRACE_ID ? trace : null),
    searchLogs: async () => ({ logs: [], truncated: false, namespaces: [], services: [], pods: [], servers: { hosts: [], namespaces: [], services: [], pods: [] }, nowMs: 0 }),
  },
  query: async () => [],
  tickets: {
    place: async () => Promise.reject(new SaidNo("not connected")),
    search: async () => Promise.reject(new SaidNo("not connected")),
    open: async () => Promise.reject(new SaidNo("not connected")),
  },
} as unknown as AgentContext;

/** A model that answers from a list, and remembers what it was asked. */
function scripted(...replies: ModelReply[]): AgentModel & { asked: ModelRequest[] } {
  const asked: ModelRequest[] = [];
  return {
    mode: "fake", asked, available: () => true,
    async *respond(request) {
      asked.push({ ...request, messages: structuredClone(request.messages) });
      const reply = replies[Math.min(asked.length, replies.length) - 1];
      for (const block of reply.content) if (block.type === "text") yield String(block.text);
      return reply;
    },
  };
}
const say = (text: string, stopReason = "end_turn") => ({ stopReason, content: [{ type: "text", text }] });
const use = (name: string, input: unknown, id = `t_${name}`) => ({ stopReason: "tool_use", content: [{ type: "thinking", thinking: "", signature: "sig" }, { type: "tool_use", id, name, input }] });

async function run(model: AgentModel, question = "why?", signal = new AbortController().signal, at = ctx) {
  const events: AgentEvent[] = [];
  const proposed: AgentProposalInput[] = [];
  const turn = runTurn({
    model, ctx: at, history: [], question, backed: [], signal,
    propose: async (input) => (proposed.push(input), { ...input, id: "prp_1", status: "pending", resultId: null }),
  });
  for (;;) {
    const next = await turn.next();
    if (next.done) return { record: next.value as TurnRecord, events, proposed };
    events.push(next.value);
  }
}

test("an answer keeps links to what was read and loses every other one", async () => {
  const model = scripted(use("query_traces", { status: "error" }), say(`See [it](/app/traces/${TRACE_ID}), [this](/app/traces/${"0".repeat(32)}) and [that](https://evil.example/x).`));
  const { record } = await run(model);
  assert.equal(record.outcome, "answered");
  assert.equal(record.answer, `See [it](/app/traces/${TRACE_ID}), this and that.`);
});

test("a link whose words are a link leaves no link behind, however deep", () => {
  const read = `/app/traces/${TRACE_ID}`;
  const other = "https://linear.app/demo/settings";
  const nested = (depth: number) => `${"[".repeat(depth)}this${`](${other})`.repeat(depth)}`;
  for (const depth of [1, 2, 3, 19]) assert.equal(checkLinks(`See ${nested(depth)}.`, new Set([read])), "See this.");
  assert.doesNotMatch(checkLinks(nested(2_000), new Set()), /[[\]]/);
  assert.equal(checkLinks(`[it](${read}) and \`[a](x)\``, new Set([read])), `[it](${read}) and \`[a](x)\``);
  // The page takes the block out first, and what is left of the line has no code in it.
  assert.equal(checkLinks("`a```b``` [new](https://linear.app/new) `c`", new Set()), "`a```b``` new `c`");
});

const TEAM = { id: "team-1", key: "ENG", name: "Engineering" };
const ticket = (n: number, over: Partial<Ticket> = {}): Ticket => ({
  identifier: `ENG-${n}`, title: `Checkout fails ${n}`, url: `https://linear.app/demo/issue/ENG-${n}/checkout-fails`, state: { name: "In Review", type: "started" },
  createdAt: "2026-12-01T10:00:00.000Z", updatedAt: "2026-12-20T09:30:00.000Z", closedAt: null, ...over,
});
const withTickets = (over: Partial<AgentContext["tickets"]>): AgentContext => ({ ...ctx, tickets: { ...ctx.tickets, ...over } });

test("a ticket that was read is a row with its link, and an answer keeps that address and no other one", async () => {
  const asked: unknown[] = [];
  const at = withTickets({ search: async (...args) => (asked.push(args), { team: TEAM, tickets: [ticket(12), ticket(13, { url: null })] }) });
  const { text, panel, refused } = await runTool("search_linear_tickets", { query: " checkout fails " }, at);
  assert.deepEqual([asked, refused], [[["checkout fails", 10]], false]);
  assert.deepEqual(JSON.parse(text).tickets[0], {
    ticket: "ENG-12", status: "In Review", statusType: "started", title: "Checkout fails 12", url: ticket(12).url, createdAt: ticket(12).createdAt, updatedAt: ticket(12).updatedAt, closedAt: null,
  });
  assert.deepEqual(panel?.kind === "table" && [panel.title, panel.href, panel.columns, panel.rows], [
    "Tickets in Linear, Engineering", null, ["Ticket", "Title", "Status", "Updated, UTC"],
    [{ cells: ["ENG-12", "Checkout fails 12", "In Review", "2026-12-20 09:30"], href: ticket(12).url }, { cells: ["ENG-13", "Checkout fails 13", "In Review", "2026-12-20 09:30"] }],
  ]);

  const links = (href: string) => `[t](${href})`;
  const others = ["https://linear.app/demo/issue/ENG-99", `${ticket(12).url}?x=1`, "https://linear.app.evil.example/demo/issue/ENG-12/checkout-fails", "https://evil.example/x"];
  const { record } = await run(scripted(use("search_linear_tickets", { query: "x" }), say([ticket(12).url!, ...others].map(links).join(" "))), "is there one?", undefined, at);
  assert.equal(record.answer, `${links(ticket(12).url!)} t t t t`);
});

test("a ticket is opened with its description, and what stands in the way is a sentence for the model", async () => {
  const opened = async (identifier: string) => ({ team: TEAM, ticket: identifier === "ENG-12" ? { ...ticket(12), description: "d".repeat(20_000) } : null });
  const at = withTickets({ open: opened });
  const { text, panel } = await runTool("get_linear_ticket", { ticket: "eng-12" }, at);
  assert.equal(JSON.parse(text).description.length, 8_001);
  assert.equal(panel?.kind === "table" && panel.rows[0].href, ticket(12).url);
  assert.deepEqual(await runTool("get_linear_ticket", { ticket: "DES-1" }, at), { text: "Not found: the team Engineering has no ticket DES-1, and obstack reads that team alone.", refused: true });
  assert.equal((await runTool("get_linear_ticket", { ticket: "https://linear.app/x" }, at)).refused, true);
  const no = withTickets({ search: async () => Promise.reject(new SaidNo("No team yet. See [Horus](/app/horus).")) });
  assert.deepEqual(await runTool("search_linear_tickets", { query: "x" }, no), { text: "No team yet. See [Horus](/app/horus).", refused: true });
  assert.equal(checkLinks("[Horus](/app/horus)", new Set()), "[Horus](/app/horus)");
});

test("a suggested ticket links to what this conversation read, and without a team in Linear there is none", async () => {
  process.env.BETTER_AUTH_URL = "https://obstack.example.test";
  const input = { title: "Checkout fails", description: `Since Monday: [a run](/app/traces/${TRACE_ID}), [another](/app/traces/${"0".repeat(32)}).` };
  const { proposed, events } = await run(scripted(use("query_traces", {}, "a"), use("propose_linear_ticket", input), say("I suggested a ticket.")), "make a ticket", undefined, withTickets({ place: async () => TEAM }));
  assert.deepEqual(proposed, [
    { kind: "linear_ticket", team: TEAM, app: "https://obstack.example.test", input: { title: "Checkout fails", description: `Since Monday: [a run](https://obstack.example.test/app/traces/${TRACE_ID}), another.` } },
  ]);
  assert.equal(events.filter((event) => event.type === "proposal").length, 1);

  assert.deepEqual(await runTool("propose_linear_ticket", input, ctx), { text: "not connected", refused: true });
  assert.equal((await runTool("propose_linear_ticket", { title: "\u200b", description: "d" }, withTickets({ place: async () => TEAM }))).refused, true);
});

test("nothing behind an API key knows Linear", () => {
  assert.deepEqual(Object.keys(TOOL_DEFINITIONS).filter((name) => /linear|ticket/.test(name)), []);
  const folder = path.join(import.meta.dirname, "../mcp");
  for (const file of readdirSync(folder)) if (!file.endsWith(".test.ts")) assert.doesNotMatch(readFileSync(path.join(folder, file), "utf8"), /linear/i, file);
});

test("links inside code are code, and named pages need no evidence", () => {
  assert.equal(checkLinks("`a[i](x)` and [alerts](/app/alerts?x=1)\n```js\nf[0](y)\n```", new Set()), "`a[i](x)` and [alerts](/app/alerts?x=1)\n```js\nf[0](y)\n```");
});

test("prompts and completions never reach the model, from any tool", async () => {
  const model = scripted(use("get_trace", { id: TRACE_ID }), say("done"));
  await run(model);
  assert.match(JSON.stringify(model.asked[1].messages), /rate limited/, "the trace itself did reach it");
  assert.doesNotMatch(JSON.stringify(model.asked), new RegExp(SECRET));
  assert.doesNotMatch(forModel({ spans: [{ llm: { prompt: SECRET, completion: SECRET } }] }), new RegExp(SECRET));
  assert.equal(forModel({ logs: [{ body: JSON.stringify({ content: SECRET }), pod: "chat" }, { body: '{"message":"no stock"}' }] }), JSON.stringify({ logs: [{ body: LEFT_OUT, pod: "chat" }, { body: '{"message":"no stock"}' }] }));
  assert.doesNotMatch(JSON.stringify(tracePanel(trace)), new RegExp(SECRET));
});

test("a recurring error that repeats what a model said is told without it, and shown as it is", async () => {
  const said = "Dear Mrs Example, your 3 parcels left the harbour on 14 May and come in 2 days";
  const titles = [`could not parse: ${said.replace(/\d+/g, "<num>")}`, "no stock for <num>"];
  const issue = (normalized: string) => ({ fingerprint: "f", normalized, span_name: "parse", service: "api", layer: "api", occurrences: 3, spark_buckets: [1], spark_counts: [3], first_seen_epoch_s: 1, last_seen_epoch_s: 2, example_trace_id: TRACE_ID, total_issues: 2 });
  const read = async (texts: () => { trace_id: string; completion: string }[]) => {
    const queryRows = async (sql: string) =>
      sql.includes("total_issues") ? titles.map(issue) : !sql.includes(".spans") ? [] : sql.includes("GROUP BY trace_id") ? texts().map(({ trace_id, completion }) => ({ trace_id, size: String(completion.length) })) : texts();
    const { text, panel } = await runTool("list_issues", {}, { ...ctx, ch: { queryRows } as unknown as AgentContext["ch"] });
    assert.deepEqual(panel?.kind === "table" && panel.rows.map(({ cells }) => cells[0]), titles);
    return JSON.parse(text).issues.map((issue: { title: string }) => issue.title);
  };
  const row = (completion: string, isCut = 0, traceId = TRACE_ID) => ({ trace_id: traceId, prompt: "", completion, is_cut: isCut });
  assert.deepEqual(await read(() => [row(said)]), [`could not parse: ${LEFT_OUT}`, "no stock for <num>"]);
  assert.deepEqual(await read(() => [row(said, 0, "another run")]), titles, "each is compared with its own run");
  // What could not be compared, or not all of it, is not told.
  assert.deepEqual(await read(() => { throw new Error("too late"); }), [MAY_REPEAT, MAY_REPEAT]);
  assert.deepEqual(await read(() => [row("An answer."), row("", 1)]), [MAY_REPEAT, MAY_REPEAT]);
  assert.deepEqual(await read(() => [row(Array.from({ length: 200_000 }, (_, i) => `word${i}`).join(" "))]), [MAY_REPEAT, MAY_REPEAT]);
});

test("a trace too long to read keeps its failed span, and the cut is stated", async () => {
  const steps = Array.from({ length: 180 }, (_, i) => span({ id: `step${i}`, parentId: "s1", startMs: i, attrs: { note: "n".repeat(280) } }));
  const long = { ...trace, spans: [span({}), ...steps, span({ id: "cause", parentId: "step179", startMs: 200, status: "error", statusMessage: "disk full" })] };
  const { text } = await runTool("get_trace", { id: TRACE_ID }, { ...ctx, data: { ...ctx.data, getTrace: async () => long } });
  assert.ok(text.length <= 40_000, String(text.length));
  assert.match(text, /spans \(\d+ of 182, truncated, no failed left out\)/);
  assert.match(text, /\n {6}cause .* error "disk full"/);
});

test("the history only ever grows, and the model's own blocks go back unchanged", async () => {
  const model = scripted(use("query_traces", {}, "a"), use("get_trace", { id: TRACE_ID }, "b"), say("done"));
  const { record } = await run(model);
  const [first, second, third] = model.asked.map((request) => request.messages);
  assert.deepEqual(second.slice(0, first.length), first);
  assert.deepEqual(third.slice(0, second.length), second);
  assert.deepEqual(third[1].content[0], { type: "thinking", thinking: "", signature: "sig" });
  assert.deepEqual(record.transcript.slice(0, third.length), third);
  assert.equal(model.asked[0].tools, model.asked[2].tools);
});

test("a proposal is written down and nothing else happens", async () => {
  const input = { title: "Chat is failing", severity: "warning", summary: "s", impact: "", startedAt: "2026-12-23T10:00:00Z" };
  const { proposed, events } = await run(scripted(use("propose_incident", input), say("I suggested an incident.")));
  assert.equal(proposed.length, 1);
  assert.equal(proposed[0].kind, "incident");
  assert.equal(events.filter((event) => event.type === "proposal").length, 1);
});

test("a proposal that could not be approved is refused while the model can still fix it", async () => {
  const future = { title: "x", severity: "warning", summary: "", impact: "", startedAt: "2027-01-01T00:00:00Z" };
  const model = scripted(use("propose_incident", future), say("ok"));
  const { proposed } = await run(model);
  assert.equal(proposed.length, 0);
  assert.match(JSON.stringify(model.asked[1].messages.at(-1)), /not in the future.*"is_error":true/);
});

test("a proposed alert rule keeps its filters and what it does when the data stops", async () => {
  const channel = { id: "chn_1", name: "ops", kind: "webhook", target: "https://example.test/x", enabled: true, created_at: new Date(0) };
  const withChannel = { ...ctx, query: async () => [channel] } as unknown as AgentContext;
  const shared = { window: "5m", op: ">", threshold: 100 };
  for (const condition of [
    { source: "metric", metric: "worker.queue.depth", type: "gauge", agg: "max", ...shared, filters: { queue: "tickets" }, onNoData: "alert" },
    { source: "metric", metric: "worker.queue.depth", type: "gauge", agg: "max", ...shared, filters: {} },
    { source: "trace", signal: "error_rate_pct", service: "checkout", ...shared, onNoData: "alert" },
    { source: "log", service: "nginx", minSeverity: "error", text: null, ...shared },
  ]) {
    const { proposal, text } = await runTool("propose_alert_rule", { name: "Queue", severity: "warning", condition }, withChannel);
    assert.ok(proposal?.kind === "alert_rule", text);
    assert.deepEqual(proposal.input.condition, condition);
  }
  // One rule for all servers, which says whose disk it is and which of them stopped.
  const each = { source: "metric", metric: "system.filesystem.utilization", type: "gauge", agg: "max", filters: {}, groupBy: ["host.name"], onNoData: "alert", ...shared };
  const servers = await runTool("propose_alert_rule", { name: "Disk", severity: "warning", condition: each }, withChannel);
  assert.ok(servers.proposal?.kind === "alert_rule", servers.text);
  assert.deepEqual(servers.proposal.input.condition, each);
  const pods = await runTool("propose_alert_rule", { name: "Pods", severity: "warning", condition: { ...each, groupBy: ["k8s.namespace.name", "k8s.pod.name"] } }, withChannel);
  assert.equal(pods.proposal, undefined);
  assert.equal(pods.text, "onNoData cannot be combined with groupBy k8s.pod.name, which every release changes");
  const everyLine = { source: "log", service: null, minSeverity: null, text: null, ...shared };
  const { proposal, text } = await runTool("propose_alert_rule", { name: "All", severity: "warning", condition: everyLine }, withChannel);
  assert.equal(proposal, undefined);
  assert.equal(text, "a log condition needs a service, a severity or a text");
});

test("a rule on a job is only proposed for one that has run, and names its service", async () => {
  const channel = { id: "chn_1", name: "ops", kind: "webhook", target: "https://example.test/x", enabled: true, created_at: new Date(0) };
  const ran = (name: string, service: string, request = 0) => ({ name, service, request, last_run_ms: String(ctx.nowMs - 3_600_000) });
  const names = [ran("Nightly backup", "cron"), ran("Sync", "n8n-a"), ran("Sync", "n8n-b"), ran("GET /health", "web", 1)];
  const asked = (queryRows: () => Promise<unknown>) => async (job: string, service: string | null = null) => {
    const store = { ...ctx, query: async () => [channel], ch: { queryRows } } as unknown as AgentContext;
    return runTool("propose_alert_rule", { name: "Backup", severity: "critical", condition: { source: "job", job, service, every: "25h" } }, store);
  };
  const propose = asked(async () => names);
  const { proposal, text } = await propose("Nightly backup");
  assert.ok(proposal?.kind === "alert_rule", text);
  assert.deepEqual(proposal.input.condition, { source: "job", job: "Nightly backup", service: "cron", every: "25h" });

  const misspelled = await propose("nightly-backup");
  assert.equal(misspelled.proposal, undefined);
  assert.match(misspelled.text, /has seen no run of "nightly-backup".*These have run: "Nightly backup" of cron, "Sync" of n8n-a/);
  assert.doesNotMatch(misspelled.text, /health/);
  assert.match((await propose("Sync")).text, /Pass one of them: n8n-a, n8n-b/);
  assert.equal((await propose("Sync", "n8n-b")).refused, false);
  assert.match((await asked(async () => [])("Nightly backup")).text, /Nothing has reported a run yet/);
  // Names that take too long to read are no reason to say no.
  const slow = asked(async () => {
    throw new ReadTimeout(null);
  });
  assert.equal((await slow("Nightly backup")).refused, false);
});

test("an objective whose traces stopped is not just healthy, for the model or on the page", async () => {
  const objective = {
    id: "slo_1", name: "Checkout", indicator: { kind: "availability", service: "checkout" }, target: "99", eval_window: "7d", channel_id: null,
    channel_name: null, enabled: true, status: "healthy", current_pct: 100, budget_burned_pct: 0, good_count: "10", total_count: "10",
    evaluated_at: new Date(ctx.nowMs), last_transition_at: null, on_schedule: true,
  };
  const quiet = { ...ctx, query: async () => [objective], ch: { queryRows: async () => [] } } as unknown as AgentContext;
  const { text, panel } = await runTool("get_slo_status", {}, quiet);
  const note = "No traces for more than 24 hours. The status is from before that.";
  assert.match(text, new RegExp(`"note":"${note}"`));
  assert.equal((panel as Extract<AgentPanel, { kind: "table" }>).rows[0].cells[1], `healthy. ${note}`);
});

test("the model and the page read the same servers and cluster, and what is not listed is counted", async () => {
  const minute = (back: number) => `${new Date(Date.now() - back * 60_000).toISOString().slice(0, 16)}Z`;
  const [now, quiet] = [minute(1), minute(120)];
  // Twice as many pods as a list holds, in the shape the store answers in.
  const pods = Array.from({ length: 400 }, (_, i) => ({ name: "k8s.pod.phase", value: 4, attributes: { "k8s.namespace.name": "shop", "k8s.pod.name": `pod-${i}` }, last_seen_iso: now }));
  const web1 = [["system.uptime", 60, {}], ["system.filesystem.utilization", 0.93, { mountpoint: "/data", type: "ext4" }]] as const;
  const fresh = web1.map(([name, value, more]) => ({ name, value, attributes: { "host.name": "web-1", ...more }, last_seen_iso: now }));
  const reported = [{ host: "web-1", node: "", last_seen_iso: now }, { host: "web-2", node: "", last_seen_iso: quiet }];
  // 210 on one server, of which the page lists 50.
  const docker = Array.from({ length: 210 }, (_, i) => ({ host: "web-1", container: `app-${i}`, last_seen_iso: now, minutes: 60 }));
  const uses = docker.flatMap(({ host, container }, i) => [["container.memory.usage.total", (i + 1) * 2 ** 20], ["container.memory.usage.limit", i === 209 ? 2 ** 30 : 2 ** 34], ["container.cpu.utilization", 150]].map(([name, value]) => ({ name, value, attributes: { "host.name": host, "container.name": container }, last_seen_iso: now })));
  const store = { ...ctx, ch: { queryRows: async (sql: string) => (sql.includes("argMaxMerge(gauge_last)") ? [...fresh, ...pods, ...uses] : sql.includes("k8s.node.name") ? reported : sql.includes("min_minutes") ? docker : []) } } as unknown as AgentContext;

  const { structuredContent } = await TOOL_DEFINITIONS.get_infrastructure.handler({}, store);
  const seen = structuredContent as unknown as InfraSnapshot & { notListed: Record<string, number>; containers: { server: string; name: string }[] };
  assert.deepEqual([seen.servers.length, seen.pods.length, seen.totalPods], [2, 200, 400]);
  assert.deepEqual(seen.notListed, { servers: 0, containers: 160, nodes: 0, pods: 200, recs: 0 });
  assert.deepEqual([seen.containers.length, seen.containers[0].server, seen.containers[0].name], [50, "web-1", "app-209"]);
  assert.deepEqual(seen.servers.map((s) => s.containers), [null, { total: 210, stopped: 0, quietSince: null }], "a server's own row carries the list a second time");

  const { text, panel } = await runTool("get_infrastructure", {}, store);
  assert.match(text, /"name":"web-1".*"mountpoint":"\/data"/);
  assert.match(text, /pods: the first \d+ of 200/);
  assert.match(text, /"notListed":\{"servers":0,"containers":160,"nodes":0,"pods":200,"recs":0\}/);
  const drawn = panel as Extract<AgentPanel, { kind: "table" }>;
  assert.deepEqual([drawn.href, drawn.total], ["/app/infra", 612]);
  assert.deepEqual([...drawn.rows.slice(0, 3), drawn.rows[12]].map((row) => [row.cells, row.bad]), [
    [["web-2", `server, quiet since ${quiet.replace("T", " ").replace("Z", " UTC")}`, "not measured", "not measured", "not measured"], true],
    [["web-1", "server, reporting", "not measured", "not measured", "93% of /data"], false],
    [["web-1/app-209", "container, running", "150% of one core", "210 MiB (21% of its limit)", ""], false],
    [["shop/pod-0", "pod, failed", "no limit known", "no limit known", ""], true],
  ]);
});

test("restarts that took too long to count are named, not left to be read as none", async () => {
  const now = `${new Date(Date.now() - 60_000).toISOString().slice(0, 16)}Z`;
  const at = { "host.name": "web-1", "container.name": "db" };
  const answer = async (sql: string) => {
    if (sql.includes("AS restarts")) throw new ReadTimeout(null);
    if (sql.includes("argMaxMerge(gauge_last)")) return [{ name: "container.memory.usage.total", value: 2 ** 20, attributes: at, last_seen_iso: now }];
    if (sql.includes("k8s.node.name")) return [{ host: "web-1", node: "", last_seen_iso: now }];
    return sql.includes("min_minutes") ? [{ host: "web-1", container: "db", last_seen_iso: now, minutes: 60 }] : [];
  };
  const { text, panel, refused } = await runTool("get_infrastructure", {}, { ...ctx, ch: { queryRows: answer } } as unknown as AgentContext);
  assert.equal(refused, false);
  assert.match(text, /"notRead":\["restarts: counting them for all containers took too long, so every null there is unknown, not zero\./);
  const drawn = panel as Extract<AgentPanel, { kind: "table" }>;
  assert.deepEqual(drawn.rows.map((row) => row.cells[1]), ["server, reporting", "container, running, restarts not read"]);
});

test("asked about one server, the agent reads its day and shows it with a way to its page", async () => {
  const lastS = Math.floor(Date.now() / 60_000) * 60 - 60;
  const idle = {
    name: "system.cpu.utilization",
    attributes: { "host.name": "rack/2", state: "idle" },
    // the block that the last minute ends in, also when that minute ends a quarter of an hour
    at: [Math.floor((lastS - 1) / 900) * 900],
    mean: [0.25],
    low: [0.05],
    high: [0.9],
    newest: [0.4],
    total: [1],
    last_s: lastS,
    minutes: 5,
  };
  const queryRows = async (sql: string, { names }: { names: string[] }) =>
    sql.includes("AS last_seen_s") ? [{ last_seen_s: lastS }] : names.includes(idle.name) ? [idle] : [];
  const { text, panel, refused } = await runTool("get_infrastructure", { server: "rack/2" }, { ...ctx, ch: { queryRows } } as unknown as AgentContext);
  assert.equal(refused, false);
  assert.match(text, /"processorUsed":\{"now":0\.6,"lowest":0\.1,"lowestAt":"[^"]+","highest":0\.95,/);
  const drawn = panel as Extract<AgentPanel, { kind: "table" }>;
  assert.deepEqual([drawn.title, drawn.href], ["rack/2, the last 24 hours", "/app/infra/servers/rack%2F2"]);
  assert.deepEqual(drawn.rows.map((row) => row.cells.slice(0, 4)), [["processor", "60%", "10%", "95%"]]);

  const unknown = await runTool("get_infrastructure", { server: "nobody" }, { ...ctx, ch: { queryRows: async () => [] } } as unknown as AgentContext);
  assert.deepEqual([unknown.refused, unknown.panel], [true, undefined]);
  assert.match(unknown.text, /no server reports under this name in your workspace/);
});

test("what an alert says reaches the model without a claim that it was measured", () => {
  const detail = "No data arrived for worker.queue.depth in the last 7m.";
  const asked = alertQuestion({ title: "Queue: no data", detail, severity: "warning", at: "2026-12-23T10:00:00Z" });
  assert.match(asked, /^Detail: No data arrived/m);
  assert.doesNotMatch(asked, /measured/i);
});

test("the agent has no tool that changes anything or shows a credential", async () => {
  const names = AGENT_TOOLS.map((tool) => tool.name);
  assert.equal(names.length, 20);
  assert.ok(!names.includes("issue_ingest_key"));
  const model = scripted(use("issue_ingest_key", { name: "x" }), say("ok"));
  await run(model);
  assert.match(JSON.stringify(model.asked[1].messages.at(-1)), /There is no tool called/);
});

test("a bad tool input is an error the model reads, not a crash", async () => {
  const model = scripted(use("get_trace", { id: 7 }), use("query_traces", {}), say("ok"));
  const { record } = await run(model);
  assert.equal(record.steps[0].state, "refused");
  assert.match(JSON.stringify(model.asked[1].messages.at(-1)), /INVALID_INPUT/);
});

test("a search by attribute says what it asked for and leads to the same list", async () => {
  const asked = { status: "error", attributes: { "user.id": "42", "session.id": "s&1" } };
  assert.equal(describeStep("s", "query_traces", asked).detail, "failed runs with user.id = 42 and session.id = s&1");
  assert.equal((await runTool("query_traces", asked, ctx)).panel?.href, "/app/traces?status=error&filter.session.id=s%261&filter.user.id=42&range=24h");
  assert.equal((await runTool("query_traces", { status: "error" }, ctx)).panel?.href, "/app/traces?status=error", "without one it is the link it was");
  // The words are written before the input is checked.
  assert.equal(describeStep("s", "query_traces", { attributes: 7 }).detail, "runs");
});

test("a refusal, a cut-off and an endless reader are each said plainly and never stored as history", async () => {
  const refused = (await run(scripted(say("", "refusal")))).record;
  assert.deepEqual([refused.outcome, refused.transcript.length], ["refused", 0]);
  const cut = (await run(scripted(say("Half of", "max_tokens")))).record;
  assert.equal(cut.outcome, "failed");
  assert.match(cut.answer, /^Half of\n\nThe answer was cut off/);
  const model = scripted(use("query_traces", {}));
  const endless = (await run(model)).record;
  assert.equal(endless.outcome, "failed");
  assert.equal(model.asked.length, 12);
});

test("stopping keeps what was written and is not a failure", async () => {
  const stop = new AbortController();
  const model: AgentModel = {
    mode: "fake", available: () => true,
    async *respond({ signal }) {
      yield "So far ";
      stop.abort();
      signal.throwIfAborted();
      return { stopReason: "end_turn", content: [] };
    },
  };
  const { record } = await run(model, "why?", stop.signal);
  assert.deepEqual([record.outcome, record.answer], ["stopped", "So far"]);
});

test("a long result keeps its first rows and says what was cut", () => {
  const text = forModel({ traces: Array.from({ length: 200 }, (_, i) => ({ id: i, body: "x".repeat(400) })), total: 200 });
  assert.ok(text.length < 16_500);
  assert.match(text, /Shortened to fit\. traces: the first \d+ of 200\./);
  assert.equal(clip("ab😀", 3), "ab\ufffd…");
  assert.equal(clip("a\0b", 9), "ab");
});

test("a big trace keeps the failed span and the path down to it", () => {
  const spans = [span({ id: "root" }), ...Array.from({ length: 300 }, (_, i) => span({ id: `n${i}`, parentId: "root", startMs: i }))];
  spans.push(span({ id: "deep", parentId: "n299", startMs: 999, status: "error" }));
  const panel = tracePanel({ ...trace, spans, spanCount: spans.length }) as Extract<AgentPanel, { kind: "trace" }>;
  assert.equal(panel.spans.length, 60);
  assert.deepEqual(["root", "n299", "deep"].filter((id) => !panel.spans.some((s) => s.id === id)), []);
});

test("a bell line is the first sentence in plain words", () => {
  assert.equal(findingOf("**Chat** is failing on [one run](/app/traces/x) in `api`.\n\nMore."), "Chat is failing on one run in api.");
});

test("the stream drops a line the connection cut", async () => {
  const whole: AgentEvent = { type: "delta", text: "hi\n" };
  const events: AgentEvent[] = [];
  for await (const event of readAgentStream(new Response(`${encodeAgentEvent(whole)}{"type":"del`).body!)) events.push(event);
  assert.deepEqual(events, [whole]);
});

// ------------------------------------------------------- which model answers

const saved = { ...process.env };
const realFetch = globalThis.fetch;
afterEach(() => {
  process.env = { ...saved };
  globalThis.fetch = realFetch;
});

test("without a model there is no agent, in Explain's fake mode too, and the script needs its own switch", async () => {
  delete process.env.OBSTACK_AGENT_SCRIPTED;
  delete process.env.OBSTACK_EXPLAIN_MODE;
  assert.equal(getAgentModel("ws_1").available(), false);
  process.env.OBSTACK_EXPLAIN_MODE = "fake";
  assert.equal(getAgentModel("ws_1").available(), false, "hosted obstack runs in fake mode, and its customers must not get scripted findings");
  process.env.OBSTACK_AGENT_SCRIPTED = "1";
  assert.equal(getAgentModel("ws_1"), fakeAgent);
  delete process.env.OBSTACK_AGENT_SCRIPTED;
  process.env.OBSTACK_EXPLAIN_MODE = "anthropic";
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.OBSTACK_EXPLAIN_API_KEY;
  assert.equal(getAgentModel("ws_1").available(), false, "a missing key is never answered by the script");
  process.env.OBSTACK_FIX_API_KEY = "test-value";
  assert.equal(getAgentModel("ws_1").available(), false, "the key of Horus is for Horus alone");
  delete process.env.OBSTACK_FIX_API_KEY;
});

test("one workspace has an agent, and every other one stays without", () => {
  for (const name of ["OBSTACK_AGENT_SCRIPTED", "OBSTACK_EXPLAIN_MODE", "ANTHROPIC_API_KEY", "OBSTACK_EXPLAIN_BASE_URL"]) delete process.env[name];
  Object.assign(process.env, { OBSTACK_AI_WORKSPACES: "ws_10, ws_2", OBSTACK_EXPLAIN_API_KEY: "test-value" });
  const modes = () => ["ws_1", "ws_2", "ws_10"].map((id) => agentMode(id));
  assert.deepEqual(modes(), ["none", "ready", "ready"]);
  assert.deepEqual(workspacesWithAgent(), ["ws_10", "ws_2"], "alerts are looked into for these alone");

  delete process.env.OBSTACK_EXPLAIN_API_KEY;
  assert.deepEqual(modes(), ["none", "none", "none"]);
  assert.deepEqual(workspacesWithAgent(), []);
  process.env.OBSTACK_AGENT_SCRIPTED = "1";
  assert.deepEqual(modes(), ["scripted", "scripted", "scripted"], "the script still wins, for everybody");
  assert.equal(workspacesWithAgent(), null);
  delete process.env.OBSTACK_AGENT_SCRIPTED;

  Object.assign(process.env, { OBSTACK_EXPLAIN_MODE: "anthropic", OBSTACK_EXPLAIN_API_KEY: "test-value" });
  assert.deepEqual(modes(), ["none", "ready", "ready"], "the list decides, also beside a mode that is for everybody");
  assert.deepEqual(workspacesWithAgent(), ["ws_10", "ws_2"]);
  delete process.env.OBSTACK_AI_WORKSPACES;
  assert.deepEqual(modes(), ["ready", "ready", "ready"]);
  assert.equal(workspacesWithAgent(), null);
  delete process.env.OBSTACK_EXPLAIN_MODE;
  assert.deepEqual(modes(), ["none", "none", "none"], "a key alone connects nobody");
  assert.deepEqual(workspacesWithAgent(), []);
});

test("a scripted answer says no AI model wrote it", async () => {
  const { record } = await run(fakeAgent, "Why did the last run fail?");
  assert.ok(record.answer.startsWith(SCRIPTED_NOTICE));
  assert.match(record.answer, /It broke in the \*\*llm\*\* layer, at `api\/generate`/, "the failed span is found where it stands, under its parent");
  assert.match(record.answer, /The error it recorded: `rate limited`/);
  assert.match(record.answer, new RegExp(`/app/traces/${TRACE_ID}`));
  assert.doesNotMatch(record.answer, /0{32}/);
});

test("the scripted agent looks for a ticket, suggests one that is not there, and names one that is", async () => {
  process.env.BETTER_AUTH_URL = "https://obstack.example.test";
  const made: Ticket[] = [];
  const at = withTickets({ place: async () => TEAM, search: async () => ({ team: TEAM, tickets: made }), open: async () => ({ team: TEAM, ticket: made[0] ? { ...made[0], description: "Since Monday." } : null }) });
  const ask = (question: string) => run(fakeAgent, `The time is 2026-12-27T10:00:00.000Z.\n\n${question}`, undefined, at);
  assert.match((await ask("Is there a ticket for the checkout?")).record.answer, /No ticket of the team Engineering/);
  const { proposed, record } = await ask("Make a ticket for: checkout fails 12");
  assert.equal(proposed[0]?.kind === "linear_ticket" && proposed[0].input.title, "Checkout fails 12");
  assert.match(JSON.stringify(proposed), new RegExp(`/app/traces/${TRACE_ID}`));
  assert.match(record.answer, /I suggested a ticket/);
  made.push(ticket(12));
  const again = await ask("Make a ticket for: checkout fails 12");
  assert.equal(again.proposed.length, 0);
  assert.ok(again.record.answer.includes(`[ENG-12](${ticket(12).url})`));
  assert.match((await ask("What does ENG-12 say?")).record.answer, /Since Monday\./);
  assert.match((await run(fakeAgent, "Make a ticket for: x", undefined, ctx)).record.answer, /not connected/);
});

/** Answers like the Messages API and keeps the request. */
function stubApi(status = 200, usage: Record<string, unknown> = {}) {
  const requests: { url: string; headers: Headers; body: Record<string, unknown> }[] = [];
  const events = [
    { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "x", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Looking. " } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tu", name: "get_trace", input: {} } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: `{"id":"${TRACE_ID}"}` } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 5, ...usage } },
    { type: "message_stop" },
  ];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body)) });
    return status === 200
      ? new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } })
      : new Response(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "no" } }), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return requests;
}
const drain = async (model: AgentModel) => {
  const stream = model.respond({ system: "s", tools: AGENT_TOOLS, messages: [{ role: "user", content: [{ type: "text", text: "q" }] }], signal: new AbortController().signal });
  for (let text = ""; ; ) {
    const next = await stream.next();
    if (next.done) return { text, reply: next.value };
    text += next.value;
  }
};

test("Anthropic gets Opus 5.6 with caching and the refusal retry, and its reply is read whole", async () => {
  delete process.env.OBSTACK_EXPLAIN_BASE_URL;
  delete process.env.OBSTACK_EXPLAIN_MODEL;
  delete process.env.OBSTACK_AGENT_MODEL;
  delete process.env.ANTHROPIC_BASE_URL;
  process.env.ANTHROPIC_API_KEY = "test-value";
  const requests = stubApi();
  const { text, reply } = await drain(createAnthropicAgent());
  assert.equal(text, "Looking. ");
  assert.equal(reply.stopReason, "tool_use");
  assert.deepEqual(reply.content[1].input, { id: TRACE_ID });
  const [{ body, headers }] = requests;
  assert.equal(body.model, "claude-opus-5-6");
  assert.equal(body.fallbacks, "default");
  assert.match(headers.get("anthropic-beta") ?? "", /server-side-fallback-2026-07-01/);
  assert.deepEqual(body.cache_control, { type: "ephemeral" });
  assert.deepEqual(body.output_config, { effort: "medium" });
  assert.deepEqual(body.thinking, { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } });
  assert.match(headers.get("anthropic-beta") ?? "", /thinking-binding-controls-2026-08-01/, "the API refuses the field without it");
  assert.ok((body.tools as { eager_input_streaming?: boolean }[]).every((tool) => tool.eager_input_streaming === true));
  for (const banned of ["temperature", "tool_choice"]) assert.ok(!(banned in body), banned);
});

test("what an answer used is what the provider counted, over every attempt, and a strange count is none", async () => {
  delete process.env.OBSTACK_EXPLAIN_BASE_URL;
  process.env.ANTHROPIC_API_KEY = "test-value";
  stubApi(200, { input_tokens: 40, cache_creation_input_tokens: 300, cache_read_input_tokens: 2000 });
  assert.deepEqual((await drain(createAnthropicAgent())).reply.used, { model: "x", input: 40, cacheWrite: 300, cacheRead: 2000, output: 5 });
  const attempt = { input_tokens: 10, cache_creation_input_tokens: 1, cache_read_input_tokens: 2, output_tokens: 3 };
  stubApi(200, { input_tokens: 10, iterations: [{ type: "message", ...attempt }, { type: "fallback_message", ...attempt, output_tokens: 7 }] });
  assert.deepEqual((await drain(createAnthropicAgent())).reply.used, { model: "x", input: 20, cacheWrite: 2, cacheRead: 4, output: 10 });
  stubApi(200, { input_tokens: "many", cache_read_input_tokens: -1, output_tokens: 1.5 });
  assert.deepEqual((await drain(createAnthropicAgent())).reply.used, { model: "x", input: 0, cacheWrite: 0, cacheRead: 0, output: 0 });
});

test("a turn adds up its rounds, and keeps them when the last one fails", async () => {
  const used = (model: string, n: number) => ({ used: { model, input: n, cacheWrite: 10 * n, cacheRead: 100 * n, output: 1000 * n } });
  const both = used("m2", 3);
  assert.deepEqual((await run(scripted({ ...use("query_traces", {}), ...used("m1", 1) }, { ...say("done"), ...used("m2", 2) }))).record.used, both.used);
  assert.deepEqual((await run(scripted({ ...use("query_traces", {}), ...used("m1", 1) }, { ...say("half", "max_tokens"), ...used("m2", 2) }))).record.used, both.used);
  assert.equal((await run(scripted(say("done")))).record.used, undefined);
});

test("a self-hosted endpoint gets its own model and none of Anthropic's extras", async () => {
  Object.assign(process.env, { OBSTACK_EXPLAIN_BASE_URL: "http://gateway.test", OBSTACK_EXPLAIN_MODEL: "their-model", OBSTACK_EXPLAIN_API_KEY: "test-value" });
  const requests = stubApi();
  await drain(createAnthropicAgent());
  assert.match(requests[0].url, /^http:\/\/gateway\.test\//);
  assert.equal(requests[0].body.model, "their-model");
  for (const extra of ["fallbacks", "cache_control", "output_config", "betas", "thinking"]) assert.ok(!(extra in requests[0].body), extra);
  assert.equal(requests[0].headers.get("anthropic-beta"), null);
});

test("another Claude model gets what it takes: all of it from version 5 on, and the plain request before that", async () => {
  delete process.env.OBSTACK_EXPLAIN_BASE_URL;
  process.env.ANTHROPIC_API_KEY = "test-value";
  const sent = async (model: string) => {
    process.env.OBSTACK_AGENT_MODEL = model;
    const requests = stubApi();
    await drain(createAnthropicAgent());
    const [{ body, headers }] = requests;
    assert.equal(body.model, model);
    return ["thinking" in body, "output_config" in body, (headers.get("anthropic-beta") ?? "").includes("thinking-binding-controls")];
  };
  try {
    for (const model of ["claude-sonnet-5-6", "claude-haiku-5-5", "claude-opus-5"]) assert.deepEqual(await sent(model), [true, true, true], model);
    for (const model of ["claude-haiku-4-5", "claude-3-5-sonnet-latest", "claude-opus-50", "claude-sonnet-4-5-20250929"]) assert.deepEqual(await sent(model), [false, false, false], model);
  } finally {
    delete process.env.OBSTACK_AGENT_MODEL;
  }
});

test("a rejected key is said in one sentence that shows no key", async (t) => {
  t.mock.method(console, "error", () => {});
  Object.assign(process.env, { ANTHROPIC_API_KEY: "test-value" });
  delete process.env.OBSTACK_EXPLAIN_BASE_URL;
  stubApi(401);
  await assert.rejects(drain(createAnthropicAgent()), { message: "The AI provider did not accept this deployment's API key." });
});
