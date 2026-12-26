import assert from "node:assert/strict";
import test from "node:test";
import { environmentKind } from "@/lib/environments";
import { decide, MOST_WAITING, type Decision, type OpenRequest, type WatchState } from "./decide";
import type { SeenProblem } from "./problems";
import type { Problem } from "./types";

const NOW = Date.UTC(2026, 4, 12, 9, 30);
const MINUTE = 60_000;

interface Given extends Partial<Omit<SeenProblem, "runs">> {
  /** Minutes ago. */
  first?: number;
  last?: number;
  /** Each a run, and by how many nanoseconds the span began after the run did. */
  runs?: [traceId: string, after: number][];
}

/** A new error in production that is worth a request, unless the test says otherwise. */
function problem(key: string, { first = 30, last = 5, runs = [], ...given }: Given = {}): SeenProblem {
  const environment = given.environment ?? "production";
  const traceId = runs[0]?.[0] ?? null;
  return {
    key,
    source: "error",
    title: key,
    service: "shop",
    environment,
    environmentKind: environmentKind(environment),
    occurrences: 5,
    hoursSeen: 1,
    firstSeenAt: new Date(NOW - first * MINUTE),
    lastSeenAt: new Date(NOW - last * MINUTE),
    traceId,
    spanStartedAt: traceId ? new Date(NOW - last * MINUTE) : null,
    isNew: first <= 360,
    runs: runs.map(([id, after]) => ({ traceId: id, startedNs: String(1_000_000 + after).padStart(20, "0") })),
    ...given,
  };
}
const steady: Given = { environment: "staging", occurrences: 12, hoursSeen: 4, first: 700 };
const alert = (key: string, given: Given = {}) => problem(key, { source: "rule", occurrences: 1, last: 0, ...given });

const state = (given: Partial<Omit<WatchState, "quiet">> & { quiet?: string[] } = {}): WatchState => ({
  open: given.open ?? [],
  quiet: new Set(given.quiet),
  waiting: { now: 0, quiet: 0, ...given.waiting },
});
const request = (id: string, keys: string[], service = "shop", environment = "production"): OpenRequest => ({ id, keys, service, environment, isQuiet: true, askedFor: null });

/** What was decided, by keys alone. */
const told = ({ open, join }: Decision) => ({
  open: open.map(({ main, joined, urgency }) => [main.key, joined.map((one) => one.key), urgency]),
  join: join.map(({ requestId, problem: one }) => [requestId, one.key]),
});
const run = (problems: SeenProblem[], given?: Parameters<typeof state>[0]) => told(decide(problems, state(given), NOW));
const nothing = { open: [], join: [] };

test("production: a new error, three times, in the last hour", () => {
  assert.deepEqual(run([problem("a")]), { open: [["a", [], "now"]], join: [] });
  assert.deepEqual(run([problem("a", { occurrences: 3 })]).open.length, 1);
  assert.deepEqual(run([problem("a", { occurrences: 2 })]), nothing);
  assert.deepEqual(run([problem("a", { last: 61 })]), nothing);
  assert.deepEqual(run([problem("a", { last: 60 })]).open.length, 1);
});

test("production: an error that was there before is asked about quietly, when it keeps repeating", () => {
  const old: Given = { first: 1300, occurrences: 5000, hoursSeen: 20 };
  assert.deepEqual(run([problem("a", old)]).open, [["a", [], "quiet"]]);
  for (const less of [{ occurrences: 9 }, { hoursSeen: 2 }, { last: 61 }]) assert.deepEqual(run([problem("a", { ...old, ...less })]), nothing);
  // After a no it stays quiet, and the week after that it is asked about again.
  assert.deepEqual(run([problem("a", old)], { quiet: ["a"] }), nothing);
  // What begins now is about itself, however often the old one was seen, and so is an alert.
  assert.deepEqual(run([problem("a", old), problem("b")]).open, [["b", [], "now"]]);
  assert.deepEqual(run([problem("a", old), alert("rule:1")]).open, [["rule:1", [], "now"]]);
  // It waits for its place.
  assert.deepEqual(run([problem("a", old)], { open: [request("fix_1", ["b"])] }), nothing);
  // Never as an urgent one, so it takes no place from those.
  assert.deepEqual(run([problem("a", old)], { waiting: { now: 10, quiet: 9 } }).open.length, 1);
  assert.deepEqual(run([problem("a", old)], { waiting: { now: 0, quiet: 10 } }), nothing);
});

