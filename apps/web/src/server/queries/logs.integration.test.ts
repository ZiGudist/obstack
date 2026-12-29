import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { forWorkspace } from "@/server/clickhouse";
// The mock pod list this surface used to offer in BOTH modes (D51(d)). Imported
// here, in a server-side test, purely so the "no mock pod ever reaches a live
// option list" probe names the real list instead of a copied literal.
import { podOptions } from "@/mock/logstream";
import { forStore } from "@/server/telemetry-store";
import { seed } from "@/server/testing/telemetry";

// run with: docker compose -f deploy/compose/docker-compose.yml up -d --wait clickhouse ingest
// then:     npm test --workspace apps/web
// (down -v first for a clean volume — see deploy/compose/README.md)
//
// The live half of `/app/logs` (T3, D44 sub-ruling / D48 / D50 / D51): the
// severity / pod / on-trace / free-text / time-range filters as real SQL, the
// D42 content-carrier exclusion, the pod option list drawn from the data, and
// the cap+1 truncation fact. A pure unit test cannot exercise any of it — the
// WHERE clause is the product here. The mock half lives in `../data.test.ts`;
// the parity subtest at the bottom pins the two to the same verdicts.
//
// Skips only when no ClickHouse answers, and `web.yml`'s D36 skip trap fails
// the job on an unexpected skip, so this file executes on every PR.

/**
 * Two workspaces of this run's own — the seeding user has no mutation grant, so
 * nothing here can be cleaned up afterwards (traces.integration.test.ts
 * precedent). Every read names one of them explicitly through `forWorkspace`;
 * there is no environment default left to inherit (D96/D113), and `WORKSPACE_B`
 * is the second tenant the disjointness probe at the bottom needs.
 */
const WORKSPACE_ID = `ws_it_${randomBytes(4).toString("hex")}`;
const WORKSPACE_B = `ws_itb_${randomBytes(4).toString("hex")}`;

// `@/server/data` resolves OBSTACK_DATA_MODE at module load (S2.4 L4: an
// import-time-ordering API, stated as such), so the mode is set before the
// dynamic imports inside the tests below.
process.env.OBSTACK_DATA_MODE = "live";

const NS_PER_SECOND = BigInt(1_000_000_000);
const NS_PER_MS = BigInt(1_000_000);

/** DateTime64(9,'UTC') wants `'YYYY-MM-DD HH:MM:SS.nnnnnnnnn'`. */
function chTimestamp(epochNs: bigint): string {
  const seconds = epochNs / NS_PER_SECOND;
  const nanos = epochNs % NS_PER_SECOND;
  const isoSeconds = new Date(Number(seconds) * 1000).toISOString().slice(0, 19).replace("T", " ");
  return `${isoSeconds}.${nanos.toString().padStart(9, "0")}`;
}

function logRow(overrides: {
  timestamp: string;
  body: string;
  k8s_pod: string;
  workspace_id?: string;
  service?: string;
  k8s_namespace?: string;
  k8s_container?: string;
  attributes?: Record<string, string>;
  resource_attributes?: Record<string, string>;
  trace_id?: string;
  span_id?: string;
  severity_number?: number;
  severity_text?: string;
  prompt?: string;
  completion?: string;
}) {
  return {
    workspace_id: WORKSPACE_ID,
    trace_id: "",
    span_id: "",
    severity_number: 9,
    severity_text: "INFO",
    service: "demo-agent-it",
    k8s_namespace: "it-ns",
    k8s_container: "app",
    prompt: "",
    completion: "",
    attributes: {},
    resource_attributes: {},
    ...overrides,
  };
}

