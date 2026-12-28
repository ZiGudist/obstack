import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import { forWorkspace } from "@/server/clickhouse";
import { getPool, queryRows } from "@/server/postgres";
import { seed } from "@/server/testing/telemetry";
import type { FixContext } from "./problems";

// Both stores: once as it is, and once with OBSTACK_TEST_TELEMETRY_STORE=postgres (CONTRIBUTING.md).

process.env.OBSTACK_DATA_MODE = "live";

const POSTGRES = process.env.OBSTACK_TEST_POSTGRES_DSN;
if (POSTGRES) process.env.OBSTACK_POSTGRES_DSN = POSTGRES;
let why: string | null = "OBSTACK_TEST_POSTGRES_DSN is unset: no Postgres for the rules (CONTRIBUTING.md)";
const live = (name: string, run: (t: TestContext) => Promise<void>) => test(name, async (t) => (why ? t.skip(why) : run(t)));

const id = (name: string) => `ws_it_${name}_${randomBytes(4).toString("hex")}`;
const WORKSPACE = id("fixes");
const OTHER = id("fixesb");
const CHANNEL = `ch_${randomBytes(6).toString("hex")}`;

const NOW = Date.now();
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const traceId = () => randomBytes(16).toString("hex");
const at = (ms: number, ns = 0) => `${new Date(ms).toISOString().slice(0, 23).replace("T", " ")}${String(ns).padStart(6, "0")}`;

interface Seeded {
  ago: number;
  message?: string;
  environment?: string;
  service?: string;
  name?: string;
  trace?: string;
  status?: string;
  workspace?: string;
  /** Nanoseconds past the millisecond. */
  ns?: number;
  durationMs?: number;
}

const span = ({ ago, message = "", environment = "production", service = "shop", name = "POST /pay", trace = traceId(), status = "error", workspace = WORKSPACE, ns = 0, durationMs = 5 }: Seeded) => ({
  workspace_id: workspace,
  trace_id: trace,
  span_id: randomBytes(8).toString("hex"),
  parent_span_id: "",
  name,
  service,
  environment,
  layer: "api",
  start_time: at(NOW - ago, ns),
  duration_ns: String(durationMs * 1_000_000),
  status_code: status,
  status_message: message,
});

const insert = (values: object[]) => seed.insert({ table: "spans", format: "JSONEachRow", values });

async function context(workspaceId = WORKSPACE): Promise<FixContext> {
  const { dataForWorkspace } = await import("@/server/data");
  return { workspaceId, ch: forWorkspace(workspaceId), query: queryRows, data: dataForWorkspace(workspaceId), nowMs: NOW };
}
const problems = () => import("./problems");

const GITHUB = "gh" + "p_" + "q7Zt2Lx9Vb4Nc8Rm1Ws6Yd3Kf5Hg0JpaB3xY";
const SHARED = traceId();
const LAST = "f".repeat(32);

before(async () => {
  if (POSTGRES) why = await seed.skipReason();
  if (why) return;
  for (const workspace of [WORKSPACE, OTHER]) await queryRows(`INSERT INTO workspaces (id, org_id) VALUES ($1, $2)`, [workspace, `org_${workspace}`]);
  await queryRows(`INSERT INTO notification_channels (id, workspace_id, name, kind, target) VALUES ($1, $2, 'team', 'webhook', 'https://example.com')`, [CHANNEL, WORKSPACE]);
  await insert([
    // One error in two environments, and three hours of it in one.
    span({ ago: 26 * HOUR, message: "timeout after 900ms for order 'a'" }),
    span({ ago: 9 * HOUR, message: "timeout after 1200ms for order 'b'" }),
    span({ ago: 2 * HOUR, message: "timeout after 7ms for order 'c'" }),
    span({ ago: 20 * MINUTE, message: "timeout after 31ms for order 'd'", trace: LAST }),
    span({ ago: 5 * MINUTE, message: "timeout after 32ms for order 'e'", trace: SHARED, ns: 400 }),
    span({ ago: 30 * MINUTE, message: "timeout after 32ms for order 'e'", environment: "eu-test-7" }),
    span({ ago: 30 * MINUTE, message: "timeout after 32ms for order 'e'", environment: "dev" }),
    // The cause of the last one, in the same millisecond and a service further in.
    span({ ago: 5 * MINUTE, message: "too many connections", service: "ledger", trace: SHARED, ns: 900 }),
    // A key in a message, and no message at all.
    span({ ago: HOUR, message: `refused\nby host: key ${GITHUB}`, service: "mailer" }),
    span({ ago: HOUR, message: "", service: "mailer", name: "SEND mail" }),
    span({ ago: HOUR, message: "😀".repeat(400), service: "emoji" }),
    span({ ago: -3 * HOUR, message: "from the future", service: "shop" }),
    span({ ago: 40 * MINUTE, status: "ok", service: "calm", durationMs: 900 }),
    span({ ago: 40 * MINUTE, status: "ok", service: "calm", environment: "" }),
    span({ ago: 40 * MINUTE, status: "ok", service: "split" }),
    span({ ago: 40 * MINUTE, status: "ok", service: "split", environment: "staging" }),
    span({ ago: 40 * MINUTE, status: "ok", service: "quiet", environment: "" }),
    span({ ago: HOUR, message: "not yours", workspace: OTHER }),
  ]);
});

