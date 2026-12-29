import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import { evidenceText } from "@/lib/fix-text";
import { forWorkspace } from "@/server/clickhouse";
import { getPool, queryRows } from "@/server/postgres";
import { seed } from "@/server/testing/telemetry";
import type { FixContext } from "./problems";
import type { Problem } from "./types";

// Both stores: once as it is, and once with OBSTACK_TEST_TELEMETRY_STORE=postgres (CONTRIBUTING.md).

process.env.OBSTACK_DATA_MODE = "live";

const POSTGRES = process.env.OBSTACK_TEST_POSTGRES_DSN;
if (POSTGRES) process.env.OBSTACK_POSTGRES_DSN = POSTGRES;
let why: string | null = "OBSTACK_TEST_POSTGRES_DSN is unset: no Postgres for the changes (CONTRIBUTING.md)";
const live = (name: string, run: (t: TestContext) => Promise<void>) => test(name, async (t) => (why ? t.skip(why) : run(t)));

const id = (name: string) => `ws_it_${name}_${randomBytes(4).toString("hex")}`;
const WORKSPACE = id("evid");
const OTHER = id("evidb");
const CHANNEL = `ch_${randomBytes(6).toString("hex")}`;

const NOW = Date.now();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const at = (ago: number) => `${new Date(NOW - ago).toISOString().slice(0, 23).replace("T", " ")}000000`;
const trace = (letter: string) => letter.repeat(32);

const QUESTION = "My landlord wants to raise the rent by thirty percent, what can I do about it?";
const ANSWER = "You can ask for the calculation in writing, and in most places there is a limit for each year.";
const ELSEWHERE = "Please write a birthday poem for my grandmother who likes tulips and old trains.";
const SENT = "Dear Mrs Example, your parcel left the harbour on Monday and it comes on Thursday.";
const GITHUB = "gh" + "p_" + "q7Zt2Lx9Vb4Nc8Rm1Ws6Yd3Kf5Hg0JpaB3xY";

const span = (traceId: string, ago: number, rest: object = {}) => ({
  workspace_id: WORKSPACE,
  trace_id: traceId,
  span_id: randomBytes(8).toString("hex"),
  parent_span_id: "",
  name: "POST /chat",
  service: "chat",
  environment: "production",
  layer: "api",
  start_time: at(ago),
  duration_ns: "5000000",
  status_code: "ok",
  status_message: "",
  ...rest,
});
const failed = (traceId: string, ago: number, message: string, rest: object = {}) => span(traceId, ago, { name: "answer", status_code: "error", status_message: message, ...rest });
const log = (ago: number, body: string, rest: object = {}) => ({
  workspace_id: WORKSPACE,
  timestamp: at(ago),
  trace_id: "",
  span_id: "",
  severity_number: 17,
  severity_text: "ERROR",
  body,
  service: "chat",
  attributes: {},
  resource_attributes: {},
  ...rest,
});

async function context(workspaceId = WORKSPACE): Promise<FixContext> {
  const { dataForWorkspace } = await import("@/server/data");
  return { workspaceId, ch: forWorkspace(workspaceId), query: queryRows, data: dataForWorkspace(workspaceId), nowMs: NOW };
}
async function gather(main: Problem, joined: Problem[] = []) {
  const { gatherEvidence } = await import("./evidence");
  return gatherEvidence(await context(), main, joined);
}
async function problemOf(service: string, environment = "production"): Promise<Problem> {
  const { readProblems } = await import("./problems");
  return (await readProblems(await context())).find((problem) => problem.source === "error" && problem.service === service && problem.environment === environment)!;
}

