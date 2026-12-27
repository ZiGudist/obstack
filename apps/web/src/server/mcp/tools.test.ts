import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { z } from "zod";
import { MCP_SETUP_TARGETS, MCP_TOOL_NAMES } from "@/lib/mcp-types";
import { describeStep, runTool, type AgentContext } from "@/server/agent/tools";
import { KEY_NAME_MAX } from "@/server/api-keys";
import type { McpContext } from "@/server/mcp/context";
import type { LogSearchResult } from "@/server/queries/logs";
import { ReadTimeout } from "@/server/telemetry-store";
import { NOT_YET_SERVED, TOOL_DEFINITIONS, noSuch } from "./tools";

const HERE = import.meta.dirname;

test("D649: the handler map is total over the registry, every face is an object schema, and nothing is left unserved (T4)", () => {
  for (const name of MCP_TOOL_NAMES) {
    const def = TOOL_DEFINITIONS[name];
    assert.equal(def.name, name, `${name}'s definition names ${def.name}`);
    assert.equal(typeof def.handler, "function");
    assert.equal(def.inputSchema instanceof z.ZodObject, true, `${name}: the face is not an object schema`);
  }
  // T3 pinned fourteen names here; T4 drives the set to nothing, and this is
  // the assertion that says so — a `notYet()` that ever returns goes red.
  assert.deepEqual([...NOT_YET_SERVED], []);
});

test("D648: the faces mirror their contracts — defaults, bounds and the required metric type", () => {
  const face = (name: (typeof MCP_TOOL_NAMES)[number]) => TOOL_DEFINITIONS[name].inputSchema;
  assert.equal(face("get_trace").safeParse({ id: "" }).success, false);
  assert.equal(face("get_trace").safeParse({}).success, false);
  assert.equal(face("get_trace").safeParse({ id: "a3f8c1d92b6e407f" }).success, true);

  assert.equal(face("query_traces").safeParse({}).success, true, "every trace filter field is optional, as the contract's are");
  assert.equal(face("query_traces").safeParse({ status: "slow" }).success, false);
  assert.equal(face("query_traces").safeParse({ rangeMs: 31 * 24 * 3600 * 1000 }).success, false, "a window past the longest retention");
  assert.equal(face("search_logs").safeParse({ minSeverity: "error" }).success, true);
  assert.equal(face("search_logs").safeParse({ minSeverity: "error+" }).success, false, "the mock's severity DSL is not the contract's");

  assert.deepEqual(
    face("search_logs").parse({ host: "db-1", service: "postgres", dropped: 1 }),
    { host: "db-1", service: "postgres" },
    "the server and the service filter reach the store",
  );

  const series = face("get_metric_series").safeParse({ metric: "m", type: "gauge", range: "1h", agg: "avg" });
  assert.equal(series.success, true);
  assert.deepEqual((series.data as { groupBy: unknown; filters: unknown }).groupBy, null, "groupBy defaults to null");
  assert.deepEqual((series.data as { groupBy: unknown; filters: unknown }).filters, {}, "filters default to {}");
  assert.equal(face("get_metric_series").safeParse({ metric: "m", range: "1h", agg: "avg" }).success, false, "type is REQUIRED (D384)");

  const alerts = face("list_alerts").safeParse({});
  assert.equal((alerts.data as { eventLimit: number }).eventLimit, 50);
  assert.equal(face("list_alerts").safeParse({ eventLimit: 201 }).success, false);
  assert.equal(face("list_changes").safeParse({ limit: 0 }).success, false);

  assert.equal(face("issue_ingest_key").safeParse({ name: "x".repeat(KEY_NAME_MAX - 4) }).success, true);
  assert.equal(face("issue_ingest_key").safeParse({ name: "x".repeat(KEY_NAME_MAX - 3) }).success, false, "the mcp: prefix must fit inside the name bound");
  assert.equal(face("get_setup_recipe").safeParse({ target: MCP_SETUP_TARGETS[0] }).success, true);
  assert.equal(face("check_arrival").safeParse({}).success, true);
});

/** What `query_traces` asks the trace store for, and what it answers, on one of the two stores. */
async function askTraces(store: "postgres" | "clickhouse", args: Record<string, unknown>) {
  const asked: Record<string, unknown>[] = [];
  const found = { traces: [], total: 0 };
  const ctx = { data: { searchTraces: async (filter: Record<string, unknown>) => (asked.push(filter), found) } } as unknown as AgentContext;
  const [realStore, realNow] = [process.env.OBSTACK_TELEMETRY_STORE, Date.now];
  process.env.OBSTACK_TELEMETRY_STORE = store;
  Date.now = () => Date.parse("2026-12-26T10:26:40Z");
  try {
    const { inputSchema, handler } = TOOL_DEFINITIONS.query_traces;
    const { structuredContent } = await handler(inputSchema.parse(args), ctx);
    const agent = await runTool("query_traces", args, ctx);
    assert.deepEqual(asked[1], asked[0], "the assistant and the MCP server ask the same");
    return { asked: asked[0], answer: structuredContent, agent, step: describeStep("1", "query_traces", args).detail };
  } finally {
    Date.now = realNow;
    if (realStore === undefined) delete process.env.OBSTACK_TELEMETRY_STORE;
    else process.env.OBSTACK_TELEMETRY_STORE = realStore;
  }
}

