import assert from "node:assert/strict";
import test from "node:test";
import { evidenceText } from "@/lib/fix-text";
import type { Span, Trace } from "@/lib/types";
import { gatherEvidence, repositoryOf } from "./evidence";
import type { FixContext } from "./problems";
import type { Problem } from "./types";

const NOW = Date.UTC(2026, 4, 12, 9, 30);
const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const LONG = 200_000;

const problem: Problem = {
  key: `error:00aa11bb22cc33dd:${JSON.stringify(["production", "shop"])}`,
  source: "error",
  title: "no stock for <num>",
  service: "shop",
  environment: "production",
  environmentKind: "production",
  occurrences: 41,
  hoursSeen: 2,
  firstSeenAt: new Date(NOW - 90 * 60_000),
  lastSeenAt: new Date(NOW - 60_000),
  traceId: TRACE,
  spanStartedAt: new Date(NOW - 60_000),
  isNew: true,
};

const trace = (text: string): Trace => ({
  id: TRACE,
  rootName: `/pay ${text}`,
  method: "POST",
  service: "shop",
  startedAt: new Date(NOW - 60_000).toISOString(),
  durationMs: 4_940,
  status: "error",
  spanCount: 300,
  totalTokens: 0,
  costUsd: 0,
  services: ["shop"],
  models: [],
  spans: Array.from({ length: 300 }, (_, i) => ({
    id: `s${i}`,
    traceId: TRACE,
    parentId: i ? "s0" : null,
    name: `step ${text}`,
    layer: "api" as const,
    service: "shop",
    startMs: i,
    durationMs: 1,
    status: "error" as const,
    statusMessage: text,
    attrs: { "app.note": text, "http.route": text },
  })),
  logs: [{ id: "l", traceId: TRACE, atMs: 1, severity: "error", body: text, namespace: "", pod: "", container: "app" }],
});

/** Every read answers with as much as it may, and `fails` says which do not answer at all. */
/** How much text the runs hold, which is asked before they are read. */
const asksForSizes = (sql: string) => sql.endsWith("GROUP BY trace_id");

function context(text: string, fails: RegExp = /^$/, modelTexts: object[] = []): FixContext {
  const answer = (what: string, rows: object[]) => {
    if (fails.test(what)) throw new Error(`no ${what}`);
    return rows;
  };
  const queryRows = async (sql: string) => {
    if (sql.includes("all_runs")) return answer("runs", Array.from({ length: 5 }, (_, i) => ({ trace_id: i ? `${i}`.repeat(32) : TRACE, all_runs: 38, span_name: `POST /pay ${text}`, message: text })));
    if (sql.includes("severity_rank")) return answer("logs", Array.from({ length: 40 }, (_, i) => ({ at_ms: NOW - 60_000 - i, trace_id: TRACE, severity_rank: 3, service: `shop${text}`, body: `${i} ${text}` })));
    if (asksForSizes(sql)) return answer("sizes", []);
    return answer("model texts", modelTexts);
  };
  const query = async (sql: string) =>
    sql.includes("external_id")
      ? answer("repository", [{ external_id: "github:acme/shop:run:7:1", link_href: null }])
      : answer("changes", Array.from({ length: 15 }, () => ({ at: new Date(NOW - 100 * 60_000), title: `Deployed ${text}`, who: `Ann${text}`, ref: text, link_href: "https://example.com/1" })));
  return {
    workspaceId: "ws",
    ch: { queryRows } as unknown as FixContext["ch"],
    query: query as unknown as FixContext["query"],
    data: { getTrace: async (id: string) => (fails.test("trace") ? Promise.reject(new Error("no trace")) : { ...trace(text), id }) } as unknown as FixContext["data"],
    nowMs: NOW,
  };
}

test("all of it, however much there is, stays under its limit", { timeout: 60_000 }, async () => {
  for (const text of ["x".repeat(LONG), "Ünï 😀 ".repeat(LONG / 7), 'a="b", '.repeat(LONG / 7), "\u0000\ud800\n".repeat(LONG / 3)]) {
    const joined = Array.from({ length: 49 }, () => ({ ...problem, title: text, service: text }));
    const { evidence } = await gatherEvidence(context(text), problem, joined);
    const all = JSON.stringify(evidence);
    assert.ok(evidenceText(evidence).length < 65_000, `${evidenceText(evidence).length} characters`);
    assert.equal(evidence.runs.length, 3);
    assert.equal(evidence.changes.length, 15);
    assert.ok(all.isWellFormed() && !all.includes("\\u0000") && !all.includes("\\ud800"));
  }
});