before(async () => {
  if (POSTGRES) why = await seed.skipReason();
  if (why) return;
  for (const workspace of [WORKSPACE, OTHER]) await queryRows(`INSERT INTO workspaces (id, org_id) VALUES ($1, $2)`, [workspace, `org_${workspace}`]);
  await queryRows(`INSERT INTO notification_channels (id, workspace_id, name, kind, target) VALUES ($1, $2, 'team', 'webhook', 'https://example.com')`, [CHANNEL, WORKSPACE]);
  const broken = (n: number) => `could not parse the answer ${n}: ${ANSWER} key=${GITHUB}`;
  await seed.insert({
    table: "spans",
    format: "JSONEachRow",
    values: [
      ...["a", "b", "c", "d"].flatMap((letter, i) => [
        span(trace(letter), 10 * MINUTE * (i + 1)),
        failed(trace(letter), 10 * MINUTE * (i + 1), broken(i), {
          attributes: { "input.value": QUESTION, "http.request.header.authorization": "abc123def", "http.route": "/chat", "app.note": `asked: ${QUESTION}` },
        }),
        span(trace(letter), 10 * MINUTE * (i + 1), { name: "chat a-model", layer: "llm", prompt: JSON.stringify([{ role: "user", content: QUESTION }]), completion: ANSWER }),
      ]),
      // A run that is not part of it, where somebody said something too.
      span(trace("e"), 11 * MINUTE, { layer: "llm", prompt: ELSEWHERE, completion: "A poem." }),
      failed(trace("f"), 11 * MINUTE, "the same place in another environment", { environment: "staging" }),
      failed(trace("9"), 11 * MINUTE, "another workspace", { workspace_id: OTHER }),
      ...[900, 40, 7000, 300].map((ms, i) => span(`${i + 1}`.repeat(32), 30 * MINUTE, { service: "slow", duration_ns: String(ms * 1_000_000) })),
    ],
  });
  await seed.insert({
    table: "logs",
    format: "JSONEachRow",
    values: [
      log(10 * MINUTE, "answer was not JSON", { trace_id: trace("a") }),
      log(10 * MINUTE - 400, `gave up after: ${ANSWER}`, { trace_id: trace("a") }),
      log(10 * MINUTE + 500, "retrying, password=hunter2", { severity_number: 13, severity_text: "WARN" }),
      log(10 * MINUTE + 600, `bad request for ${ELSEWHERE}`, { trace_id: trace("e") }),
      log(10 * MINUTE + 700, "only for information", { severity_number: 9, severity_text: "INFO" }),
      log(10 * MINUTE + 800, "from staging", { resource_attributes: { "deployment.environment": "staging" } }),
      log(10 * MINUTE + 900, "from production", { resource_attributes: { "deployment.environment.name": "production" } }),
      log(10 * MINUTE + 950, "from another service", { service: "mailer" }),
      log(10 * MINUTE + 960, "from the ledger, in the same run", { service: "ledger", trace_id: trace("a") }),
      log(10 * MINUTE + 970, "carries a prompt", { prompt: QUESTION }),
      // A run where a library sent the answer as a log line of its own.
      log(11 * MINUTE, JSON.stringify({ finish_reason: "stop", index: 0, message: { content: SENT } }), { trace_id: trace("7"), severity_number: 9, severity_text: "INFO" }),
      log(11 * MINUTE, `not JSON: ${SENT}`, { trace_id: trace("7") }),
      log(5 * HOUR, "long before", {}),
      ...[50, 52, 54].map((minutes) => log(minutes * MINUTE, `Import FAILED for row ${minutes}`, { severity_number: 9, severity_text: "INFO", service: "importer" })),
      log(51 * MINUTE, "import went well", { severity_number: 9, severity_text: "INFO", service: "importer" }),
    ],
  });
  const change = (ago: number, title: string, service: string | null, rest: { kind?: string; external?: string; href?: string; workspace?: string } = {}) =>
    queryRows(
      `INSERT INTO change_events (id, workspace_id, kind, title, who, service, ref, link_label, link_href, external_id, at) VALUES ($1, $2, $3, $4, 'Ann', $5, 'a1b2c3d', $6, $7, $8, $9)`,
      [`chg_${randomBytes(8).toString("hex")}`, rest.workspace ?? WORKSPACE, rest.kind ?? "deploy", title, service, rest.href ? "run" : null, rest.href ?? null, rest.external ?? null, new Date(NOW - ago)],
    );
  await change(45 * MINUTE, "Deployed chat for ann@corp.example", "chat", { href: "https://github.com/acme/chat/actions/runs/1", external: "github:acme/chat:run:1:1" });
  await change(35 * MINUTE, "Reported when it was over", "chat", { href: "https://example.com/?token=abc123def" });
  await change(15 * MINUTE, "After it began", "chat");
  await change(50 * MINUTE, "A flag", null, { kind: "flag" });
  await change(50 * MINUTE, "Another service", "mailer");
  await change(26 * HOUR, "The day before", "chat");
  await change(45 * MINUTE, "Another workspace", null, { workspace: OTHER });
});