test("staging and unknown: only what keeps coming back, and never urgent", () => {
  for (const environment of ["staging", "eu-7", ""]) {
    const given = { ...steady, environment };
    assert.deepEqual(run([problem("a", given)]).open, [["a", [], "quiet"]], environment);
    assert.deepEqual(run([problem("a", { ...given, occurrences: 9 })]), nothing);
    assert.deepEqual(run([problem("a", { ...given, hoursSeen: 2 })]), nothing);
    assert.deepEqual(run([problem("a", { ...given, last: 61 })]), nothing);
    // Somebody's critical alert counts where this may be production. In staging it only goes with an error.
    assert.deepEqual(run([alert("rule:1", { environment })]).open, environment === "staging" ? [] : [["rule:1", [], "quiet"]], environment);
    assert.deepEqual(run([alert("rule:1", { environment }), problem("a", given)]).open, [["a", ["rule:1"], "quiet"]], environment);
  }
});

test("development opens nothing, whatever happens there", () => {
  const dev: Given = { environment: "dev", occurrences: 900, hoursSeen: 9 };
  assert.deepEqual(run([problem("a", dev), alert("rule:1", dev), alert("slo:1", { ...dev, source: "slo" })]), nothing);
  // A person asked about something there. What is new beside it goes in.
  const open = [request("fix_1", ["asked"], "shop", "dev")];
  assert.deepEqual(run([problem("asked", dev), problem("b", dev), problem("old", { ...dev, first: 900 })], { open }).join, [
    ["fix_1", "asked"],
    ["fix_1", "b"],
  ]);
});

test("what is urgent stays urgent when it goes into a request that was not", () => {
  const quiet = { open: [request("fix_1", ["chronic"])] };
  const found = [problem("chronic", { first: 1300, occurrences: 400, hoursSeen: 20 }), problem("outage", { occurrences: 900 }), problem("once", { occurrences: 1 }), alert("rule:1")];
  const { open, join } = decide(found, state(quiet), NOW);
  assert.deepEqual(open, []);
  assert.deepEqual(Object.fromEntries(join.map(({ problem: one, raises }) => [one.key, raises])), { chronic: false, outage: true, once: false, "rule:1": false }, "one of them says it for all");
  // Also one that the request has had since it was seen for the first time.
  const known = decide([problem("chronic", { occurrences: 3 })], state(quiet), NOW);
  assert.deepEqual(known.join.map(({ raises }) => raises), [true]);
  const [shop, mail] = [request("fix_1", ["chronic"]), request("fix_2", ["queue"], "mail")];
  const both = decide([problem("a"), problem("b"), problem("c", { service: "mail" }), problem("d", { service: "mail" })], state({ open: [shop, mail] }), NOW);
  assert.deepEqual(both.join.filter(({ raises }) => raises).map(({ requestId }) => requestId), ["fix_1", "fix_2"], "each request once");
  const staging = decide([problem("b", { environment: "staging" })], state({ open: [request("fix_1", ["b"], "shop", "staging")] }), NOW);
  assert.deepEqual(staging.join.map(({ raises }) => raises), [false]);
  const over = (change: Partial<OpenRequest>) => decide([problem("chronic")], state({ open: [{ ...request("fix_1", ["chronic"]), ...change }] }), NOW).join.map(({ raises }) => raises);
  assert.deepEqual(over({ isQuiet: false }), [false], "it was said when that one was opened");
  assert.deepEqual([over({ askedFor: "chronic" }), over({ askedFor: "another" })], [[false], [true]]);
});

test("development is never the reason for, or a part of, a request about production", () => {
  const found = [problem("a", { runs: [["t1", 1]] }), problem("laptop", { environment: "dev", service: "ledger", runs: [["t1", 9]] })];
  assert.deepEqual(run(found), { open: [["a", [], "now"]], join: [] });
});

test("an outage: ten errors of one service are one request", () => {
  const ten = Array.from({ length: 10 }, (_, i) => problem(`e${i}`, { occurrences: i === 7 ? 50 : 4 + (i % 3), runs: [[`t${i}`, 1]] }));
  // One that has happened once only is a part of it. One that was there all week is not.
  const { open } = run([...ten, problem("once", { occurrences: 1 }), problem("chronic", { first: 1300, occurrences: 400 })]);
  assert.equal(open.length, 1);
  assert.equal(open[0][0], "e7");
  assert.deepEqual([...open[0][1]].sort(), ["e0", "e1", "e2", "e3", "e4", "e5", "e6", "e8", "e9", "once"]);
});