test("logs search (D48/D51) against a seeded ClickHouse", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);

  const { LOG_SEARCH_CAP, queryLogSearch } = await import("./logs");
  const ch = forWorkspace(WORKSPACE_ID);
  const { mockLogMatches } = await import("@/server/data");

  const suffix = randomBytes(6).toString("hex");
  const HOUR_MS = 3_600_000;
  const nowMs = Date.now();
  const at = (msAgo: number) => chTimestamp(BigInt(nowMs - msAgo) * NS_PER_MS);

  // Every probe row carries TOKEN in its body, so `q: TOKEN` scopes a probe to
  // exactly this set and a control row re-appearing means the clause under test
  // was dropped.
  const TOKEN = `logprobe${suffix}`;
  const ONLYBODY = `zqonlybody${suffix}`; // one row's body, nowhere else
  const PODTOKEN = `zqpodname${suffix}`; // a POD NAME only — never a body
  const CARRIERTOK = `zqcarrier${suffix}`; // a carrier row's prompt only
  const PROMPTTOK = `zqprompt${suffix}`; // a RENDERED row's prompt only
  const COMPLTOK = `zqcompletion${suffix}`; // a RENDERED row's completion only
  const ACCENT_SEEDED = `CAFÉ-${suffix}`; // D56: the same word, case-differing
  const ACCENT_QUERY = `café-${suffix}`; //      on its non-ASCII letter

  const POD = `it-logpod-${suffix}`;
  const OTHER_POD = `it-otherpod-${suffix}`;
  const PODNAME_POD = `it-pod-${PODTOKEN}`;
  const CARRIER_POD = `it-carrieronly-${suffix}`;
  const OLD_POD = `it-oldpod-${suffix}`;
  const CAP_POD = `it-cappod-${suffix}`;
  const EXACT_POD = `it-exactpod-${suffix}`;
  const HOST = `it-host-${suffix}`;
  const TRACE_ID = `it_logtrace_${suffix}`;
  const SERVICE = "demo-agent-it"; // `logRow`'s own
  const OTHER_SERVICE = `it-othersvc-${suffix}`;
  const CARRIER_SERVICE = `it-carriersvc-${suffix}`;
  const OLD_SERVICE = `it-oldsvc-${suffix}`;

  // Distinct timestamps, newest first in this literal order, so the baseline
  // assertion is an ORDER assertion too.
  const bodyA = `baseline ${TOKEN} alpha ${ONLYBODY}`;
  const bodyB = `baseline ${TOKEN} beta`;
  const bodyC = `baseline ${TOKEN} gamma`;
  const bodyD = `baseline ${TOKEN} delta`;
  const bodyE = `baseline ${TOKEN} epsilon`;
  const bodyG = `baseline ${TOKEN} zeta`;
  const bodyH = `baseline ${TOKEN} eta ${ACCENT_SEEDED}`;
  const bodyI = `baseline ${TOKEN} theta`;
  const bodyJ = `baseline ${TOKEN} iota`;
  const bodyK = `baseline ${TOKEN} kappa`;
  const bodyL = `baseline ${TOKEN} lambda`;

  await seed.insert({
    table: "logs",
    format: "JSONEachRow",
    values: [
      logRow({ timestamp: at(1_000), body: bodyA, k8s_pod: POD }),
      logRow({ timestamp: at(2_000), body: bodyB, k8s_pod: OTHER_POD, service: OTHER_SERVICE }),
      logRow({ timestamp: at(3_000), body: bodyC, k8s_pod: POD, severity_number: 17, severity_text: "ERROR" }),
      logRow({ timestamp: at(4_000), body: bodyD, k8s_pod: POD, trace_id: TRACE_ID }),
      // outside the 6h default window — the time-range filter's control row
      logRow({ timestamp: at(7 * HOUR_MS), body: bodyE, k8s_pod: POD }),
      // D42 content carrier: non-empty prompt, EMPTY body. Must not render, must
      // not be counted, must not match — and its pod must not be offered.
      logRow({ timestamp: at(5_000), body: "", k8s_pod: CARRIER_POD, service: CARRIER_SERVICE, prompt: `carrier ${TOKEN} ${CARRIERTOK}` }),
      // severity by TEXT only: ingest never invents a number (mapping/logs.go),
      // so this is the shape the SQL's severity_text arm exists for.
      logRow({ timestamp: at(6_000), body: bodyG, k8s_pod: POD, severity_number: 0, severity_text: "ERROR" }),
      logRow({ timestamp: at(7_000), body: bodyH, k8s_pod: POD }),
      // the token lives in this row's POD NAME, never in a body
      logRow({ timestamp: at(8_000), body: bodyI, k8s_pod: PODNAME_POD }),
      // pod-less, the shape every non-k8s sender produces: renders, but an empty
      // pod is not an option
      logRow({ timestamp: at(9_000), body: bodyJ, k8s_pod: "", service: OTHER_SERVICE, resource_attributes: { "host.name": HOST } }),
      logRow({ timestamp: at(10_000), body: bodyK, k8s_pod: POD, severity_number: 5, severity_text: "DEBUG" }),
      // NOT a carrier: a real log line that ALSO carries GenAI content. Ingest
      // fills `body` from the record and `prompt`/`completion` from the GenAI
      // attributes independently (`mapping/logs.go:66,73-74`), so this shape is
      // reachable through the product. It RENDERS — and D51(e) still says free
      // text on this surface reads `body` only, which the carrier row cannot
      // prove (the carrier rule removes it whatever the reach is).
      logRow({
        timestamp: at(11_000),
        body: bodyL,
        k8s_pod: POD,
        prompt: `genai in ${PROMPTTOK}`,
        completion: `genai out ${COMPLTOK}`,
      }),
      // Only this pod's rows sit outside the default window, so it is the pod
      // option list's time-bound control row.
      logRow({ timestamp: at(7 * HOUR_MS + 60_000), body: `stale ${suffix}`, k8s_pod: OLD_POD, service: OLD_SERVICE }),
      // cap fixtures: one pod with exactly the cap, one with cap+1
      ...Array.from({ length: LOG_SEARCH_CAP }, (_, i) =>
        logRow({ timestamp: at(20_000 + i), body: `exact ${suffix} ${i}`, k8s_pod: EXACT_POD }),
      ),
      ...Array.from({ length: LOG_SEARCH_CAP + 1 }, (_, i) =>
        logRow({ timestamp: at(20_000 + i), body: `capped ${suffix} ${i}`, k8s_pod: CAP_POD }),
      ),
    ],
  });

  const bodies = async (filter: Parameters<typeof queryLogSearch>[1]) =>
    (await queryLogSearch(ch, filter)).logs.map((l) => l.body);

  await t.test("baseline: the window renders newest-first, carriers and out-of-window rows absent", async () => {
    assert.deepEqual(await bodies({ q: TOKEN }), [
      bodyA,
      bodyB,
      bodyC,
      bodyD,
      bodyG,
      bodyH,
      bodyI,
      bodyJ,
      bodyK,
      bodyL,
    ]);
  });

  await t.test("each filter narrows with a control row that would otherwise pass", async () => {
    // severity — controls: every info row, plus the debug row
    assert.deepEqual(await bodies({ q: TOKEN, minSeverity: "error" }), [bodyC, bodyG]);
    assert.deepEqual(await bodies({ q: TOKEN, minSeverity: "info" }), [
      bodyA,
      bodyB,
      bodyC,
      bodyD,
      bodyG,
      bodyH,
      bodyI,
      bodyJ,
      bodyL,
    ]);
    // pod — controls: bodyB (other pod), bodyI (pod-name pod), bodyJ (pod-less)
    assert.deepEqual(await bodies({ q: TOKEN, pod: POD }), [
      bodyA,
      bodyC,
      bodyD,
      bodyG,
      bodyH,
      bodyK,
      bodyL,
    ]);
    // service — controls: every row of the other service, with and without a pod
    assert.deepEqual(await bodies({ q: TOKEN, service: OTHER_SERVICE }), [bodyB, bodyJ]);
    assert.deepEqual(await bodies({ q: TOKEN, service: OTHER_SERVICE, pod: OTHER_POD }), [bodyB]);
    assert.deepEqual(await bodies({ q: TOKEN, service: SERVICE, pod: POD, minSeverity: "error" }), [bodyC, bodyG]);
    assert.deepEqual(await bodies({ q: TOKEN, service: SERVICE.slice(0, -1) }), [], "the service filter is not exact");
    // host — controls: every row that names no host, or another
    assert.deepEqual(await bodies({ q: TOKEN, host: HOST }), [bodyJ]);
    assert.deepEqual(await bodies({ q: TOKEN, host: HOST.slice(0, -1) }), [], "the host filter is not exact");
    // on-trace only — control: every trace-less row above
    assert.deepEqual(await bodies({ q: TOKEN, onTraceOnly: true }), [bodyD]);
    // free text — control: every other row carrying TOKEN
    assert.deepEqual(await bodies({ q: `${TOKEN} ${ONLYBODY}` }), [bodyA]);
    // time range — control: bodyE, 7h old and absent from every assertion above
    assert.ok(
      !(await bodies({ q: TOKEN })).includes(bodyE),
      "a 7h-old row leaked past the 6h default window",
    );
    assert.ok(
      (await bodies({ q: TOKEN, rangeMs: 8 * HOUR_MS })).includes(bodyE),
      "rangeMs did not widen the window",
    );
  });

  await t.test("severity by TEXT alone is ranked, not silently dropped to info", async () => {
    // bodyG carries severity_number = 0 and severity_text = 'ERROR'. Under a
    // number-only rank it ranks `info` and vanishes from the error+ set above;
    // the label it renders with comes from the same expression, so this also
    // pins "filtered as error" to "displayed as error".
    const errors = (await queryLogSearch(ch, { q: TOKEN, minSeverity: "error" })).logs;
    assert.deepEqual(
      errors.map((l) => [l.body, l.severity]),
      [
        [bodyC, "error"],
        [bodyG, "error"],
      ],
    );
    const debugRow = (await queryLogSearch(ch, { q: TOKEN })).logs.find((l) => l.body === bodyK);
    assert.equal(debugRow?.severity, "debug");
  });

  await t.test("free text reaches the BODY and nothing else (D51(e))", async () => {
    // The token is a real, findable pod name — proven by the pod filter — but
    // free text must not see it: this surface searches bodies.
    assert.deepEqual(await bodies({ pod: PODNAME_POD }), [bodyI]);
    assert.deepEqual(await bodies({ q: PODTOKEN }), []);
    // GenAI content on a RENDERED row is the reach's other falsifier, and the
    // only single-mutation one: bodyL is in the result set (proved right here,
    // so a lost fixture cannot make the two absences below hollow) and carries
    // prompt/completion text that free text must not reach. Widen the reach to
    // `prompt` or `completion` and exactly these two lines go red — the carrier
    // row cannot do that job, because the carrier rule removes it either way.
    assert.deepEqual(await bodies({ q: `${TOKEN} lambda` }), [bodyL]);
    assert.deepEqual(await bodies({ q: PROMPTTOK }), []);
    assert.deepEqual(await bodies({ q: COMPLTOK }), []);
    // ...and it must not see carrier content either (D51(e): carriers are out of
    // render, count AND match). Evidence note, S2.0 L1: THIS assertion is held
    // up by TWO independent mechanisms — the body-only reach and the carrier row
    // exclusion — so removing either ALONE leaves it green (measured). Its
    // falsifier is the pair: reach widened to `prompt` AND the row exclusion
    // dropped turns it red. Belt-and-braces, stated rather than overclaimed —
    // and neither mechanism rests on it: the reach has the bodyL pair above and
    // the PODTOKEN line, the row exclusion has the carrier subtest below.
    assert.deepEqual(await bodies({ q: CARRIERTOK }), []);
  });

  await t.test("D56 Unicode case folding: a query case-differing on a non-ASCII letter matches", async () => {
    assert.deepEqual(
      await bodies({ q: ACCENT_QUERY }),
      [bodyH],
      "café did not find CAFÉ — the body predicate is folding ASCII (positionCaseInsensitive) instead of Unicode (positionCaseInsensitiveUTF8)",
    );
  });

  await t.test("a content carrier does not render, is not counted, and its pod is not offered", async () => {
    const carrierPodOnly = await queryLogSearch(ch, { pod: CARRIER_POD });
    assert.deepEqual(carrierPodOnly.logs, [], "a bodyless content carrier rendered as a blank row");
    assert.equal(carrierPodOnly.logs.length, 0, "the carrier row moved the count");
    assert.ok(
      !carrierPodOnly.pods.includes(CARRIER_POD),
      "a pod whose only rows are carriers was offered as a filter option",
    );
    // The exclusion probes above are only falsifiable if the row is really in
    // the table — read it back through the SEEDING client, which no product
    // rule filters, so this can never go hollow through a lost fixture.
    const count = (table: string) =>
      `SELECT count(*) AS n FROM ${table} WHERE workspace_id = {ws:String} AND prompt LIKE {p:String}`;
    const [{ n }] = await seed.query<{ n: string | number }>(
      forStore(count("obstack.logs"), count("telemetry.logs")),
      { ws: WORKSPACE_ID, p: `%${CARRIERTOK}%` },
    );
    assert.equal(
      Number(n),
      1,
      "the carrier fixture is missing — the exclusion probes above would be green by construction",
    );
  });

  await t.test("pod options come from the data, in the window, and never from the mock list", async () => {
    const { pods } = await queryLogSearch(ch, {});
    assert.deepEqual(pods, [CAP_POD, EXACT_POD, PODNAME_POD, POD, OTHER_POD].sort());
    assert.ok(!pods.includes(""), "the pod-less rows' empty pod was offered as an option");
    // The option list is bound by the WINDOW, not just by the carrier rule:
    // OLD_POD's only row is 7h old, so it is absent by default and returns when
    // the range widens. Drop `since_ms` from POD_OPTIONS_SQL and this goes red —
    // without it, no fixture distinguishes the two reads' windows.
    assert.ok(!pods.includes(OLD_POD), "a pod with no row inside the window was offered");
    assert.ok(
      (await queryLogSearch(ch, { rangeMs: 8 * HOUR_MS })).pods.includes(OLD_POD),
      "widening the range did not widen the pod option list",
    );
    const leaked = pods.filter((p) => podOptions.includes(p));
    assert.deepEqual(
      leaked,
      [],
      "a mock pod name reached the live option list — `@/mock/logstream`'s podOptions is still the source",
    );
  });

  await t.test("service options follow the pods' rules, and a row says which service wrote it", async () => {
    const { logs, services } = await queryLogSearch(ch, { q: TOKEN });
    assert.deepEqual(services, [SERVICE, OTHER_SERVICE].sort(), "narrowed by the search, or outside the window");
    assert.deepEqual((await queryLogSearch(ch, { service: OTHER_SERVICE })).services, services, "the filter ate its own options");
    const wide = (await queryLogSearch(ch, { rangeMs: 8 * HOUR_MS })).services;
    assert.ok(wide.includes(OLD_SERVICE));
    assert.ok(!wide.includes(CARRIER_SERVICE), "a service whose only rows are carriers was offered");
    assert.equal(logs.find((l) => l.body === bodyA)?.service, SERVICE);
    assert.deepEqual(
      logs.filter((l) => l.service === OTHER_SERVICE).map((l) => [l.body, l.pod]),
      [[bodyB, OTHER_POD], [bodyJ, ""]],
    );
  });

  await t.test("the cap is a fact: cap+1 fetch, one slice, truncation only when proven", async () => {
    const capped = await queryLogSearch(ch, { pod: CAP_POD });
    assert.equal(capped.logs.length, LOG_SEARCH_CAP);
    assert.equal(
      capped.truncated,
      true,
      `${LOG_SEARCH_CAP + 1} matching rows did not report truncation — the query is not fetching one past the cap`,
    );
    const exact = await queryLogSearch(ch, { pod: EXACT_POD });
    assert.equal(exact.logs.length, LOG_SEARCH_CAP);
    assert.equal(
      exact.truncated,
      false,
      "exactly the cap reported as truncated — the flag is a count comparison, not the cap+1 fact",
    );
  });

  await t.test("no match is an empty result, and the clock is the request's own (D13/D48)", async () => {
    const empty = await queryLogSearch(ch, { q: `zqnothing${suffix}` });
    assert.deepEqual(empty.logs, []);
    assert.equal(empty.truncated, false);
    assert.ok(
      Math.abs(empty.nowMs - Date.now()) < 60_000,
      "live mode's reference clock is not the request's server time",
    );
  });

  // D13: one rule, two implementations. Free text on this surface is the body
  // and only the body, so an equivalent mock fixture is just the same string.
  await t.test("live and mock return the same free-text verdicts over an equivalent fixture", async () => {
    const line = (body: string) => ({ id: body, ts: nowMs, severity: "info" as const, body, service: SERVICE, namespace: "it-ns", pod: POD, host: "" });
    const cases: [string, boolean, boolean][] = [
      [ONLYBODY, true, false],
      [ACCENT_QUERY, false, true],
      [TOKEN, true, true],
      [`${TOKEN} ${ONLYBODY}`, true, false],
      [ONLYBODY.toUpperCase(), true, false],
      [PODTOKEN, false, false],
      [CARRIERTOK, false, false],
      [`${ONLYBODY} ${ACCENT_QUERY}`, false, false],
    ];
    for (const [q, expectA, expectH] of cases) {
      const live = await bodies({ q });
      assert.equal(live.includes(bodyA), expectA, `live verdict for ${JSON.stringify(q)} on row A`);
      assert.equal(live.includes(bodyH), expectH, `live verdict for ${JSON.stringify(q)} on row H`);
      assert.equal(mockLogMatches(line(bodyA), q), expectA, `mock verdict for ${JSON.stringify(q)} on row A`);
      assert.equal(mockLogMatches(line(bodyH), q), expectH, `mock verdict for ${JSON.stringify(q)} on row H`);
    }
  });
});