after(async () => {
  if (!why) await queryRows(`DELETE FROM workspaces WHERE id = ANY($1)`, [[WORKSPACE, OTHER]]);
  if (POSTGRES) await getPool().end();
  await seed.close();
});

live("an error: its runs, the lines around it, what changed, and where it is deployed from", async () => {
  const main = await problemOf("chat");
  const { evidence, suggestedRepository } = await gather(main);
  assert.equal(main.occurrences, 4);
  const fact = (label: string) => evidence.facts.find((one) => one.label === label)?.value;
  assert.equal(fact("Runs affected"), "4");
  assert.equal(fact("Where it shows"), "answer");
  assert.match(fact("Seen")!, /^4 times in the last 24 hours/);
  assert.equal(fact("Environment"), "production");

  assert.deepEqual(evidence.runs.map((run) => run.traceId), [trace("a"), trace("b"), trace("c")]);
  assert.match(evidence.runs[0].text, /http\.route=\/chat/);
  assert.match(evidence.runs[0].text, /could not parse the answer 0/);

  assert.deepEqual(evidence.logs.map((line) => line.body.replace(/\[.*/, "…")), [
    "not JSON: …",
    "from the ledger, in the same run",
    "from production",
    "bad request for …",
    "retrying, password=…",
    "answer was not JSON",
    "gave up after: …",
  ]);
  assert.deepEqual([evidence.logs[1].service, evidence.logs[4].severity], ["ledger", "WARN"]);
  assert.equal(evidence.logs[5].at, new Date(NOW - 10 * MINUTE).toISOString());

  assert.deepEqual(evidence.changes.map(({ title, href, who, ref }) => [title, href, who, ref]), [
    ["Reported when it was over", null, "Ann", "a1b2c3d"],
    ["Deployed chat for [hidden: email]", "https://github.com/acme/chat/actions/runs/1", "Ann", "a1b2c3d"],
    ["A flag", null, "Ann", "a1b2c3d"],
  ]);
  assert.equal(suggestedRepository, "acme/chat");
  assert.deepEqual(evidence.missing, ["What was said to and by a model in these runs was left out."]);
});

live("no secret and nothing that was said to a model is in it, wherever it was repeated", async () => {
  const { evidence } = await gather(await problemOf("chat"));
  const all = `${JSON.stringify(evidence)}\n${evidenceText(evidence)}`;
  for (const word of [GITHUB, "hunter2", "abc123def", "corp.example", "landlord", "thirty percent", "calculation", "grandmother", "tulips", "poem", "Mrs Example", "harbour"]) {
    assert.ok(!all.includes(word), word);
  }
  for (const word of ["another workspace", "Another workspace", "staging", "long before", "only for information"]) assert.ok(!all.includes(word), word);
});

live("the store reads no more of what was said than has room, and says when there was more", async () => {
  const said = (service: string, prompts: string[], table: "spans" | "logs" = "spans") => {
    const traceId = randomBytes(16).toString("hex");
    const rest = { workspace_id: OTHER, service };
    const values = prompts.map((prompt, i) => (table === "spans" ? span(traceId, 20 * MINUTE + i, { ...rest, layer: "llm", prompt }) : log(20 * MINUTE + i, "", { ...rest, trace_id: traceId, prompt })));
    return Promise.all([
      seed.insert({ table, format: "JSONEachRow", values }),
      seed.insert({ table: "logs", format: "JSONEachRow", values: [log(20 * MINUTE, `a line of ${service}`, { ...rest, trace_id: traceId })] }),
    ]);
  };
  // Few words and the same each time, so that only the reading has a limit here.
  const long = `tell me more about it${" ".repeat(2_900_000)}`;
  await said("fits", [long, long, "short"]);
  // A Chinese letter has three bytes, and so has this blank. The limit is one of letters, in both stores.
  await said("chinese", [`请再多告诉我一点${"\u3000".repeat(3_000_000)}`]);
  await said("long", [long, long, long]);
  await said("many", Array.from({ length: 8_001 }, () => "more"));
  await said("lines", [long, long, long], "logs");
  for (const [service, shown] of [["fits", 1], ["chinese", 1], ["long", 0], ["many", 0], ["lines", 0]] as const) {
    const { gatherEvidence } = await import("./evidence");
    const { evidence } = await gatherEvidence(await context(OTHER), alert({ key: "rule:gone", service, firstSeenAt: new Date(NOW - 20 * MINUTE) }), []);
    assert.equal(evidence.logs.length, shown, service);
    assert.equal(evidence.missing.some((sentence) => /The log lines and the messages .* were left out/.test(sentence)), shown === 0, service);
  }
});

live("a run with more text than one request may read is left out before it is read", async () => {
  const text = "tell me more ".repeat(70_000);
  const [heavy, light] = [randomBytes(16).toString("hex"), randomBytes(16).toString("hex")];
  const rest = { workspace_id: OTHER, service: "heavy" };
  await seed.insert({
    table: "spans",
    format: "JSONEachRow",
    values: [
      ...Array.from({ length: 36 }, (_, i) => span(heavy, 20 * MINUTE + i, { ...rest, duration_ns: "900000000", attributes: { note: text } })),
      span(light, 20 * MINUTE, { ...rest, duration_ns: "800000000" }),
    ],
  });
  const ctx = await context(OTHER);
  const read: string[] = [];
  const data = { ...ctx.data, getTrace: (id: string) => (read.push(id), ctx.data.getTrace(id)) };
  const { gatherEvidence } = await import("./evidence");
  const { evidence } = await gatherEvidence({ ...ctx, data }, alert({ service: "heavy", traceId: heavy, firstSeenAt: new Date(NOW - 20 * MINUTE) }), [alert({ service: "heavy", traceId: light })]);
  assert.deepEqual([read.includes(heavy), evidence.runs.some((run) => run.traceId === heavy)], [false, false]);
  assert.ok(evidence.missing.includes("A run was left out, because it holds more text than obstack reads for one request."));
  assert.ok(!evidence.missing.includes("Some of its runs are not stored any more."), "it is stored");
  const gone = await gatherEvidence(ctx, alert({ service: "heavy", traceId: randomBytes(16).toString("hex") }), []);
  assert.ok(gone.evidence.missing.includes("Some of its runs are not stored any more."));
});

const alert = (rest: Partial<Problem>): Problem => ({
  key: "rule:none",
  source: "rule",
  title: "Alert: x",
  service: "chat",
  environment: "production",
  environmentKind: "production",
  occurrences: 1,
  hoursSeen: 1,
  firstSeenAt: new Date(NOW - 45 * MINUTE),
  lastSeenAt: new Date(NOW),
  traceId: null,
  spanStartedAt: null,
  isNew: true,
  ...rest,
});
const rule = async (condition: object) => {
  const ruleId = `rule_${randomBytes(6).toString("hex")}`;
  await queryRows(`INSERT INTO alert_rules (id, workspace_id, name, condition, severity, channel_id) VALUES ($1, $2, $1, $3, 'critical', $4)`, [ruleId, WORKSPACE, JSON.stringify(condition), CHANNEL]);
  return `rule:${ruleId}`;
};

live("an alert: its rule in words, and the errors of its service", async () => {
  const key = await rule({ source: "trace", signal: "error_rate_pct", service: "chat", window: "5m", op: ">", threshold: 5 });
  const { evidence, suggestedRepository } = await gather(alert({ key }));
  assert.deepEqual(evidence.facts[0], { label: "Alert rule", value: "error_rate_pct > 5 over 5m · service chat" });
  assert.match(evidence.facts[1].value, /UTC$/);
  const errors = evidence.facts.filter(({ label }) => label === "Error in it").map(({ value }) => value);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^could not parse the answer \d: \[left out: text of a model call\].*, 4 times$/);
  assert.ok(!errors[0].includes("calculation"), errors[0]);
  assert.deepEqual(evidence.runs.map((run) => run.traceId), [trace("a")]);
  assert.equal(suggestedRepository, "acme/chat");

  // Where the environment is not known, what it could be about is of all of them.
  const unknown = await gather(alert({ key, environment: "", environmentKind: "unknown" }));
  assert.equal(unknown.evidence.facts.filter(({ label }) => label === "Error in it").length, 2);
  assert.ok(unknown.evidence.facts.some(({ label, value }) => label === "Environment" && value === "not named"));
});