test("query_traces: on Postgres a text goes back 7 days at most, and the answer says from when to when, also when it found nothing", async () => {
  const DAY = 24 * 3_600_000;
  const { asked, answer, agent, step } = await askTraces("postgres", { q: "refund", service: "checkout", rangeMs: 30 * DAY, page: 2 });
  assert.deepEqual(asked, { q: "refund", service: "checkout", rangeMs: 7 * DAY, page: 2 });
  const note =
    "The text was searched only in the last 7 days, from 2026-12-19 10:26 UTC to 2026-12-26 10:26 UTC, and not in the whole range asked for. Older traces were not searched, so it is not known whether one matches. Without q the other filters cover the whole range.";
  assert.deepEqual(answer, { notes: [note], traces: [], total: 0 });
  // The assistant keeps 300 characters of a string: all of the note has to be in them.
  assert.deepEqual(JSON.parse(agent.text).notes, [note]);
  assert.equal(agent.panel?.title, "Runs, the last 7 days");
  assert.equal(step, 'runs on checkout matching "refund" in the last 168 hours');
});

test("query_traces: nothing else changes the window, and nothing else is said", async () => {
  const DAY = 24 * 3_600_000;
  for (const [store, args] of [
    ["postgres", { q: "refund", rangeMs: 7 * DAY }],
    ["postgres", { q: "refund" }],
    ["postgres", { rangeMs: 30 * DAY, status: "error" }],
    ["postgres", { q: "  ", rangeMs: 30 * DAY }],
    ["clickhouse", { q: "refund", rangeMs: 30 * DAY }],
  ] as const) {
    const { asked, answer, agent } = await askTraces(store, args);
    assert.deepEqual(asked, args);
    assert.deepEqual(answer, { traces: [], total: 0 });
    assert.doesNotMatch(agent.panel?.title ?? "", /7 days/);
  }
});

test("query_traces has no argument for a range that ends before now, so none lies wholly before the 7 days", () => {
  // Whoever adds one has to say what a text search answers for a range that is all older.
  const args = Object.keys(TOOL_DEFINITIONS.query_traces.inputSchema.shape);
  assert.deepEqual(args, ["q", "status", "service", "model", "minMs", "minCostUsd", "maxCostUsd", "attributes", "rangeMs", "page"]);
});

test("query_traces: attributes are looked for in the whole range, and the assistant's list opens with them", async () => {
  const DAY = 24 * 3_600_000;
  const args = { attributes: { "user.id": "42", "session.id": "s_1" }, status: "error", rangeMs: 30 * DAY };
  for (const store of ["postgres", "clickhouse"] as const) {
    const { asked, answer, agent, step } = await askTraces(store, args);
    assert.deepEqual(asked, args);
    assert.deepEqual(answer, { traces: [], total: 0 });
    assert.equal(step, "failed runs with user.id = 42 and session.id = s_1 in the last 720 hours");
    assert.equal(agent.panel?.kind === "table" && agent.panel.href, "/app/traces?status=error&filter.session.id=s_1&filter.user.id=42&range=30d");
  }
});

test("query_traces: an attribute is a name and a text, not empty and not too long, five at most", () => {
  const takes = (attributes: unknown) => TOOL_DEFINITIONS.query_traces.inputSchema.safeParse({ attributes }).success;
  assert.equal(takes({ "user.id": "42", "it's \"odd\" 100%": "'; --" }), true);
  assert.equal(takes({ a: "1", b: "1", c: "1", d: "1", e: "1" }), true);
  assert.equal(takes({ a: "1", b: "1", c: "1", d: "1", e: "1", f: "1" }), false);
  for (const refused of [{ "user.id": "" }, { "": "42" }, { ["k".repeat(201)]: "42" }, { k: "v".repeat(501) }, { "user.id": 42 }, "user.id=42"]) {
    assert.equal(takes(refused), false, JSON.stringify(refused).slice(0, 40));
  }
});