test("the facts, in words", async () => {
  const { evidence, suggestedRepository } = await gatherEvidence(context("no stock for 7"), problem, [{ ...problem, title: "checkout failed", service: "gateway" }]);
  assert.deepEqual(evidence.facts, [
    { label: "Message", value: "no stock for 7" },
    { label: "Where it shows", value: "POST /pay no stock for 7" },
    { label: "Seen", value: "41 times in the last 24 hours, in 2 different hours" },
    { label: "Runs affected", value: "38" },
    { label: "First seen", value: "2026-05-12 08:00 UTC" },
    { label: "Last seen", value: "2026-05-12 09:29 UTC" },
    { label: "Service", value: "shop" },
    { label: "Environment", value: "production" },
    { label: "Also seen", value: "checkout failed, in gateway" },
  ]);
  assert.equal(evidence.runs[0].title, "POST /pay no stock for 7, 4.9 s, failed");
  assert.equal(suggestedRepository, "acme/shop");
  assert.deepEqual(evidence.missing, []);
  const old = await gatherEvidence(context("x"), { ...problem, isNew: false }, []);
  assert.match(old.evidence.facts.find(({ label }) => label === "First seen")!.value, /maybe before that/);
});

test("a read that fails costs its own part, and says so", async (t) => {
  t.mock.method(console, "error", () => {});
  const parts = [
    ["runs", (e) => e.runs.length === 1 && e.logs.length === 40 && e.changes.length === 15, /in which other runs/],
    ["trace", (e) => e.runs.length === 0 && e.logs.length === 40 && e.changes.length === 15, /one of the runs/],
    ["logs", (e) => e.runs.length === 3 && e.logs.length === 0 && e.changes.length === 15, /the log lines/],
    // What cannot be compared is not shown.
    ["model texts", (e) => e.runs.length === 3 && e.logs.length === 0 && e.changes.length === 15, /The log lines and the messages of runs with a model call were left out/],
    ["changes", (e) => e.runs.length === 3 && e.logs.length === 40 && e.changes.length === 0, /what changed/],
    ["repository", (e) => e.runs.length === 3 && e.logs.length === 40 && e.changes.length === 15, /which repository/],
  ] satisfies [string, (evidence: Awaited<ReturnType<typeof gatherEvidence>>["evidence"]) => boolean, RegExp][];
  for (const [what, isLeft, sentence] of parts) {
    const { evidence, suggestedRepository } = await gatherEvidence(context("no stock", new RegExp(`^${what}$`)), problem, []);
    assert.ok(isLeft(evidence), what);
    assert.equal(evidence.missing.length, 1, `${what}: ${evidence.missing}`);
    assert.match(evidence.missing[0], sentence);
    assert.equal(suggestedRepository, what === "repository" ? null : "acme/shop");
  }
  const nothing = await gatherEvidence(context("x", /./), problem, []);
  assert.equal(nothing.evidence.missing.length, 6);
  assert.ok(nothing.evidence.facts.length > 0);
});

test("log lines are left out when more was said to a model than could be compared", async () => {
  const row = (prompt: string, isCut = 0) => ({ prompt, completion: "", is_cut: isCut });
  const lines = async (modelTexts: object[]) => {
    const { evidence } = await gatherEvidence(context("no stock", /^$/, modelTexts), problem, []);
    const isSaid = evidence.missing.some((sentence) => /The log lines and the messages .* were left out/.test(sentence));
    assert.equal(evidence.runs.length, 3);
    // A run's own text has log lines too.
    assert.ok(evidence.runs.every(({ text }) => /\nlogs \(0\)/.test(text) === isSaid), evidence.runs[0].text.slice(-300));
    return [evidence.logs.length, isSaid];
  };
  const numbers = (from: number) => Array.from({ length: 60_000 }, (_, i) => `n${from + i}`).join(" ");
  assert.deepEqual(await lines([row(numbers(0)), row(numbers(0)), row(numbers(0))]), [40, false]);
  assert.deepEqual(await lines([row(numbers(0)), row(numbers(1e6)), row(numbers(2e6)), row(numbers(3e6))]), [0, true]);
  assert.deepEqual(await lines([row("hello"), row("", 1)]), [0, true]);
});