// T4 (D96/D113): the `/app/logs` half of the cross-tenant probe. This surface
// reads `obstack.logs` directly and answers TWO statements per request — the
// row window and the pod option list — so it can leak in two places, and the
// option list is the one no row-level assertion would catch: a pod name is
// another tenant's infrastructure.
test("cross-tenant disjointness (D96) against a seeded ClickHouse", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);

  const { dataForWorkspace } = await import("@/server/data");

  const suffix = randomBytes(6).toString("hex");
  const TOKEN = `zqtenant${suffix}`; // seeded in BOTH workspaces, nowhere else
  const aBody = `tenant a line ${TOKEN}`;
  const bBody = `tenant b line ${TOKEN}`;
  const aPod = `it-wsa-pod-${suffix}`;
  const bPod = `it-wsb-pod-${suffix}`;
  const at0 = chTimestamp(BigInt(Date.now()) * NS_PER_MS);

  await seed.insert({
    table: "logs",
    format: "JSONEachRow",
    values: [
      logRow({ timestamp: at0, body: aBody, k8s_pod: aPod }),
      { ...logRow({ timestamp: at0, body: bBody, k8s_pod: bPod }), workspace_id: WORKSPACE_B },
    ],
  });

  const a = dataForWorkspace(WORKSPACE_ID);
  const b = dataForWorkspace(WORKSPACE_B);

  await t.test("a window that matches both tenants' rows renders only the asking tenant's", async () => {
    const fromA = await a.searchLogs({ q: TOKEN });
    assert.deepEqual(
      fromA.logs.map((l) => l.body),
      [aBody],
      "workspace A's log window included another workspace's line",
    );
    const fromB = await b.searchLogs({ q: TOKEN });
    assert.deepEqual(fromB.logs.map((l) => l.body), [bBody]);
  });

  await t.test("the pod option list is scoped too — one tenant is never offered another's pods", async () => {
    const podsA = (await a.searchLogs({})).pods;
    const podsB = (await b.searchLogs({})).pods;
    assert.ok(podsA.includes(aPod), "workspace A is not offered its own pod — the fixture is missing");
    assert.ok(podsB.includes(bPod), "workspace B is not offered its own pod — the fixture is missing");
    assert.ok(!podsA.includes(bPod), "workspace A was offered a pod that only exists in workspace B");
    assert.ok(!podsB.includes(aPod), "workspace B was offered a pod that only exists in workspace A");
  });
});