test("get_metric_series says that a chart was too much for one read, and what makes it less", async () => {
  const query = { metric: "m", type: "gauge", range: "24h", agg: "avg", groupBy: null, filters: {} };
  const read = async (error: Error) => {
    const ctx = { ch: { queryRows: () => Promise.reject(error) } } as unknown as McpContext;
    const result = await TOOL_DEFINITIONS.get_metric_series.handler(query as never, ctx);
    assert.equal(result.isError, true);
    return (result.content as { text: string }[])[0].text;
  };
  assert.match(await read(new ReadTimeout("stopped")), /too much data for one read; ask for a shorter range, or filter by/);

  const log = console.error;
  console.error = () => {};
  try {
    assert.equal(await read(new Error("down")), "obstack could not read the metrics store for this request");
  } finally {
    console.error = log;
  }
});

test("get_metric_series and the agent say that a sum's last point is not finished, and call it neither the last value nor the lowest", async () => {
  const query = { metric: "http.requests", type: "sum", range: "24h", agg: "sum" };
  const quarterS = Math.floor(Date.now() / 900_000) * 900;
  const rows = [[-900, 900], [0, 360]].map(([ago, sum_delta]) => ({ grp: "", bucket_epoch_s: quarterS + ago, sum_delta }));
  const ctx = { ch: { queryRows: async () => rows } } as unknown as AgentContext;
  const real = Date.now;
  Date.now = () => (quarterS + 440) * 1000;
  try {
    const note = "The last point is not finished: it has 6 of its 15 minutes.";
    const read = async (agg: string) =>
      (await TOOL_DEFINITIONS.get_metric_series.handler({ ...query, agg, groupBy: null, filters: {} } as never, ctx)).structuredContent!;
    assert.deepEqual((await read("sum")).notes, [note]);
    assert.equal("notes" in (await read("rate")), false);

    const { text, panel } = await runTool("get_metric_series", query, ctx);
    const answer = JSON.parse(text) as { notes: string[]; series: { min: number; max: number; last: { v: number }; points: [string, number | null][] }[] };
    const [series] = answer.series;
    assert.deepEqual([answer.notes, series.min, series.max, series.last.v, series.points.at(-1)![1]], [[note], 900, 900, 900, 360]);
    assert.deepEqual(panel?.kind === "metric" && panel.unfinished, { minutes: 6, of: 15 });
  } finally {
    Date.now = real;
  }
});

test("get_metric_series says that disk traffic over every device has partitions in it twice", async () => {
  const ctx = { ch: { queryRows: async () => [] } } as unknown as McpContext;
  const read = async (groupBy: string | null) =>
    (await TOOL_DEFINITIONS.get_metric_series.handler({ metric: "system.disk.io", type: "sum", range: "1h", agg: "rate", groupBy, filters: {} } as never, ctx)).structuredContent!;
  assert.match(String((await read(null)).notes), /counted on its disk too/);
  assert.equal("notes" in (await read("device")), false);
});

test("list_metrics says that the list took too long, and never that there is nothing", async () => {
  const ctx = { ch: { queryRows: () => Promise.reject(new ReadTimeout("stopped")) } } as unknown as McpContext;
  const result = await TOOL_DEFINITIONS.list_metrics.handler({} as never, ctx);
  assert.equal(result.isError, true);
  assert.match((result.content as { text: string }[])[0].text, /the list of metrics took too long to read/);
});

test("check_arrival says what was refused last on a key, when and why, in the words of Connections", async () => {
  const at = (minute: string) => new Date(`2026-12-25T${minute}:00.000Z`);
  const key = (id: string, over: Record<string, unknown>) => ({
    key_id: id,
    name: id,
    prefix: "ok_live_1234",
    revoked_at: null,
    accepted: "0",
    dropped_decode: "0",
    dropped_unsupported: "0",
    dropped_quota: "0",
    dropped_cardinality: "0",
    last_event_at: null,
    updated_at: at("10:00"),
    ...over,
  });
  const keys = [
    key("refused", { dropped_unsupported: "1200" }),
    key("over", { accepted: "40", dropped_unsupported: "1", last_event_at: at("09:59") }),
    key("sampled", { accepted: "40", dropped_quota: "900", last_event_at: at("09:59") }),
    key("before-times-were-kept", { accepted: "40", dropped_decode: "3", last_event_at: at("09:59") }),
  ];
  const why = "log record 1: its time is in the future";
  const refusals = [
    { key_id: "refused", refused: "1200", first_minute: at("08:00"), last_refused_at: at("09:58"), why, last_event_at: null, now: at("10:00") },
    { key_id: "over", refused: "1", first_minute: at("07:00"), last_refused_at: at("07:00"), why: null, last_event_at: at("09:59"), now: at("10:00") },
  ];
  const ctx = {
    workspaceId: "ws_a",
    data: { searchTraces: async () => ({ traces: [] }) },
    query: async (sql: string) => (sql.includes("api_key_health_windows") ? refusals : keys),
  } as unknown as McpContext;

  const { structuredContent } = await TOOL_DEFINITIONS.check_arrival.handler({}, ctx);
  const seen = structuredContent as { keys: { keyId: string; lastRefusal: unknown }[] };
  assert.deepEqual(Object.fromEntries(seen.keys.map((k) => [k.keyId, k.lastRefusal])), {
    refused: {
      at: "2026-12-25T09:58:00.000Z",
      note: "1,200 refused since 2026-12-25 08:00 UTC, the last at 2026-12-25 09:58 UTC. Nothing has been accepted since.",
      reason: why,
    },
    over: {
      at: "2026-12-25T07:00:00.000Z",
      note: "1 refused at 2026-12-25 07:00 UTC. Since then records were accepted and none refused.",
      reason: null,
    },
    // The plan's sampling is not a refusal.
    sampled: null,
    "before-times-were-kept": {
      at: null,
      note: "3 refused earlier. obstack did not keep when and why.",
      reason: null,
    },
  });
});