/** Words that were said to a model or by it, and an error that repeats them. */
const ANSWER = "My name is Jane Roe, I live at 12 Elm Street and my diagnosis is severe asthma since March";
const QUOTES = `Could not parse the answer: ${ANSWER}`;
const one = (id: string, more: Partial<Span> = {}): Span => ({
  id, traceId: TRACE, parentId: null, name: "parse answer", layer: "api", service: "shop", startMs: 0, durationMs: 1, status: "error",
  statusMessage: QUOTES, attrs: { "exception.type": "ValueError", "exception.message": QUOTES, "http.status_code": 500 }, ...more,
});
const call = (prompt: string, completion: string) =>
  one("llm", { name: "chat", layer: "llm", status: "ok", statusMessage: undefined, attrs: {}, llm: { model: "m", provider: "p", inputTokens: 1, outputTokens: 1, costUsd: 0, prompt, completion } as Span["llm"] });
/** Runs by their id, what the store answers about what was said in each of them, and an error whose message is `QUOTES`. */
const world = (runs: Record<string, Span[]>, said: Record<string, string> | null, first = TRACE): FixContext => {
  const queryRows = async (sql: string, params: { trace_ids?: string[] }) => {
    if (sql.includes("all_runs")) return [{ trace_id: first, all_runs: 1, span_name: "parse answer", message: QUOTES }];
    if (sql.includes("severity_rank")) return [{ at_ms: NOW - 60_000, trace_id: first, severity_rank: 3, service: "shop", body: QUOTES }];
    if (asksForSizes(sql)) return [];
    if (said === null) throw new Error("no answer");
    return sql.includes(".logs") ? [] : (params.trace_ids ?? []).flatMap((id) => (id in said ? [{ prompt: "", completion: said[id], is_cut: 0 }] : []));
  };
  const getTrace = async (id: string) => ({ ...trace("x"), rootName: "/chat", id, spans: runs[id] ?? [], logs: [{ id: "l", traceId: id, atMs: 1, severity: "error", body: QUOTES, namespace: "", pod: "", container: "app" }] });
  return { ...context("x"), ch: { queryRows } as unknown as FixContext["ch"], data: { getTrace } as unknown as FixContext["data"], query: (async () => []) as FixContext["query"] };
};
const quotes = ({ evidence, title }: Awaited<ReturnType<typeof gatherEvidence>>) => /Jane Roe|Elm Street|asthma/.test(evidenceText(evidence) + title);

test("when not all that was said could be compared, no message or attribute is trusted either", async (t) => {
  t.mock.method(console, "error", () => {});
  const numbers = (from: number) => Array.from({ length: 60_000 }, (_, i) => `n${from + i}`).join(" ");
  const tooMuch = [call(numbers(0), ""), call(numbers(1e6), ""), call(numbers(2e6), ""), call("", ANSWER)];
  for (const said of [{}, null]) {
    const found = await gatherEvidence(world({ [TRACE]: [...tooMuch, one("e")] }, said), problem, []);
    assert.ok(!quotes(found), JSON.stringify(found));
    assert.equal(found.title, "An error in parse answer");
    assert.match(found.evidence.runs[0].text, /exception\.type=ValueError.*http\.status_code=500|http\.status_code=500.*exception\.type=ValueError/, "names and numbers stay");
    assert.ok(found.evidence.missing.some((sentence) => /messages of runs with a model call were left out/.test(sentence)));
  }
  // The store does not answer. A run without a model call has nothing to repeat, and one with a call may.
  const plain = await gatherEvidence(world({ [TRACE]: [one("e")] }, null), problem, []);
  assert.equal(plain.evidence.facts[0].value, QUOTES);
  assert.ok(plain.evidence.runs[0].text.includes("exception.message=Could not parse"));
  assert.equal(plain.evidence.logs.length, 0);
  const calls = await gatherEvidence(world({ [TRACE]: [call("", ""), one("e")] }, null), problem, []);
  assert.ok(!quotes(calls));
});

test("the problems beside it are compared with what was said in their own runs", async () => {
  const other = "b".repeat(32);
  const beside = { ...problem, key: "error:ff", title: QUOTES, traceId: other };
  const context = world({ [TRACE]: [one("e", { statusMessage: "no stock", attrs: {} })] }, { [other]: ANSWER });
  const found = await gatherEvidence(context, { ...problem, title: "no stock" }, [beside]);
  assert.deepEqual(found.evidence.facts.filter(({ label }) => label === "Also seen"), [{ label: "Also seen", value: "Could not parse the answer: [left out: text of a model call]" }]);
  // An alert lists the errors of its service in the same way: `evidence.integration.test.ts` reads those from a store.
});