// Staging and production in one cluster have services and pods of the same names, so
// the namespace is the only thing that tells their lines apart.
test("two namespaces that share a service and a pod name are told apart", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);

  const { countLogLines, queryLogSearch } = await import("./logs");
  const WORKSPACE = `ws_itns_${randomBytes(4).toString("hex")}`;
  const ch = forWorkspace(WORKSPACE);
  const now = Date.now();
  const line = (secondsAgo: number, k8s_namespace: string, service: string, k8s_pod: string, body: string) =>
    logRow({ timestamp: chTimestamp(BigInt(now - secondsAgo * 1000) * NS_PER_MS), workspace_id: WORKSPACE, k8s_namespace, service, k8s_pod, body });
  await seed.insert({
    table: "logs",
    format: "JSONEachRow",
    values: [
      line(1, "shop", "db", "db-0", "ready"),
      line(2, "staging", "db", "db-0", "ready"),
      line(3, "staging", "web", "web-1", "slow"),
      line(4, "shop", "cart", "cart-1", "slow"),
      line(5, "", "cron", "", "ready"),
      line(8 * 3_600, "old", "db", "db-0", "ready"),
    ],
  });
  const seen = async (filter: Parameters<typeof queryLogSearch>[1]) => {
    const { logs, namespaces, services, pods } = await queryLogSearch(ch, filter);
    return { logs: logs.map((l) => `${l.namespace}/${l.pod} ${l.body}`), namespaces, services, pods };
  };

  await t.test("each line names its namespace, and the filter keeps one of them", async () => {
    assert.deepEqual((await seen({})).logs, ["shop/db-0 ready", "staging/db-0 ready", "staging/web-1 slow", "shop/cart-1 slow", "/ ready"]);
    assert.deepEqual((await seen({ pod: "db-0" })).logs, ["shop/db-0 ready", "staging/db-0 ready"]);
    assert.deepEqual((await seen({ pod: "db-0", namespace: "staging" })).logs, ["staging/db-0 ready"]);
    assert.deepEqual((await seen({ service: "db", namespace: "shop" })).logs, ["shop/db-0 ready"]);
    assert.deepEqual((await seen({ namespace: "sho" })).logs, [], "the namespace filter is not exact");
    assert.equal(await countLogLines(ch, { namespace: "staging" }), 2);
  });

  await t.test("the namespaces are those of the window, and one of them has its own services and pods", async () => {
    const all = await seen({});
    assert.deepEqual([all.namespaces, all.services, all.pods], [["shop", "staging"], ["cart", "cron", "db", "web"], ["cart-1", "db-0", "web-1"]]);
    const staging = await seen({ namespace: "staging", pod: "db-0" });
    assert.deepEqual([staging.namespaces, staging.services, staging.pods], [["shop", "staging"], ["db", "web"], ["db-0", "web-1"]]);
    assert.deepEqual((await seen({ rangeMs: 9 * 3_600_000 })).namespaces, ["old", "shop", "staging"]);
  });
});