after(async () => {
  if (!why) await queryRows(`DELETE FROM workspaces WHERE id = ANY($1)`, [[WORKSPACE, OTHER]]);
  if (POSTGRES) await getPool().end();
  await seed.close();
});

live("errors are grouped as on the Issues page, and told apart by environment", async () => {
  const { readProblems, readErrorKey } = await problems();
  const { listIssues } = await import("@/server/queries/issues");
  const ctx = await context();
  const found = await readProblems(ctx);
  assert.ok(found.every((problem) => problem.source === "error"));

  const timeouts = found.filter((problem) => problem.title === "timeout after <num>ms for order <str>");
  assert.deepEqual(timeouts.map((problem) => [problem.environment, problem.environmentKind, problem.occurrences]).sort(), [
    ["dev", "development", 1],
    ["eu-test-7", "unknown", 1],
    ["production", "production", 4],
  ]);
  const production = timeouts.find((problem) => problem.environment === "production")!;
  assert.equal(production.service, "shop");
  assert.equal(production.firstSeenAt.getTime(), NOW - 9 * HOUR, "the one of 26 hours ago is outside of the window");
  assert.equal(production.lastSeenAt.getTime(), NOW - 5 * MINUTE);
  assert.equal(production.isNew, false);
  const hours = new Set([9 * HOUR, 2 * HOUR, 20 * MINUTE, 5 * MINUTE].map((ago) => Math.floor((NOW - ago) / HOUR)));
  assert.equal(production.hoursSeen, hours.size);
  assert.equal(production.traceId, SHARED);
  assert.equal(production.spanStartedAt?.getTime(), NOW - 5 * MINUTE);
  assert.deepEqual(production.runs.map((run) => run.traceId), [SHARED, LAST], "the newest, and the one that is the same for whoever shares the runs");
  assert.equal(timeouts.find((problem) => problem.environment === "dev")!.isNew, true);

  // The nearer to the cause of two that began in the same millisecond.
  const ledger = found.find((problem) => problem.service === "ledger")!;
  assert.ok(ledger.runs[0].startedNs > production.runs[0].startedNs);

  const { issues } = await listIssues(ctx.ch);
  const issue = issues.find((one) => one.title === "timeout after <num>ms for order <str>")!;
  assert.deepEqual([...new Set(timeouts.map((problem) => readErrorKey(problem.key)?.fingerprint))], [issue.fingerprint]);
  const fingerprints = new Set(issues.map((one) => one.fingerprint));
  assert.ok(found.every((problem) => fingerprints.has(readErrorKey(problem.key)!.fingerprint)));

  // The same key at every look.
  const again = await readProblems({ ...ctx, nowMs: NOW + 1000 });
  assert.deepEqual(again.map((problem) => problem.key).sort(), found.map((problem) => problem.key).sort());
  assert.equal(new Set(found.map((problem) => problem.key)).size, found.length);
});