test("a message that a library sends as a log line of its own is not shown, and an error that repeats it is recognised", async () => {
  const lines = [`{"content":"${"Where is my parcel? ".repeat(300)}","role":"user"}`, JSON.stringify({ finish_reason: "stop", index: 0, message: { content: ANSWER } })];
  const context = world({ [TRACE]: [one("e")] }, {});
  const getTrace = async (id: string) => ({ ...(await context.data.getTrace(id))!, logs: lines.map((body, i) => ({ id: `l${i}`, traceId: id, atMs: 1, severity: "info" as const, body, namespace: "", pod: "", container: "app" })) });
  const found = await gatherEvidence({ ...context, data: { getTrace } as unknown as FixContext["data"] }, problem, []);
  assert.ok(!quotes(found), evidenceText(found.evidence));
  assert.doesNotMatch(evidenceText(found.evidence), /parcel/);
  assert.match(found.evidence.runs[0].text, /exception\.message=Could not parse the answer: \[left out/);
  assert.ok(found.evidence.missing.includes("What was said to and by a model in these runs was left out."));
});

test("words of a model with many numbers in them are recognised too, wherever a title shows them", async (t) => {
  t.mock.method(console, "error", () => {});
  const answer = "Jane Roe, 44, HIV positive since 2019, takes 3 pills at 8 and 20, last test 12 May";
  const message = `Could not parse: ${answer}`;
  const title = message.replace(/\d+/g, "<num>");
  const other = "c".repeat(32);
  const isShown = ({ evidence, title: main }: Awaited<ReturnType<typeof gatherEvidence>>) => /positive|pills|last test/.test(evidenceText(evidence) + main);
  const all = world({ [TRACE]: [one("e", { statusMessage: "no stock", attrs: {} })] }, { [other]: answer, [TRACE]: answer });
  const reading = (runs: () => object[]): FixContext => {
    const queryRows = async (sql: string, params?: Record<string, unknown>) => (sql.includes("all_runs") ? runs() : all.ch.queryRows(sql, params));
    return { ...all, ch: { queryRows } as unknown as FixContext["ch"] };
  };
  const base = reading(() => [{ trace_id: TRACE, all_runs: 1, span_name: "parse answer", message: "no stock" }]);
  const beside = await gatherEvidence(base, { ...problem, title: "no stock", message: "no stock" }, [{ ...problem, key: "error:ff", title, message, traceId: other }]);
  assert.ok(!isShown(beside), evidenceText(beside.evidence));
  // The runs could not be read, so the message is known from the problem alone.
  const unread = reading(() => {
    throw new Error("too slow");
  });
  const main = await gatherEvidence(unread, { ...problem, title, message }, []);
  assert.ok(!isShown(main), main.title);
  assert.match(main.title, /^Could not parse: \[left out/);
  const plain = await gatherEvidence(base, { ...problem, title: "no stock for <num>", message: "no stock for 7" }, []);
  assert.equal(plain.title, "no stock for <num>", "what no model said keeps its title");
});

test("many log lines leave room for the steps of every run", async () => {
  const [second, third] = ["1".repeat(32), "2".repeat(32)];
  const steps = Array.from({ length: 12 }, (_, i) => one(`s${i}`, { name: `step number ${i}`, statusMessage: "no stock", attrs: {} }));
  const base = world({}, {});
  const logs = Array.from({ length: 400 }, (_, i) => ({ id: `l${i}`, traceId: TRACE, atMs: i, severity: "error" as const, body: `line ${i} ${"and more of it ".repeat(40)}`, namespace: "", pod: "", container: "app" }));
  const getTrace = async (id: string) => ({ ...trace("x"), rootName: "/chat", id, spans: steps, logs });
  const queryRows = async (sql: string) => (sql.includes("all_runs") ? [TRACE, second, third].map((id) => ({ trace_id: id, all_runs: 3, span_name: "s", message: "no stock" })) : []);
  const { evidence } = await gatherEvidence({ ...base, ch: { queryRows } as unknown as FixContext["ch"], data: { getTrace } as unknown as FixContext["data"] }, problem, []);
  assert.equal(evidence.runs.length, 3);
  for (const { text } of evidence.runs) {
    for (let i = 0; i < 12; i += 1) assert.ok(text.includes(`step number ${i} `), `${i} of ${text.length}`);
    assert.match(text, /logs \(\d+ of 400, \d+ left out/);
    assert.ok(!text.endsWith("…") || text.trimEnd().split("\n").at(-1)!.length > 200, "the last line is whole");
  }
});

test("a run with far too much text takes no longer than another, and says that something is left out", { timeout: 60_000 }, async () => {
  const words = "token: ".repeat(900);
  const attrs = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`k${i}`, words]));
  const noisy = Array.from({ length: 199 }, (_, i) => one(`ok${i}`, { status: "ok", statusMessage: undefined, name: "noise", attrs: attrs(30) }));
  const failed = one("failed", { statusMessage: "the database is gone", name: "the last one", attrs: { cause: "disk full", ...attrs(100) } });
  const lines = Array.from({ length: 50_000 }, (_, i) => ({ id: `l${i}`, traceId: TRACE, atMs: i, severity: i === 25_000 ? ("error" as const) : ("info" as const), body: `${i} ${words}`, namespace: "", pod: "p", container: "c" }));
  const base = world({ [TRACE]: [...noisy, failed] }, {});
  const getTrace = async () => ({ ...trace("x"), rootName: "/chat", spans: [...noisy, failed], logs: lines });
  const read = async (ctx: FixContext) => {
    let [longest, last] = [0, performance.now()];
    const timer = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 1);
    const { evidence } = await gatherEvidence(ctx, problem, []);
    longest = Math.max(longest, performance.now() - last);
    clearInterval(timer);
    // A third of a second on this kind of machine. Without a limit it was more than ten.
    assert.ok(longest < 3_000, `${longest} ms`);
    return evidence.runs[0].text;
  };
  const text = await read({ ...base, data: { getTrace } as unknown as FixContext["data"] });
  for (const shown of ["the last one", "the database is gone", "cause=disk full", "more attributes, because this run holds too much text", "25000 "]) assert.ok(text.includes(shown), shown);
  // Very many empty ones are as much work.
  const empty = Object.fromEntries(Array.from({ length: 2_000 }, (_, i) => [`_${i.toString(36)}`, ""]));
  const small = await read(world({ [TRACE]: Array.from({ length: 200 }, (_, i) => one(`s${i}`, { attrs: empty })) }, {}));
  assert.ok(small.includes("more attributes, because this run holds too much text"));
});