test("one failure in several services: the one that began last is the main one", () => {
  const found = [
    problem("gateway", { service: "gateway", occurrences: 90, runs: [["t1", 1]] }),
    problem("shop", { service: "shop", occurrences: 70, runs: [["t1", 2]] }),
    problem("ledger", { service: "ledger", occurrences: 40, runs: [["t1", 3]] }),
  ];
  assert.deepEqual(run(found).open, [["ledger", ["gateway", "shop"], "now"]]);
});

test("one failure on a busy service: the newest runs differ, and one run is the same", () => {
  const found = [
    problem("gateway", { service: "gateway", runs: [["t8", 1], ["zz", 1]] }),
    problem("ledger", { service: "ledger", runs: [["t9", 3], ["zz", 3]] }),
  ];
  assert.deepEqual(run(found).open, [["ledger", ["gateway"], "now"]]);
});

test("a gateway in front of two failures goes with one of them, and does not make them one", () => {
  const found = [
    problem("gateway", { service: "gateway", runs: [["t1", 1], ["t2", 1]] }),
    problem("ledger", { service: "ledger", runs: [["t1", 3]] }),
    problem("mailer", { service: "mailer", runs: [["t2", 3]] }),
  ];
  assert.deepEqual(run(found).open, [
    ["ledger", ["gateway"], "now"],
    ["mailer", [], "now"],
  ]);
});

test("a cause that has always been there is still the cause", () => {
  const found = [
    problem("gateway", { service: "gateway", runs: [["t1", 1]] }),
    problem("ledger", { service: "ledger", first: 1300, runs: [["t1", 3]] }),
  ];
  assert.deepEqual(run(found).open, [["ledger", ["gateway"], "now"]]);
});

test("without the runs, the run and the time that every problem has are enough", () => {
  const plain = (key: string, service: string, startedMs: number) => {
    const rest: Problem & { runs?: unknown } = problem(key, { service, traceId: "t1", spanStartedAt: new Date(startedMs) });
    delete rest.runs;
    return rest as Problem;
  };
  const found = [plain("ledger", "ledger", NOW - 1000), plain("gateway", "gateway", NOW - 1004)];
  assert.deepEqual(told(decide(found, state(), NOW)).open, [["ledger", ["gateway"], "now"]]);
});

test("two that are each the later one in another run are still one", () => {
  const found = [
    problem("a", { service: "one", runs: [["t1", 1], ["t2", 9]], occurrences: 3 }),
    problem("b", { service: "two", runs: [["t1", 9], ["t2", 1]], occurrences: 8 }),
  ];
  assert.deepEqual(run(found).open, [["b", ["a"], "now"]]);
});

test("an alert and the error behind it are one, and the error is the main one", () => {
  assert.deepEqual(run([alert("rule:1"), problem("a")]).open, [["a", ["rule:1"], "now"]]);
  assert.deepEqual(run([alert("rule:1"), alert("slo:1", { source: "slo", first: 90 })]).open, [["slo:1", ["rule:1"], "now"]]);
  // Its cause is in another service: the alert goes there too.
  const found = [alert("rule:1", { service: "gateway" }), problem("gateway", { service: "gateway", runs: [["t1", 1]] }), problem("ledger", { service: "ledger", runs: [["t1", 3]] })];
  assert.deepEqual(run(found).open, [["ledger", ["gateway", "rule:1"], "now"]]);
  // A single new error need not be what the alert is about.
  assert.deepEqual(run([alert("rule:1"), problem("once", { occurrences: 1 })]).open, [["rule:1", ["once"], "now"]]);
  assert.equal(run([alert("rule:1"), problem("a", steady)]).open.length, 2, "another environment is another place");
});

test("an open request takes in what is new in its place, and its own counts move on", () => {
  const open = [request("fix_1", ["a"])];
  const found = [problem("a", { last: 600, first: 900 }), problem("b"), problem("once", { occurrences: 1 }), alert("rule:1"), problem("chronic", { first: 1300 }), problem("elsewhere", { service: "mailer" })];
  assert.deepEqual(run(found, { open }), {
    open: [["elsewhere", [], "now"]],
    join: [
      ["fix_1", "a"],
      ["fix_1", "b"],
      ["fix_1", "once"],
      ["fix_1", "rule:1"],
    ],
  });
});