live("a title is one line, without a secret and of whole characters; the future is left out", async () => {
  const { readProblems } = await problems();
  const found = await readProblems(await context());
  const titles = found.filter((problem) => problem.service === "mailer").map((problem) => problem.title);
  assert.deepEqual(titles.sort(), ["SEND mail", "refused by host: key [hidden: GitHub token]"]);
  const emoji = found.find((problem) => problem.service === "emoji")!.title;
  assert.equal([...emoji].length, 200);
  assert.ok(emoji.isWellFormed());
  assert.ok(!JSON.stringify(found).includes("future"));
  assert.ok(!JSON.stringify(found).includes("not yours"));
});

live("an owner's answer decides what an environment is, and the button on Issues takes the worst one", async () => {
  const { readProblems, findProblem, readErrorKey } = await problems();
  const ctx = await context();
  const { key } = (await readProblems(ctx)).find((problem) => problem.environment === "dev")!;
  const { fingerprint } = readErrorKey(key)!;
  assert.equal((await findProblem(ctx, fingerprint))?.environment, "production");

  const answers: [string, string][] = [
    ["production", "development"],
    ["eu-test-7", "production"],
  ];
  for (const [name, kind] of answers) await queryRows(`INSERT INTO environment_groups (workspace_id, name, kind) VALUES ($1, $2, $3)`, [WORKSPACE, name, kind]);
  try {
    const chosen = await findProblem(ctx, fingerprint);
    assert.equal(chosen?.environment, "eu-test-7");
    assert.equal(chosen?.environmentKind, "production");
  } finally {
    await queryRows(`DELETE FROM environment_groups WHERE workspace_id = $1`, [WORKSPACE]);
  }
  assert.equal(await findProblem(ctx, "0123456789abcdef"), null);
  assert.equal(await findProblem(ctx, "' OR 1=1 --"), null);
  assert.equal(await findProblem(await context(OTHER), fingerprint), null);
});

const rule = async (name: string, condition: object, set = "") => {
  const ruleId = `rule_${randomBytes(6).toString("hex")}`;
  await queryRows(
    `INSERT INTO alert_rules (id, workspace_id, name, condition, severity, channel_id, state, last_triggered_at) VALUES ($1, $2, $3, $4, 'critical', $5, 'firing', $6)`,
    [ruleId, WORKSPACE, name, JSON.stringify(condition), CHANNEL, new Date(NOW - 3 * HOUR)],
  );
  if (set) await queryRows(`UPDATE alert_rules SET ${set} WHERE id = $1`, [ruleId]);
  return ruleId;
};
const slo = async (name: string, indicator: object, status = "breached") => {
  const sloId = `slo_${randomBytes(6).toString("hex")}`;
  await queryRows(
    `INSERT INTO slos (id, workspace_id, name, indicator, target, eval_window, status, last_transition_at, evaluated_at) VALUES ($1, $2, $3, $4, 99.9, '30d', $5, $6, $7)`,
    [sloId, WORKSPACE, name, JSON.stringify(indicator), status, new Date(NOW - 5 * HOUR), new Date(NOW - 2 * MINUTE)],
  );
  return sloId;
};
const trace = (service: string | null) => ({ source: "trace", signal: "error_rate_pct", service, window: "5m", op: ">", threshold: 5 });
const metric = (filters: Record<string, string>) => ({ source: "metric", metric: "queue.depth", type: "gauge", agg: "avg", window: "5m", op: ">", threshold: 5, filters });
const clearAlerts = () => Promise.all([queryRows(`DELETE FROM alert_rules WHERE workspace_id = $1`, [WORKSPACE]), queryRows(`DELETE FROM slos WHERE workspace_id = $1`, [WORKSPACE])]);