test("D650: the miss sentence is the NO_SUCH_* shape", () => {
  assert.equal(noSuch("trace"), "no trace with this id in your workspace");
  assert.equal(noSuch("incident"), "no incident with this id in your workspace");
});

test("search_logs waits two seconds for the servers, and then answers with the lines", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const whole = { namespaces: [], services: ["nginx", "sshd"], pods: [] };
  const answer = (more: Partial<LogSearchResult>) => {
    const data = { searchLogs: async () => ({ logs: [], truncated: false, ...whole, nowMs: 0, ...more }) };
    return TOOL_DEFINITIONS.search_logs.handler({ host: "web-1" }, { data } as unknown as McpContext);
  };
  const lists = async (more: Partial<LogSearchResult>) => {
    const { hosts, services, servers, late } = (await answer(more)).structuredContent ?? {};
    assert.deepEqual([servers, late], [undefined, undefined], "what the page streams is not part of the answer");
    return { hosts, services };
  };
  const own = { hosts: ["web-1", "web-2"], namespaces: [], services: ["nginx"], pods: [] };
  assert.deepEqual(await lists({ servers: own }), { hosts: ["web-1", "web-2"], services: ["nginx"] });
  assert.deepEqual(await lists({ late: Promise.resolve(own) }), { hosts: ["web-1", "web-2"], services: ["nginx"] });
  assert.deepEqual(await lists({ servers: null }), { hosts: null, services: ["nginx", "sshd"] });
  const notes = async (more: Partial<LogSearchResult>) => (await answer({ namesCut: true, ...more })).structuredContent?.notes;
  assert.match(String(await notes({ servers: null })), /only those of these lines/);
  assert.equal(await notes({ late: Promise.resolve(own) }), undefined, "the servers' read had them all");

  let answered = false;
  const late = lists({ late: new Promise(() => {}) }).finally(() => (answered = true));
  await new Promise(setImmediate);
  t.mock.timers.tick(1_999);
  await new Promise(setImmediate);
  assert.equal(answered, false);
  t.mock.timers.tick(1);
  assert.deepEqual(await late, { hosts: null, services: ["nginx", "sshd"] });
});

test("search_logs goes on after a line, with the same filters and in the same window", async () => {
  const asked: unknown[][] = [];
  const older = { logs: [], truncated: false, nowMs: 7 };
  const data = {
    searchLogs: () => assert.fail("it read the newest lines and the lists again"),
    olderLogs: async (...args: unknown[]) => (asked.push(args), args[1] === "a-line" ? older : undefined),
  };
  const call = (args: object) =>
    TOOL_DEFINITIONS.search_logs.handler(TOOL_DEFINITIONS.search_logs.inputSchema.parse(args), { data } as unknown as McpContext);
  assert.deepEqual((await call({ host: "web-1", rangeMs: 60_000, after: "a-line", nowMs: 7 })).structuredContent, older);
  assert.deepEqual(asked, [[{ host: "web-1", rangeMs: 60_000 }, "a-line", 7]]);
  assert.equal((await call({ after: "nonsense" })).isError, true);
});

test("D646: nothing under server/mcp/ can reach the Explain rail", () => {
  // The spend is the one thing an agent must not be able to loop (D646): the
  // grep is the guard, over every file in this directory, tests included.
  for (const file of readdirSync(HERE)) {
    if (!/\.tsx?$/.test(file)) continue;
    const source = readFileSync(path.join(HERE, file), "utf8");
    for (const needle of ["spendExplainRun", "getExplain(", "explain/quota", "server/explain"]) {
      const mentions = source.split(needle).length - 1;
      // This test names the needles once each, in the array above — every
      // other occurrence is a reach.
      const allowed = file === "tools.test.ts" ? 1 : 0;
      assert.equal(mentions, allowed, `${file} reaches the Explain rail via ${needle}`);
    }
  }
});