test("a server can be chosen, and keeps to its own lines", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);

  const { LOG_SEARCH_CAP, countLogLines, queryLogSearch } = await import("./logs");
  const WORKSPACE = `ws_ithost_${randomBytes(4).toString("hex")}`;
  const NEIGHBOUR = `ws_ithostb_${randomBytes(4).toString("hex")}`;
  const NAMELESS = `ws_ithostc_${randomBytes(4).toString("hex")}`;
  const ch = forWorkspace(WORKSPACE);
  const now = Date.now();
  const line = (secondsAgo: number, host: string, service: string, body: string, more: Partial<Parameters<typeof logRow>[0]> = {}) =>
    logRow({
      timestamp: chTimestamp(BigInt(now - secondsAgo * 1000) * NS_PER_MS),
      workspace_id: WORKSPACE,
      k8s_namespace: "",
      k8s_pod: "",
      service,
      body,
      resource_attributes: host ? { "host.name": host, "os.type": "linux" } : {},
      ...more,
    });
  await seed.insert({
    table: "logs",
    format: "JSONEachRow",
    values: [
      line(1, "web-1", "nginx", "GET / 500", { severity_number: 17 }),
      line(2, "web-2", "nginx", "GET / 500", { severity_number: 17 }),
      line(3, "web-1", "sshd", "accepted"),
      line(4, "fw01", "filterlog", "block"),
      line(5, "", "cron", "done"),
      // Kubernetes: a node that has a name, and an app that calls its pod its host.
      line(6, "node-a", "cart", "ready", { k8s_namespace: "shop", k8s_pod: "cart-1" }),
      line(7, "cart-2", "cart", "ready", { k8s_namespace: "shop", k8s_pod: "cart-2" }),
      line(8, "ghost", "", "", { prompt: "a content carrier" }),
      line(8 * 3_600, "old-1", "nginx", "GET / 200"),
      ...Array.from({ length: LOG_SEARCH_CAP + 5 }, (_, i) => line(60 + i, "busy-1", "worker", `job ${i}`)),
      line(1, "theirs-1", "nginx", "GET / 500", { workspace_id: NEIGHBOUR }),
      line(1, "", "nginx", "GET / 500", { workspace_id: NAMELESS }),
    ],
  });
  /** The answer with the servers in it, whenever they come. */
  const settled = async (scope: typeof ch, filter: Parameters<typeof queryLogSearch>[1]) => {
    const { logs, truncated, servers, late } = await queryLogSearch(scope, filter);
    const known = servers ?? (await late);
    assert.ok(known, "listing the servers took too long");
    return { logs, truncated, ...known };
  };
  const read = (filter: Parameters<typeof queryLogSearch>[1]) => settled(ch, filter);
  const bodies = async (filter: Parameters<typeof queryLogSearch>[1]) => (await read(filter)).logs.map((l) => `${l.service} ${l.body}`);

  await t.test("the servers are those that wrote a line in the window, and a pod's own name is not one", async () => {
    assert.deepEqual((await read({})).hosts, ["busy-1", "fw01", "node-a", "web-1", "web-2"]);
    assert.deepEqual((await read({})).logs.slice(0, 6).map((l) => l.host), ["web-1", "web-2", "web-1", "fw01", "", "node-a"], "each line names its own");
    assert.deepEqual((await read({ rangeMs: 9 * 3_600_000 })).hosts, ["busy-1", "fw01", "node-a", "old-1", "web-1", "web-2"]);
    const span = { fromMs: now - 4_500, toMs: now - 1_500 };
    assert.deepEqual((await read({ span })).hosts, ["fw01", "web-1", "web-2"]);
  });

  await t.test("another workspace's servers are not offered, and one without any has an empty list", async () => {
    assert.deepEqual((await settled(forWorkspace(NEIGHBOUR), {})).hosts, ["theirs-1"]);
    assert.deepEqual((await settled(forWorkspace(NAMELESS), {})).hosts, []);
  });

  await t.test("a server has its own services and pods, and every server stays in the list", async () => {
    const web = await read({ host: "web-1" });
    assert.deepEqual([web.services, web.pods, web.namespaces], [["nginx", "sshd"], [], ["shop"]]);
    assert.deepEqual(web.hosts, ["busy-1", "fw01", "node-a", "web-1", "web-2"]);
    const node = await read({ host: "node-a", namespace: "shop" });
    assert.deepEqual([node.services, node.pods], [["cart"], ["cart-1"]]);
    assert.deepEqual((await read({ namespace: "shop" })).hosts, web.hosts);
  });

  await t.test("it combines with every other filter, and the count is that of the lines", async () => {
    const cases: [Parameters<typeof queryLogSearch>[1], string[]][] = [
      [{ host: "web-1" }, ["nginx GET / 500", "sshd accepted"]],
      [{ host: "web-1", service: "nginx" }, ["nginx GET / 500"]],
      [{ host: "web-1", minSeverity: "error" }, ["nginx GET / 500"]],
      [{ host: "web-1", q: "accepted" }, ["sshd accepted"]],
      [{ host: "web-1", namespace: "shop" }, []],
      [{ host: "node-a", namespace: "shop" }, ["cart ready"]],
      [{ host: "web-1", span: { fromMs: now - 4_500, toMs: now - 1_500 } }, ["sshd accepted"]],
      [{ host: "cart-2" }, ["cart ready"]],
      [{ host: "web" }, []],
      [{ host: "old-1" }, []],
      [{ host: "theirs-1" }, []],
    ];
    for (const [filter, expected] of cases) {
      assert.deepEqual(await bodies(filter), expected, JSON.stringify(filter));
      assert.equal(await countLogLines(ch, filter), expected.length, `count of ${JSON.stringify(filter)}`);
    }
  });

  await t.test("the cap counts the server's lines and not those of the others", async () => {
    const busy = await read({ host: "busy-1" });
    assert.deepEqual([busy.logs.length, busy.truncated], [LOG_SEARCH_CAP, true]);
    assert.ok(busy.logs.every((l) => l.service === "worker"));
    assert.equal(await countLogLines(ch, { host: "busy-1" }), LOG_SEARCH_CAP + 5);
    assert.equal((await read({ host: "web-1" })).truncated, false);
  });
});