test("an open request follows its failure into other services", () => {
  const gateway = problem("gateway", { service: "gateway", runs: [["t1", 1]] });
  const ledger = problem("ledger", { service: "ledger", runs: [["t1", 3]] });
  const joins = [
    ["fix_1", "gateway"],
    ["fix_1", "ledger"],
  ];
  // The cause was asked about, and now it shows in the gateway.
  assert.deepEqual(run([gateway, ledger], { open: [request("fix_1", ["ledger"], "ledger")] }), { open: [], join: joins });
  // The gateway was asked about before the cause had arrived.
  assert.deepEqual(run([gateway, ledger], { open: [request("fix_1", ["gateway"], "gateway")] }), { open: [], join: joins });
  // The gateway's error is only beside another one there, which says nothing about this failure.
  const mailer = request("fix_1", ["mailer", "gateway"], "mailer");
  assert.deepEqual(run([gateway, ledger], { open: [mailer] }), { open: [["ledger", [], "now"]], join: [["fix_1", "gateway"]] });
});

test("a cause that is no news opens nothing when the new symptom's place has a request", () => {
  const found = [problem("gateway", { service: "gateway", runs: [["t1", 1]] }), problem("ledger", { service: "ledger", first: 1300, runs: [["t1", 3]] })];
  assert.deepEqual(run(found, { open: [request("fix_1", ["other"], "gateway")] }), { open: [], join: [["fix_1", "gateway"]] });
});

test("quiet: not alone, not beside another, and not under another name", () => {
  assert.deepEqual(run([problem("a")], { quiet: ["a"] }), nothing);
  // It only shares the place: the next one is another failure.
  assert.deepEqual(run([problem("a", { occurrences: 90 }), problem("b"), problem("c")], { quiet: ["a"] }).open, [["b", ["c"], "now"]]);
  assert.deepEqual(run([problem("a"), problem("b")], { quiet: ["b"] }).open, [["a", [], "now"]]);
  // The person said no to the cause, and it still shows in the gateway.
  const gateway = problem("gateway", { service: "gateway", runs: [["t1", 1]] });
  const ledger = problem("ledger", { service: "ledger", runs: [["t1", 3]] });
  assert.deepEqual(run([gateway, ledger, alert("rule:1", { service: "gateway" })], { quiet: ["ledger"] }), nothing);
  assert.deepEqual(run([gateway, ledger], { quiet: ["ledger"], open: [request("fix_1", ["x"], "ledger")] }), nothing);
  // The person said no to the gateway's error. The cause is news.
  assert.deepEqual(run([gateway, ledger], { quiet: ["gateway"] }).open, [["ledger", [], "now"]]);
  assert.deepEqual(run([problem("a"), problem("b")], { quiet: ["b"], open: [request("fix_1", ["a"])] }).join, [["fix_1", "a"]]);
  // A person asked about it after all.
  assert.deepEqual(run([problem("a")], { quiet: ["a"], open: [request("fix_1", ["a"])] }), { open: [], join: [["fix_1", "a"]] });
});

test("the cap: production first, then staging, and the rest waits", () => {
  const many = (name: string, count: number, given: Given) => Array.from({ length: count }, (_, i) => problem(`${name}${i}`, { ...given, service: `${name}${i}` }));
  const found = [...many("u", 3, { ...steady, environment: "", occurrences: 900 }), ...many("s", 6, steady), ...many("p", 7, {})];
  const all = run(found);
  assert.deepEqual(all.open.map(([key]) => String(key).slice(0, 1)).join(""), "ppppppp" + "ssssss" + "uuu");
  const few = run(found, { waiting: { now: 8, quiet: 9 } });
  assert.deepEqual(few.open.map(([key]) => key), ["p0", "p1", "s0"]);
  // However much of staging nobody has answered, production is still asked about.
  assert.deepEqual(run(found, { waiting: { now: 0, quiet: 25 } }).open.map(([key]) => String(key).slice(0, 1)).join(""), "ppppppp");
  const full = run([...found, problem("a")], { waiting: { now: 10, quiet: 10 }, open: [request("fix_1", ["a"])] });
  assert.deepEqual(full, { open: [], join: [["fix_1", "a"]] });
});

test("urgent is what production needs, also when the cause names no environment", () => {
  const found = [problem("shop", { runs: [["t1", 1]] }), problem("ledger", { service: "ledger", environment: "", runs: [["t1", 3]] })];
  assert.deepEqual(run(found).open, [["ledger", ["shop"], "now"]]);
});