live("an alert about lines shows the lines that it counted", async () => {
  const key = await rule({ source: "log", service: "importer", minSeverity: null, text: "failed import", window: "5m", op: ">", threshold: 2 });
  const { evidence } = await gather(alert({ key, service: "importer", environment: "" }));
  assert.deepEqual(evidence.logs.map((line) => line.body), ["Import FAILED for row 54", "Import FAILED for row 52", "Import FAILED for row 50"]);
  assert.deepEqual(evidence.runs, []);
});

live("a target for time shows the slowest runs", async () => {
  const sloId = `slo_${randomBytes(6).toString("hex")}`;
  await queryRows(`INSERT INTO slos (id, workspace_id, name, indicator, target, eval_window) VALUES ($1, $2, $1, $3, 99.5, '7d')`, [sloId, WORKSPACE, JSON.stringify({ kind: "latency", service: "slow", thresholdMs: 500 })]);
  const { evidence, suggestedRepository } = await gather(alert({ key: `slo:${sloId}`, source: "slo", service: "slow" }));
  assert.deepEqual(evidence.facts[0], { label: "Target", value: "99.5% of traces under 500 ms over 7d · service slow" });
  assert.deepEqual(evidence.runs.map((run) => run.traceId), ["3", "1", "4"].map((digit) => digit.repeat(32)));
  assert.equal(evidence.runs[0].title, "POST /chat, 7.0 s, ok");
  assert.equal(suggestedRepository, null);
  // A rule that was deleted meanwhile still has a request.
  const gone = await gather(alert({ key: "rule:gone" }));
  assert.ok(gone.evidence.facts.some(({ label }) => label === "Fires since"));
});