live("critical rules that fire and targets that are missed are problems, where they are certain", async (t) => {
  t.after(clearAlerts);
  const { readProblems } = await problems();
  const ids = {
    calm: await rule(`Pay\nfails for ann@corp.example`, trace("calm")),
    split: await rule("two environments", trace("split")),
    unnamed: await rule("no environment", trace("quiet")),
    all: await rule("every service", trace(null)),
    named: await rule("by its filter", metric({ "deployment.environment.name": "staging", "service.name": "calm" })),
    old: await rule("by the older name", metric({ "deployment.environment": "production" })),
    host: await rule("a host", metric({ "host.name": "web-1" })),
    log: await rule("a log", { source: "log", service: "shop", minSeverity: "error", text: null, window: "5m", op: ">", threshold: 5 }),
    slo: await slo("Fast enough", { kind: "latency", service: "calm", thresholdMs: 500 }),
  };
  // None of these is one.
  await rule("resolved", trace("calm"), "state = 'ok'");
  await rule("off", trace("calm"), "enabled = false");
  await rule("only a warning", trace("calm"), "severity = 'warning'");
  await rule("not checked", trace("calm"), "unchecked_since = now(), unchecked_because = 'slow'");
  await slo("met", { kind: "availability", service: "calm" }, "healthy");

  const found = (await readProblems(await context())).filter((problem) => problem.source !== "error");
  const environments = Object.fromEntries(found.map((problem) => [problem.key, [problem.service, problem.environment, problem.environmentKind]]));
  assert.deepEqual(environments, {
    [`rule:${ids.calm}`]: ["calm", "production", "production"],
    [`rule:${ids.split}`]: ["split", "", "unknown"],
    [`rule:${ids.unnamed}`]: ["quiet", "", "unknown"],
    [`rule:${ids.all}`]: ["", "", "unknown"],
    [`rule:${ids.named}`]: ["calm", "staging", "staging"],
    [`rule:${ids.old}`]: ["", "production", "production"],
    [`rule:${ids.host}`]: ["", "", "unknown"],
    [`rule:${ids.log}`]: ["shop", "", "unknown"],
    [`slo:${ids.slo}`]: ["calm", "production", "production"],
  });
  const calm = found.find((problem) => problem.key === `rule:${ids.calm}`)!;
  assert.equal(calm.title, "Alert: Pay fails for [hidden: email]");
  assert.equal(calm.firstSeenAt.getTime(), NOW - 3 * HOUR);
  assert.deepEqual([calm.occurrences, calm.hoursSeen, calm.isNew, calm.traceId], [1, 1, true, null]);
  const missed = found.find((problem) => problem.source === "slo")!;
  assert.equal(missed.title, "Target missed: Fast enough");
  assert.equal(missed.firstSeenAt.getTime(), NOW - 5 * HOUR);
  assert.equal(missed.lastSeenAt.getTime(), NOW - 2 * MINUTE);
});

live("a target or the services that cannot be read hide nothing else", async (t) => {
  t.after(clearAlerts);
  t.mock.method(console, "error", () => {});
  const { readProblems } = await problems();
  const named = await rule("by its filter", metric({ "deployment.environment.name": "staging", "service.name": "calm" }));
  const unnamed = await rule("no environment", trace("calm"));
  const target = await slo("Fast enough", { kind: "latency", service: "calm", thresholdMs: 500 });
  const without = async (what: RegExp) => {
    const ctx = await context();
    const queryRows = ((sql: string, params: Record<string, unknown>) => (what.test(sql) ? Promise.reject(new Error("too slow")) : ctx.ch.queryRows(sql, params))) as typeof ctx.ch.queryRows;
    const found = await readProblems({ ...ctx, ch: { ...ctx.ch, queryRows } });
    assert.ok(found.some((problem) => problem.source === "error"), String(what));
    return found.filter((problem) => problem.source !== "error").map((problem) => problem.key).sort();
  };
  assert.deepEqual(await without(/^nothing$/), [`rule:${named}`, `rule:${unnamed}`, `slo:${target}`].sort());
  assert.deepEqual(await without(/AS good/), [`rule:${named}`, `rule:${unnamed}`].sort());
  // Where an alert is about stays open then, and it is not asked about as if it named no environment.
  assert.deepEqual(await without(/^\s*SELECT environment, service\n/), [`rule:${named}`]);
});