// Reading on past the cap (`queryOlderLogs`). A sender whose clock counts in seconds
// writes many lines with one time, so what is proven here is mostly about those: a
// page can end anywhere among them, and more of them can arrive while it is read.
test("the older lines follow the newer ones, each of them once", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);

  const { LOG_SEARCH_CAP, queryLogSearch, queryOlderLogs } = await import("./logs");
  type Filter = Parameters<typeof queryLogSearch>[1];
  type Line = Awaited<ReturnType<typeof queryLogSearch>>["logs"][number];
  const run = randomBytes(4).toString("hex");
  const HOUR_MS = 3_600_000;
  const nowMs = Date.now();
  const instant = BigInt(nowMs - 60_000) * NS_PER_MS + BigInt(654_321);
  const at = chTimestamp;
  const secondsAgo = (s: number) => at(BigInt(nowMs - s * 1000) * NS_PER_MS);
  const lineOf = (workspace_id: string) => (timestamp: string, body: string, host = "", more: Partial<Parameters<typeof logRow>[0]> = {}) =>
    logRow({ workspace_id, timestamp, body, k8s_pod: "", k8s_namespace: "", resource_attributes: host ? { "host.name": host } : {}, ...more });
  const insert = (values: object[]) => seed.insert({ table: "logs", format: "JSONEachRow", values });
  const looks = (l: Line) => [l.ts, l.traceId, l.severity, l.service, l.namespace, l.pod, l.host, l.body].join("|");
  const copies = <T>(n: number, of: (i: number) => T) => Array.from({ length: n }, (_, i) => of(i));

  await t.test("from any line on, the rest is the rest of the list", async () => {
    const WORKSPACE = `ws_older_${run}`;
    const NEIGHBOUR = `ws_olderb_${run}`;
    const ch = forWorkspace(WORKSPACE);
    const line = lineOf(WORKSPACE);
    const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
    await insert([
      line(secondsAgo(1), "newest"),
      // One nanosecond. Each group differs in one thing that a row shows, and the last in nothing.
      ...["", "web-1", "web-2", "web-3"].map((host) => line(at(instant), "disk check", host)),
      ...["shop", "staging"].map((k8s_namespace) => line(at(instant), "disk check", "", { k8s_namespace, k8s_pod: "db-0" })),
      ...["a|b", "a", "é", "É", "x".repeat(40_000)].map((body) => line(at(instant), body)),
      line(at(instant), "disk check", "", { service: "cron" }),
      line(at(instant), "disk check", "", { severity_number: 17, severity_text: "ERROR" }),
      line(at(instant), "disk check", "", { severity_number: 10 }),
      line(at(instant), "disk check", "", { trace_id: TRACE }),
      line(at(instant), "", "", { prompt: "a content carrier" }),
      ...copies(5, () => line(at(instant), "the same", "web-1")),
      line(at(instant - BigInt(1)), "one nanosecond older"),
      line(at(instant + BigInt(1)), "one nanosecond newer"),
      ...copies(4, (i) => line(secondsAgo(300 + i), `older ${i}`, `web-${i % 2}`, { trace_id: i % 2 ? TRACE : "" })),
      line(secondsAgo(3_900), "an hour and five minutes old"),
      line(at(instant), "disk check", "theirs", { workspace_id: NEIGHBOUR }),
      line(secondsAgo(200), "theirs", "", { workspace_id: NEIGHBOUR }),
    ]);

    const { logs } = await queryLogSearch(ch, {});
    assert.equal(logs.length, 28);
    assert.equal(new Set(logs.map((l) => l.id)).size, logs.length, "two lines share an id");
    for (const [i, { id, body }] of logs.entries()) {
      const older = await queryOlderLogs(ch, {}, id, nowMs);
      assert.deepEqual(older?.logs, logs.slice(i + 1), `after line ${i}, ${body.slice(0, 40)}`);
      assert.equal(older?.truncated, false);
    }

    // With a filter too, and from a line that the filter does not keep.
    const from = logs.findIndex((l) => l.body === "the same");
    const span = { fromMs: nowMs - 302_500, toMs: nowMs - 10_000 };
    const filters: Filter[] = [
      { q: "disk" }, { minSeverity: "error" }, { service: "cron" }, { namespace: "staging" }, { pod: "db-0" },
      { host: "web-1" }, { onTraceOnly: true }, { rangeMs: HOUR_MS }, { span }, { host: "web-1", q: "same", span },
    ];
    for (const filter of filters) {
      const kept = new Set((await queryLogSearch(ch, filter)).logs.map((l) => l.id));
      assert.ok(kept.size > 0 && kept.size < logs.length, `${JSON.stringify(filter)} keeps all or nothing, and proves nothing`);
      for (const i of [0, from]) {
        const older = await queryOlderLogs(ch, filter, logs[i].id, nowMs);
        assert.deepEqual(older?.logs.map((l) => l.id), logs.slice(i + 1).map((l) => l.id).filter((id) => kept.has(id)), `${JSON.stringify(filter)} after line ${i}`);
      }
    }

    // "Last hour" is the hour before the list was read, and not before the button was pressed.
    const bodies = async (clock: number) => (await queryOlderLogs(ch, { rangeMs: HOUR_MS }, logs[0].id, clock))?.logs.map((l) => l.body);
    assert.ok((await bodies(nowMs - 600_000))?.includes("an hour and five minutes old"));
    assert.ok(!(await bodies(nowMs))?.includes("an hour and five minutes old"));

    // A position is only a place in one's own lines, whoever's line it is, and also when no line is there.
    const [theirs] = (await queryLogSearch(forWorkspace(NEIGHBOUR), { host: "theirs" })).logs;
    const gone = theirs.id.replace(/[0-9a-f]{32}-0$/, `${"0".repeat(32)}-0`);
    const older = logs.slice(logs.findIndex((l) => l.body === "one nanosecond older"));
    for (const id of [theirs.id, gone]) {
      assert.deepEqual((await queryOlderLogs(ch, {}, id, nowMs))?.logs, older, "it goes on after that nanosecond");
    }
    for (const id of ["", "nonsense", logs[0].id.replace(/-0$/, "-9999999999"), logs[0].id.replace(/-0$/, "--1")]) {
      assert.equal(await queryOlderLogs(ch, {}, id, nowMs), undefined, id);
    }
  });

  await t.test("page after page while lines arrive, with more than a page of them in one nanosecond", async () => {
    const WORKSPACE = `ws_olderc_${run}`;
    const ch = forWorkspace(WORKSPACE);
    const line = lineOf(WORKSPACE);
    const stored = [
      ...copies(90, (i) => line(secondsAgo(1 + (i % 7)), `new ${i}`, `web-${i % 3}`)),
      ...copies(LOG_SEARCH_CAP + 60, (i) => line(at(instant), `burst ${i % 130}`, `web-${i % 4}`)),
      ...copies(LOG_SEARCH_CAP + 30, () => line(at(instant), "burst the same")),
      ...copies(150, (i) => line(secondsAgo(200 + (i % 11)), `old ${i}`)),
    ];
    await insert(stored);

    const first = await queryLogSearch(ch, {});
    const pages = [first.logs];
    const later: string[] = [];
    for (let more = first.truncated; more; ) {
      const last = pages.at(-1)!.at(-1)!;
      const n = pages.length;
      // Before the position and so not on a later page: newer, and first in the last line's nanosecond.
      // After it: a copy of the last line, last in its nanosecond, and older than all.
      const lastNs = BigInt(last.id.split("-")[0]);
      await insert([
        line(secondsAgo(0), `came newer ${n}`),
        line(at(lastNs), `!came first ${n}`),
        line(at(lastNs), last.body, last.host),
        line(at(lastNs), `came last ${n}`, "", { k8s_pod: "zz" }),
        line(secondsAgo(900 + n), `came oldest ${n}`),
      ]);
      later.push(looks(last), `came last ${n}`, `came oldest ${n}`);
      const next = await queryOlderLogs(ch, {}, last.id, first.nowMs);
      assert.ok(next && next.logs.length > 0);
      if (next.truncated) assert.equal(next.logs.length, LOG_SEARCH_CAP);
      pages.push(next.logs);
      more = next.truncated;
    }

    const read = pages.flat();
    assert.ok(pages.length >= 4, `${pages.length} pages end nowhere inside the burst`);
    assert.equal(new Set(read.map((l) => l.id)).size, read.length, "a line came twice, or two of them share a key");
    const count = (names: string[]) => names.sort().join("\n");
    const seen = read.map((l) => (/^came/.test(l.body) ? l.body : looks(l)));
    const expected = stored.map((row) => [Date.parse(`${row.timestamp.slice(0, 23).replace(" ", "T")}Z`), "", "info", row.service, "", "", row.resource_attributes["host.name"] ?? "", row.body].join("|"));
    assert.equal(count(seen), count([...expected, ...later]));
    assert.deepEqual(read.map((l) => l.ts), read.map((l) => l.ts).sort((a, b) => b - a));
  });
});