live("the environments of the last day, with their services and what an owner said", async () => {
  const { seenEnvironments } = await import("./environments");
  await seed.insert({
    table: "spans",
    format: "JSONEachRow",
    values: [
      span(trace("7"), HOUR, { service: "nameless", environment: "" }),
      span(trace("7"), HOUR, { service: "chat", environment: "" }),
      span(trace("7"), HOUR, { service: "chat", environment: "eu-7" }),
      span(trace("7"), 30 * HOUR, { service: "old", environment: "retired" }),
      span(trace("7"), HOUR, { service: "long", environment: "x".repeat(201) }),
    ],
  });
  for (const [name, kind] of [["eu-7", "production"], ["asleep", "staging"]]) await queryRows(`INSERT INTO environment_groups (workspace_id, name, kind) VALUES ($1, $2, $3)`, [WORKSPACE, name, kind]);
  assert.deepEqual(await seenEnvironments(await context()), {
    environments: [
      { name: "eu-7", kind: "production", chosen: true, services: ["chat"] },
      { name: "production", kind: "production", chosen: false, services: ["chat", "slow"] },
      { name: "asleep", kind: "staging", chosen: true, services: [] },
      { name: "staging", kind: "staging", chosen: false, services: ["chat"] },
    ],
    unnamedServices: ["nameless"],
  });
  assert.deepEqual(await seenEnvironments(await context(id("empty"))), { environments: [], unnamedServices: [] });
});