live("a rule that counts each server on its own began with the first one that still fires", async (t) => {
  t.after(clearAlerts);
  const { readProblems } = await problems();
  const ruleId = await rule("each server", { ...metric({}), groupBy: ["host.name"] }, "last_triggered_at = now()");
  await queryRows(`INSERT INTO alert_rule_groups (rule_id, group_hash, labels, value, since) VALUES ($1, 'a', '{}', '1', $2), ($1, 'b', '{}', '1', $3)`, [
    ruleId,
    new Date(NOW - 2 * HOUR),
    new Date(NOW - 7 * HOUR),
  ]);
  const found = (await readProblems(await context())).find((problem) => problem.key === `rule:${ruleId}`)!;
  assert.equal(found.firstSeenAt.getTime(), NOW - 7 * HOUR);
});

live("after a merge: still there, gone, or nothing sent", async (t) => {
  t.after(clearAlerts);
  const { readProblems, stillHappening } = await problems();
  const ctx = await context();
  const all = await readProblems(ctx);
  const key = (service: string, environment = "production") => all.find((problem) => problem.service === service && problem.environment === environment)!.key;
  const look = (key: string, ago: number) => stillHappening(ctx, key, NOW - ago);

  assert.deepEqual(await look(key("shop"), HOUR), { problem: true, traffic: true });
  assert.deepEqual(await look(key("ledger"), 2 * MINUTE), { problem: false, traffic: false });
  // Another error of the same service is traffic.
  await insert([span({ ago: MINUTE, status: "ok", service: "ledger" })]);
  assert.deepEqual(await look(key("ledger"), 2 * MINUTE), { problem: false, traffic: true });
  // In another environment it is not.
  await insert([span({ ago: MINUTE, status: "ok", service: "mailer", environment: "staging" })]);
  assert.deepEqual(await look(key("mailer"), 2 * MINUTE), { problem: false, traffic: false });
  for (const unknown of ["something else", "error:zz:[]", "error:0123456789abcdef:{"]) assert.equal(await look(unknown, HOUR), null, unknown);

  const firing = await rule("fires", trace("calm"));
  const resolved = await rule("resolved", trace("calm"), "state = 'ok'");
  const off = await rule("off", trace("calm"), "enabled = false, state = 'ok'");
  assert.deepEqual(await look(`rule:${firing}`, HOUR), { problem: true, traffic: true });
  assert.deepEqual(await look(`rule:${resolved}`, HOUR), { problem: false, traffic: true });
  assert.deepEqual(await look(`rule:${resolved}`, MINUTE), { problem: false, traffic: false });
  // Turned off or deleted is not the same as "it sent nothing".
  assert.equal(await look(`rule:${off}`, HOUR), null);
  assert.equal(await look("rule:gone", HOUR), null);

  const queue = await rule("a queue", metric({ "queue.name": "mail" }), "state = 'ok'");
  assert.deepEqual(await look(`rule:${queue}`, HOUR), { problem: false, traffic: false });
  await seed.insert({
    table: "metric_points",
    format: "JSONEachRow",
    values: [{ workspace_id: WORKSPACE, name: "queue.depth", type: "gauge", unit: "1", service: "mailer", timestamp: at(NOW - 10 * MINUTE), series_hash: "77", value: 3, attributes: { "queue.name": "mail" }, resource_attributes: {} }],
  });
  assert.deepEqual(await look(`rule:${queue}`, HOUR), { problem: false, traffic: true });
  assert.deepEqual(await look(`rule:${queue}`, 2 * MINUTE), { problem: false, traffic: false });

  // A job of every hour that is still not there has not been mended. Of one that runs once a day nobody knows yet.
  const job = (every: string) => ({ source: "job", job: "backup", service: "cron", every });
  const ran = (ago: number) => `state = 'ok', last_run_at = '${new Date(NOW - ago).toISOString()}'`;
  const stopped = await rule("hourly, stopped", job("1h"));
  const daily = await rule("daily, stopped", job("25h"));
  const again = await rule("daily, ran again", job("25h"), ran(3 * HOUR));
  assert.deepEqual(await look(`rule:${stopped}`, 12 * HOUR), { problem: true, traffic: true });
  assert.deepEqual(await look(`rule:${daily}`, 12 * HOUR), { problem: false, traffic: false });
  assert.deepEqual(await look(`rule:${again}`, 12 * HOUR), { problem: false, traffic: true });
  assert.deepEqual(await look(`rule:${again}`, 2 * HOUR), { problem: false, traffic: false });

  // A target over 30 days stays missed. What counts is whether the traces since then miss it.
  const fails = await slo("fails", { kind: "availability", service: "shop" });
  const slow = await slo("slow", { kind: "latency", service: "calm", thresholdMs: 500 });
  const better = await slo("better", { kind: "latency", service: "calm", thresholdMs: 1000 });
  const everything = await slo("everything", { kind: "availability", service: null });
  assert.deepEqual(await look(`slo:${fails}`, HOUR), { problem: true, traffic: true });
  assert.deepEqual(await look(`slo:${slow}`, HOUR), { problem: true, traffic: true });
  assert.deepEqual(await look(`slo:${better}`, HOUR), { problem: false, traffic: true });
  assert.deepEqual(await look(`slo:${better}`, 2 * MINUTE), { problem: false, traffic: false });
  assert.deepEqual(await look(`slo:${everything}`, HOUR), { problem: true, traffic: true });
  await queryRows(`UPDATE slos SET status = 'healthy' WHERE id = $1`, [fails]);
  assert.deepEqual(await look(`slo:${fails}`, HOUR), { problem: false, traffic: true });
});