// One line, opened (`queryLogLine`). Log rows have no key, so what is proven here
// is that an id from the list finds exactly the rows it can mean, in this
// workspace only, and that two rows nobody can tell apart are both answered.
test("one line opens whole against a seeded ClickHouse", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);

  const { LINE_MATCH_CAP } = await import("./logs");
  const { LINE_START } = await import("./line-start");
  const { dataForSessionContext } = await import("@/server/data");
  const { logLineResponse } = await import("@/server/log-line");

  const run = randomBytes(4).toString("hex");
  const A = `ws_line_a_${run}`;
  const B = `ws_line_b_${run}`;
  const as = (workspaceId: string) => dataForSessionContext({ userId: "u", orgId: "o", workspaceId });
  const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
  // Two lines one nanosecond apart, inside one millisecond.
  const ns = BigInt(Date.now() - 60_000) * NS_PER_MS + BigInt(123_456);
  const at = (step: number) => chTimestamp(ns + BigInt(step));
  const row = (over: Parameters<typeof logRow>[0]) => logRow({ workspace_id: A, service: "shop", ...over });
  const long = `start ${"é".repeat(20_000)} end`;
  const longLine = `a line ${"é".repeat(100_000)} its end`;
  const html = '<img src=x onerror="alert(1)">';

  await seed.insert({
    table: "logs",
    format: "JSONEachRow",
    values: [
      row({
        timestamp: at(0), body: "whole\n  CAFÉ line", k8s_pod: "shop-1", k8s_container: "web",
        trace_id: TRACE, span_id: "00f067aa0ba902b7", severity_number: 17, severity_text: "ERROR",
        attributes: { "zz.last": "1", "aa.first": html, "http.response.status_code": "500", long },
        resource_attributes: { "service.name": "shop", "cloud.region": "eu-west-1" },
      }),
      row({ timestamp: at(1), body: "whole\n  CAFÉ line", k8s_pod: "shop-1", trace_id: TRACE, severity_number: 17, severity_text: "ERROR" }),
      // the same instant and text, told apart by one thing the row shows each
      row({ timestamp: at(2), body: "same instant", k8s_pod: "" }),
      row({ timestamp: at(2), body: "same instant", k8s_pod: "", service: "cart" }),
      row({ timestamp: at(2), body: "same instant", k8s_pod: "shop-2" }),
      row({ timestamp: at(2), body: "same instant", k8s_pod: "", severity_number: 13, severity_text: "WARN" }),
      // nothing the row shows tells these three apart; the store does, for one of them
      row({ timestamp: at(3), body: "twice", k8s_pod: "", attributes: { try: "1" } }),
      row({ timestamp: at(3), body: "twice", k8s_pod: "", attributes: { try: "1" } }),
      row({ timestamp: at(3), body: "twice", k8s_pod: "", attributes: { try: "2" } }),
      ...Array.from({ length: LINE_MATCH_CAP + 5 }, () => row({ timestamp: at(4), body: "many", k8s_pod: "" })),
      row({ timestamp: at(7), body: longLine, k8s_pod: "" }),
      // carries GenAI content and no text: not a line of this screen, whatever its id
      row({ timestamp: at(5), body: "", k8s_pod: "", prompt: "secret prompt" }),
      // the other tenant has the very same line at the very same time, and one of its own
      row({ workspace_id: B, timestamp: at(2), body: "same instant", k8s_pod: "", attributes: { tenant: "b" } }),
      row({ workspace_id: B, timestamp: at(6), body: "only b", k8s_pod: "" }),
    ],
  });

  const a = as(A);
  const list = (await a.searchLogs({})).logs;
  const rows = (body: string) => list.filter((l) => l.body === body);
  const open = async (id: string) => {
    const found = await a.getLogLine(id);
    assert.ok(found, `${id} does not open`);
    return found;
  };

  await t.test("every field of the line, exact to the nanosecond, and a value as it was sent", async () => {
    const [later, first] = rows("whole\n  CAFÉ line");
    assert.equal(first.ts, later.ts, "the fixture no longer puts two lines in one millisecond");
    const { lines, total } = await open(first.id);
    assert.equal(total, 1, "a line one nanosecond away was taken for the same one");
    assert.deepEqual(lines, [
      {
        atNs: String(ns),
        severity: "error",
        body: "whole\n  CAFÉ line",
        service: "shop",
        namespace: "it-ns",
        pod: "shop-1",
        container: "web",
        traceId: TRACE,
        spanId: "00f067aa0ba902b7",
        attributes: { "aa.first": html, "http.response.status_code": "500", long, "zz.last": "1" },
        resourceAttributes: { "cloud.region": "eu-west-1", "service.name": "shop" },
        copies: 1,
      },
    ]);
    // Each store keeps its own key order; the screen shows one.
    assert.deepEqual(Object.keys(lines[0].attributes), ["aa.first", "http.response.status_code", "long", "zz.last"]);
    assert.equal((await open(later.id)).lines[0].atNs, String(ns + BigInt(1)));
  });

  await t.test("a list has the start of a very long line, and the line alone has all of it", async () => {
    const [line, another] = list.filter((l) => l.body.startsWith("a line é"));
    assert.equal(another, undefined);
    assert.equal(line.body.length, LINE_START + "… [cut]".length);
    assert.match(line.body, /é… \[cut\]$/);
    assert.equal((await open(line.id)).lines[0].body, longLine);
  });

  await t.test("lines of one instant stay apart by service, pod and severity", async () => {
    const same = rows("same instant");
    assert.equal(same.length, 4);
    assert.equal(new Set(same.map((l) => l.id)).size, 4);
    for (const line of same) {
      const { lines, total } = await open(line.id);
      assert.equal(total, 1);
      assert.deepEqual([lines[0].service, lines[0].pod, lines[0].severity], [line.service, line.pod, line.severity]);
    }
  });

  await t.test("rows that look the same answer with every line they can be", async () => {
    const twice = rows("twice");
    assert.equal(twice.length, 3);
    assert.equal(new Set(twice.map((l) => l.id)).size, 3, "two rows of the list share a render key");
    for (const line of twice) {
      const { lines, total } = await open(line.id);
      assert.equal(total, 3);
      assert.deepEqual(lines.map((l) => [l.attributes.try, l.copies]), [["1", 2], ["2", 1]]);
    }
  });

  await t.test("a flood of copies is counted in full and read to the cap", async () => {
    const { lines, total } = await open(rows("many")[0].id);
    assert.equal(total, LINE_MATCH_CAP + 5);
    assert.deepEqual(lines.map((l) => l.copies), [LINE_MATCH_CAP]);
  });

  await t.test("an id stays the same when the list is read again under another filter", async () => {
    const [line] = rows("same instant").filter((l) => l.service === "cart");
    const again = (await a.searchLogs({ service: "cart", rangeMs: 3_600_000 })).logs;
    assert.deepEqual(again.map((l) => l.id), [line.id]);
  });

  await t.test("another workspace's line is a line that does not exist", async () => {
    const b = as(B);
    const [onlyB] = (await b.searchLogs({ q: "only b" })).logs;
    assert.equal((await b.getLogLine(onlyB.id))?.total, 1, "its own workspace cannot open it, so the refusals prove nothing");

    const unknown = onlyB.id.replace(/^\d+/, (at) => String(BigInt(at) + BigInt(1)));
    const answers = await Promise.all(
      [onlyB.id, unknown, "nonsense", ""].map(async (id) => {
        const response = await logLineResponse(a, id);
        return { status: response.status, headers: [...response.headers], body: await response.text() };
      }),
    );
    for (const answer of answers) assert.deepEqual(answer, answers[1]);
    assert.equal(answers[1].status, 404);

    // The same line in both: the one id opens each workspace's own.
    const shared = rows("same instant").find((l) => l.service === "shop" && !l.pod && l.severity === "info")!;
    assert.deepEqual((await open(shared.id)).lines[0].attributes, {});
    assert.equal((await b.getLogLine(shared.id))?.total, 1);
    assert.deepEqual((await b.getLogLine(shared.id))?.lines[0].attributes, { tenant: "b" });
  });

  await t.test("a content carrier does not open, and an odd id is no error", async () => {
    // The print of an empty line of this service, as the store itself computes it.
    const md5 = createHash("md5").update("9|INFO|shop|it-ns|||").digest("hex");
    assert.equal(await a.getLogLine(`${ns + BigInt(5)}--${md5}-0`), undefined);
    // Its falsifier: the same recipe finds a line that has a body.
    const twice = createHash("md5").update("9|INFO|shop|it-ns|||twice").digest("hex");
    assert.equal((await a.getLogLine(`${ns + BigInt(3)}--${twice}-0`))?.total, 3);
    for (const trace of ["'; DROP TABLE x; --", "a\0b", "%00", "{workspace_id:String}"]) {
      assert.equal(await a.getLogLine(`${ns}-${trace}-${md5}-0`), undefined);
    }
    assert.equal(await a.getLogLine(`9223372036854775807--${md5}-0`), undefined);
  });
});