/** Small and repeatable: a failure has to come back with the same seed. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("whatever comes in: one request for a place, a key in one request, nothing from development", () => {
  let opened = 0;
  let joined = 0;
  for (let seed = 1; seed <= 4000; seed++) {
    const next = random(seed);
    const pick = <T,>(from: readonly T[]): T => from[Math.floor(next() * from.length)];
    const services = ["gateway", "shop", "ledger", ""];
    const environments = ["production", "staging", "dev", "", "eu-7"];
    const traces = ["t1", "t2", "t3", "t4", "t5"];
    const found = Array.from({ length: Math.floor(next() * 14) }, (_, i) =>
      problem(`k${next() < 0.1 ? 0 : i}`, {
        source: next() < 0.25 ? pick(["rule", "slo"] as const) : "error",
        service: pick(services),
        environment: pick(environments),
        occurrences: pick([1, 3, 12, 40]),
        hoursSeen: pick([1, 3, 9]),
        first: pick([20, 90, 1200]),
        last: pick([1, 5, 200]),
        runs: Array.from({ length: Math.floor(next() * 3) }, () => [pick(traces), Math.floor(next() * 4)] as [string, number]),
      }),
    );
    const open = Array.from({ length: Math.floor(next() * 4) }, (_, i) => request(`fix_${i}`, [`k${Math.floor(next() * 14)}`, `x${i}`], pick(services), pick(environments)));
    const given = state({ open, quiet: found.filter(() => next() < 0.15).map((one) => one.key), waiting: { now: pick([0, 0, 4, 9, 10]), quiet: pick([0, 0, 4, 9, 10]) } });

    const decision = decide(found, given, NOW);
    const why = `seed ${seed}`;
    const place = (one: { environment: string; service: string }) => `${one.environment}|${one.service}`;
    const mains = decision.open.map(({ main }) => main);
    assert.equal(new Set(mains.map(place)).size, mains.length, why);
    assert.ok(!mains.some((main) => open.some((one) => place(one) === place(main))), why);
    const keys = [...decision.open.flatMap(({ main, joined: others }) => [main, ...others]), ...decision.join.map((one) => one.problem)].map((one) => one.key);
    assert.equal(new Set(keys).size, keys.length, why);
    const held = new Set(open.flatMap((one) => one.keys));
    for (const { main, joined: others } of decision.open) {
      for (const one of [main, ...others]) {
        assert.notEqual(one.environmentKind, "development", why);
        assert.ok(!given.quiet.has(one.key) && !held.has(one.key), why);
      }
    }
    for (const urgency of ["now", "quiet"] as const) assert.ok(decision.open.filter((one) => one.urgency === urgency).length + given.waiting[urgency] <= MOST_WAITING, why);
    // What a request has already is always brought up to date, and in no other request.
    for (const one of new Set(found.map((each) => each.key).filter((key) => held.has(key)))) {
      const at = decision.join.filter(({ problem: each }) => each.key === one).map(({ requestId }) => requestId);
      assert.deepEqual(at, [open.find((each) => each.keys.includes(one))!.id], why);
    }

    const shuffled = [...found].map((one) => [next(), one] as const).sort(([a], [b]) => a - b).map(([, one]) => one);
    // Two that have one key are the same problem, so only then can the order tell them apart.
    if (new Set(found.map((one) => one.key)).size === found.length) {
      assert.deepEqual(told(decide(shuffled, { ...given, open: [...open].reverse() }, NOW)), told(decision), why);
    }

    // The next look, with what was just done, does nothing new.
    const after = [
      ...open.map((one) => ({ ...one, keys: [...one.keys, ...decision.join.filter(({ requestId }) => requestId === one.id).map((each) => each.problem.key)] })),
      ...decision.open.map(({ main, joined: others }, i) => ({ ...request(`new_${i}`, [main, ...others].map((one) => one.key)), service: main.service, environment: main.environment })),
    ];
    const again = decide(found, { ...given, open: after, waiting: { now: 0, quiet: 0 } }, NOW);
    const isFull = (["now", "quiet"] as const).some((urgency) => decision.open.filter((one) => one.urgency === urgency).length + given.waiting[urgency] === MOST_WAITING);
    if (!isFull) assert.deepEqual(told(again).open, [], why);
    opened += decision.open.length;
    joined += decision.join.length;
  }
  // The inputs have to reach both, or the test shows nothing.
  assert.ok(opened > 3000 && joined > 3000, `${opened} opened, ${joined} joined`);
});