live("a noisy environment does not push another one out", async () => {
  const { readProblems } = await problems();
  const noisy = id("noisy");
  const word = (i: number) => String.fromCharCode(103 + (i % 20)) + String.fromCharCode(103 + Math.floor(i / 20));
  await insert([
    ...Array.from({ length: 150 }, (_, i) => span({ workspace: noisy, ago: MINUTE + i, environment: "dev", message: `no ${word(i)}` })),
    span({ workspace: noisy, ago: 3 * HOUR, message: "the one that matters" }),
  ]);
  const found = await readProblems(await context(noisy));
  assert.equal(found.filter((problem) => problem.environment === "dev").length, 100);
  assert.ok(found.some((problem) => problem.title === "the one that matters"));
});

live("one error is found among more than are listed, by its page and after a merge", async () => {
  const { findProblem, readProblems, stillHappening } = await problems();
  const crowded = id("crowded");
  const word = (i: number) => String.fromCharCode(103 + (i % 20)) + String.fromCharCode(103 + Math.floor(i / 20));
  await insert([span({ workspace: crowded, ago: HOUR, message: "the first of all" })]);
  const ctx = await context(crowded);
  const [first] = await readProblems(ctx);
  await insert(Array.from({ length: 120 }, (_, i) => span({ workspace: crowded, ago: MINUTE + i, message: `no ${word(i)}` })));
  assert.equal((await readProblems(ctx)).some((problem) => problem.key === first.key), false);
  assert.equal((await findProblem(ctx, first.key.split(":")[1]))?.key, first.key);
  assert.deepEqual(await stillHappening(ctx, first.key, NOW - 2 * HOUR), { problem: true, traffic: true });
});

live("a missed target counts only while it is still being missed", async (t) => {
  t.after(clearAlerts);
  const { readProblems } = await problems();
  const mended = id("mended");
  const targets = async () => (await readProblems(await context(mended))).filter((problem) => problem.source === "slo").length;
  await queryRows(`INSERT INTO workspaces (id, org_id) VALUES ($1, $2)`, [mended, `org_${mended}`]);
  t.after(() => queryRows(`DELETE FROM workspaces WHERE id = $1`, [mended]));
  const sloId = await slo("over 30 days", { kind: "availability", service: "shop" });
  await queryRows(`UPDATE slos SET workspace_id = $1 WHERE id = $2`, [mended, sloId]);
  // It failed this morning, and the target stays missed for a month.
  await insert(Array.from({ length: 5 }, (_, i) => span({ workspace: mended, ago: 5 * HOUR + i })));
  await insert(Array.from({ length: 5 }, (_, i) => span({ workspace: mended, ago: 10 * MINUTE + i, status: "ok" })));
  assert.equal(await targets(), 0);
  await insert([span({ workspace: mended, ago: 5 * MINUTE })]);
  assert.equal(await targets(), 1);
});