test("of a long stack trace both ends are read, and neither shows a password", async () => {
  const frames = Array.from({ length: 90 }, (_, i) => `  File "/app/lib/step_${i}.py", line ${i}, in run\n    return next(request)`).join("\n");
  const secret = "hunter2-not-for-you";
  const stack = `Traceback (most recent call last):\n  password="${secret}"\n${frames}\n  File "/app/pay.py", line 12, in pay\n    connect(password="${secret}")\nTypeError: no price`;
  assert.ok(stack.length > 6_000 && stack.length < 16_000);
  const { text } = (await gatherEvidence(world({ [TRACE]: [one("e", { statusMessage: "no price", attrs: { "exception.stacktrace": stack } })] }, {}), problem, [])).evidence.runs[0];
  assert.match(text, /Traceback \(most recent call last\)/);
  assert.match(text, /pay\.py", line 12, in pay/);
  assert.match(text, /TypeError: no price/);
  assert.ok(!text.includes(secret));
  assert.ok(!text.includes("step_45.py"), "the middle is left out");
});

test("a repository is suggested only when the deploy really names one", () => {
  const cases: [external: string | null, href: string | null, repository: string | null][] = [
    ["github:acme/shop:run:9120:1", null, "acme/shop"],
    ["github:Acme-Inc/shop.api_v2:run:9120:1", "https://github.com/other/one", "Acme-Inc/shop.api_v2"],
    [null, "https://github.com/acme/shop", "acme/shop"],
    [null, "https://github.com/acme/shop/", "acme/shop"],
    [null, "https://github.com/acme/shop.git", "acme/shop"],
    [null, "https://github.com/acme/shop/actions/runs/9120", "acme/shop"],
    ["deploy-7", "https://github.com/acme/shop/commit/a1b2c3d", "acme/shop"],
    ["github:acme/shop", null, null],
    ["github:acme/shop:run:", null, null],
    ["github:acme:run:1", null, null],
    ["github:acme/..:run:1", null, null],
    ["github:acme/shop/../../x:run:1", null, null],
    ["github:-acme/shop:run:1", null, null],
    ["github:acme/shop name:run:1", null, null],
    ["x github:acme/shop:run:1", null, null],
    ["gitlab:acme/shop:run:1", null, null],
    [null, "https://github.com/acme", null],
    [null, "https://github.com/orgs/acme/projects/1", null],
    [null, "https://github.com/settings/tokens", null],
    [null, "https://github.com/acme/shop@evil", null],
    [null, "https://github.com.evil.example/acme/shop", null],
    [null, "https://evil.example/https://github.com/acme/shop", null],
    [null, "http://github.com/acme/shop", null],
    [null, "javascript:https://github.com/acme/shop", null],
    [null, null, null],
  ];
  for (const [external, href, repository] of cases) assert.equal(repositoryOf(external, href), repository, `${external} ${href}`);
});
