import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { NODE_CAP, PEER_CAP, WINDOW_MINUTES } from "@/lib/topology-types";
import { forWorkspace } from "@/server/clickhouse";
import { seed } from "@/server/testing/telemetry";

// run with: docker compose -f deploy/compose/docker-compose.yml up -d --wait clickhouse
// then:     npm test --workspace apps/web
// (down -v first for a clean volume — see deploy/compose/README.md)
//
// The seeded half of D396: the SQL is the product here. The plurality layer
// with its `layerOrder` tie-break, the 24h bound, the pre-cap service total and
// — above all — D403's two-sided join predicate are all engine behaviour that a
// mocked `ScopedClickHouse` (topology.test.ts) cannot exercise.
//
// Skips only when no ClickHouse answers; `web.yml`'s D36 skip trap fails the
// job on an unexpected skip, so this file executes on every PR.

/**
 * Four workspaces of this run's own, never the compose dev default `ws_demo`
 * (traces.integration.test.ts precedent) — the seeding user has no mutation
 * grant, so nothing here can be cleaned up afterwards. `WORKSPACE_B` is the
 * D403 tenant: it holds spans with the SAME trace_id and span_ids as A's.
 * `WORKSPACE_C` is the D402 tenant: one service more than the cap.
 * `WORKSPACE_D` is the D423 tenant: its root span carries no service name.
 */
const WORKSPACE_ID = `ws_it_${randomBytes(4).toString("hex")}`;
const WORKSPACE_B = `ws_itb_${randomBytes(4).toString("hex")}`;
const WORKSPACE_C = `ws_itc_${randomBytes(4).toString("hex")}`;
const WORKSPACE_D = `ws_itd_${randomBytes(4).toString("hex")}`;

const NS_PER_SECOND = BigInt(1_000_000_000);
const NS_PER_MS = BigInt(1_000_000);

/** DateTime64(9,'UTC') wants `'YYYY-MM-DD HH:MM:SS.nnnnnnnnn'` — mirrors traces.integration.test.ts's `chTimestamp`. */
function chTimestamp(epochNs: bigint): string {
  const seconds = epochNs / NS_PER_SECOND;
  const nanos = epochNs % NS_PER_SECOND;
  const isoSeconds = new Date(Number(seconds) * 1000).toISOString().slice(0, 19).replace("T", " ");
  return `${isoSeconds}.${nanos.toString().padStart(9, "0")}`;
}

const NOW_NS = BigInt(Date.now()) * NS_PER_MS;
const minutesAgo = (m: number) => chTimestamp(NOW_NS - BigInt(m) * BigInt(60) * NS_PER_SECOND);

/** One span row with the house defaults for every column a given probe does not care about. */
function spanRow(over: {
  workspace_id: string;
  trace_id: string;
  span_id: string;
  service: string;
  start_time: string;
  parent_span_id?: string;
  layer?: string;
  status_code?: string;
  duration_ns?: string;
  name?: string;
  peer_system?: string;
  peer_name?: string;
}) {
  return {
    parent_span_id: "",
    name: "POST /chat",
    kind: "server",
    status_code: "ok",
    status_message: "",
    layer: "api",
    duration_ns: "100000000", // 100ms
    gen_ai_system: "",
    gen_ai_request_model: "",
    gen_ai_response_model: "",
    input_tokens: 0,
    output_tokens: 0,
    cost_usd: 0,
    finish_reason: "",
    prompt: "",
    completion: "",
    k8s_namespace: "",
    k8s_pod: "",
    k8s_container: "",
    k8s_node: "",
    attributes: {},
    resource_attributes: {},
    ...over,
  };
}

/**
 * The fixture, seeded once for every probe below.
 *
 * Workspace A, one trace: `topo-gateway` (root) → `topo-agent` twice, one of
 * those failing, plus a `topo-agent` → `topo-agent` parent/child pair that must
 * NOT become an edge. `topo-mixed` and `topo-plural` exist only to pin the
 * layer rule. `topo-stale`/`topo-ancient` are 25h old — outside the window, and
 * linked to each other so their absence proves the bound on BOTH reads.
 *
 * Workspace B holds the SAME trace_id and the SAME span_ids under its own
 * service names: a join side that forgot its workspace predicate would cross
 * the two and draw an edge between a service from each (D403).
 */
const TRACE = randomBytes(8).toString("hex");
const STALE_TRACE = randomBytes(8).toString("hex");
// The other spans have the first six characters of these two and an ending of their own.
const GATEWAY_SPAN = `${randomBytes(3).toString("hex")}00`;
const AGENT_SPAN = `${randomBytes(3).toString("hex")}00`;
const ms = (n: number) => String(n * 1_000_000);

/**
 * D402's tenant: `NODE_CAP + 1` services, one span each. This is the only shape
 * that tells a PRE-LIMIT `count() OVER ()` from a post-LIMIT one — post-LIMIT
 * the total would equal the rows the cap left, `totalServices > nodeCap` would
 * never hold, and a workspace running 200 services would be shown 40 of them
 * with no banner saying so. Every service ties at one span, so `service ASC`
 * decides which one is dropped: the last name.
 */
const CAP_TRACE = randomBytes(8).toString("hex");
const CAP_SERVICES = Array.from(
  { length: NODE_CAP + 1 },
  (_, i) => `topo-cap-${String(i).padStart(2, "0")}`,
);

const FIXTURE = [
  // --- workspace A, inside the window ---
  spanRow({
    workspace_id: WORKSPACE_ID,
    trace_id: TRACE,
    span_id: GATEWAY_SPAN,
    service: "topo-gateway",
    layer: "api",
    start_time: minutesAgo(10),
    duration_ns: ms(300),
  }),
  spanRow({
    workspace_id: WORKSPACE_ID,
    trace_id: TRACE,
    span_id: AGENT_SPAN,
    parent_span_id: GATEWAY_SPAN,
    service: "topo-agent",
    layer: "agent",
    status_code: "error",
    start_time: minutesAgo(10),
    duration_ns: ms(200),
  }),
  spanRow({
    workspace_id: WORKSPACE_ID,
    trace_id: TRACE,
    span_id: `${AGENT_SPAN.slice(0, 6)}a2`,
    parent_span_id: GATEWAY_SPAN,
    service: "topo-agent",
    layer: "agent",
    start_time: minutesAgo(10),
    duration_ns: ms(200),
  }),
  // same service on both sides of a parent/child link -> never an edge
  spanRow({
    workspace_id: WORKSPACE_ID,
    trace_id: TRACE,
    span_id: `${AGENT_SPAN.slice(0, 6)}a3`,
    parent_span_id: AGENT_SPAN,
    service: "topo-agent",
    layer: "agent",
    start_time: minutesAgo(10),
    duration_ns: ms(200),
  }),
  // a tie on span count: `tool` precedes `llm` in layerOrder, so `tool` wins
  spanRow({
    workspace_id: WORKSPACE_ID,
    trace_id: TRACE,
    span_id: `${AGENT_SPAN.slice(0, 6)}m1`,
    parent_span_id: "",
    service: "topo-mixed",
    layer: "llm",
    start_time: minutesAgo(10),
  }),
  spanRow({
    workspace_id: WORKSPACE_ID,
    trace_id: TRACE,
    span_id: `${AGENT_SPAN.slice(0, 6)}m2`,
    parent_span_id: "",
    service: "topo-mixed",
    layer: "tool",
    start_time: minutesAgo(10),
  }),
  // plurality beats layerOrder: two `llm` spans against one `api` span
  spanRow({
    workspace_id: WORKSPACE_ID,
    trace_id: TRACE,
    span_id: `${AGENT_SPAN.slice(0, 6)}p1`,
    parent_span_id: "",
    service: "topo-plural",
    layer: "api",
    start_time: minutesAgo(10),
  }),
  spanRow({
    workspace_id: WORKSPACE_ID,
    trace_id: TRACE,
    span_id: `${AGENT_SPAN.slice(0, 6)}p2`,
    parent_span_id: "",
    service: "topo-plural",
    layer: "llm",
    start_time: minutesAgo(10),
  }),
  spanRow({
    workspace_id: WORKSPACE_ID,
    trace_id: TRACE,
    span_id: `${AGENT_SPAN.slice(0, 6)}p3`,
    parent_span_id: "",
    service: "topo-plural",
    layer: "llm",
    start_time: minutesAgo(10),
  }),

  // --- workspace A, 25h old: outside the window on BOTH reads ---
  spanRow({
    workspace_id: WORKSPACE_ID,
    trace_id: STALE_TRACE,
    span_id: `${GATEWAY_SPAN.slice(0, 6)}s1`,
    service: "topo-stale",
    layer: "api",
    start_time: minutesAgo(25 * 60),
  }),
  spanRow({
    workspace_id: WORKSPACE_ID,
    trace_id: STALE_TRACE,
    span_id: `${GATEWAY_SPAN.slice(0, 6)}s2`,
    parent_span_id: `${GATEWAY_SPAN.slice(0, 6)}s1`,
    service: "topo-ancient",
    layer: "agent",
    start_time: minutesAgo(25 * 60),
  }),

  // --- workspace B: the SAME trace_id, the SAME span_ids, the SAME service
  // names (D403). Two tenants both running a service called "gateway" is the
  // ordinary case, and it is the one that makes a leak observable: a join side
  // that forgot its workspace predicate does not draw a foreign NAME (the
  // "edges between rendered nodes" rule would hide that one) — it inflates this
  // workspace's own counts with the other tenant's calls.
  spanRow({
    workspace_id: WORKSPACE_B,
    trace_id: TRACE,
    span_id: GATEWAY_SPAN,
    service: "topo-gateway",
    layer: "api",
    start_time: minutesAgo(10),
  }),
  spanRow({
    workspace_id: WORKSPACE_B,
    trace_id: TRACE,
    span_id: AGENT_SPAN,
    parent_span_id: GATEWAY_SPAN,
    service: "topo-agent",
    layer: "agent",
    start_time: minutesAgo(10),
  }),
  // ... plus one service only B runs, so "A sees none of B" is also nameable.
  spanRow({
    workspace_id: WORKSPACE_B,
    trace_id: TRACE,
    span_id: `${GATEWAY_SPAN.slice(0, 6)}b3`,
    service: "topo-b-only",
    layer: "tool",
    start_time: minutesAgo(10),
  }),

  // --- workspace C: one service more than the cap ---
  ...CAP_SERVICES.map((service, i) =>
    spanRow({
      workspace_id: WORKSPACE_C,
      trace_id: CAP_TRACE,
      span_id: `${GATEWAY_SPAN.slice(0, 4)}c${String(i).padStart(2, "0")}`,
      service,
      start_time: minutesAgo(10),
    }),
  ),

  // --- workspace D: a root span carrying no `service.name`, and its named
  // child (D423). Its own tenant on purpose: dropped into workspace A the child
  // would have moved a layer count the probes above pin.
  spanRow({
    workspace_id: WORKSPACE_D,
    trace_id: TRACE,
    span_id: `${GATEWAY_SPAN.slice(0, 6)}d1`,
    service: "",
    start_time: minutesAgo(10),
  }),
  spanRow({
    workspace_id: WORKSPACE_D,
    trace_id: TRACE,
    span_id: `${GATEWAY_SPAN.slice(0, 6)}d2`,
    parent_span_id: `${GATEWAY_SPAN.slice(0, 6)}d1`,
    service: "topo-named",
    start_time: minutesAgo(10),
  }),
];

test("behind a caller that sent nothing, the top span's service is the entry", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);

  const { queryTopology } = await import("./topology");
  const workspace_id = `ws_itg_${randomBytes(4).toString("hex")}`;
  const other = `ws_ith_${randomBytes(4).toString("hex")}`;
  const [behind, rooted, old, shared] = Array.from({ length: 4 }, () => randomBytes(8).toString("hex"));
  const span = (trace_id: string, span_id: string, parent_span_id: string, service: string, minutes: number, ws = workspace_id) =>
    spanRow({ workspace_id: ws, trace_id, span_id, parent_span_id, service, start_time: minutesAgo(minutes) });

  await seed.insert({
    table: "spans",
    format: "JSONEachRow",
    values: [
      // `web` is the top. `agent` is under it and began earlier; `worker` lost its parent on the way.
      span(behind, "a2", "a1", "agent", 9),
      span(behind, "a1", "never-sent", "web", 8),
      span(behind, "a3", "never-sent-either", "worker", 7),
      // A real root is the entry of its trace, whatever else lost its parent.
      span(rooted, "b1", "", "gateway", 6),
      span(rooted, "b2", "never-sent", "tools", 7),
      // The trace began before the window: where it was entered is not in it.
      span(old, "c1", "never-sent", "ancient", 25 * 60),
      span(old, "c2", "c1", "batch", 5),
      // The other workspace stored this very parent. It is not ours, so `lone` is still a top.
      span(shared, "d2", "d1", "lone", 4),
      span(shared, "d1", "", "theirs", 4, other),
    ],
  });

  const entries = async (ws: string) => (await queryTopology(forWorkspace(ws))).nodes.filter((n) => n.isEntry).map((n) => n.service).sort();
  assert.deepEqual(await entries(workspace_id), ["gateway", "lone", "web"]);
  assert.deepEqual(await entries(other), ["theirs"]);
});

test("what the services call that is not a service", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);

  const { queryTopology } = await import("./topology");
  const workspace_id = `ws_itp_${randomBytes(4).toString("hex")}`;
  const other = `ws_itq_${randomBytes(4).toString("hex")}`;
  const trace_id = randomBytes(8).toString("hex");
  /** `peer` is "system name". */
  const span = (service: string, span_id: string, parent_span_id: string, peer = " ", over: { duration_ns?: string; status_code?: string; start_time?: string; workspace_id?: string; trace_id?: string } = {}) => {
    const [peer_system, peer_name] = [peer.slice(0, peer.indexOf(" ")), peer.slice(peer.indexOf(" ") + 1)];
    return spanRow({ workspace_id, trace_id, span_id, parent_span_id, service, start_time: minutesAgo(9), duration_ns: ms(10), peer_system, peer_name, ...over });
  };

  await seed.insert({
    table: "spans",
    format: "JSONEachRow",
    values: [
      span("web", "w", ""),
      // The ORM's span and the driver's inside it are one call.
      span("web", "w1", "w", "postgresql shop@db"),
      span("web", "w2", "w1", "postgresql shop@db"),
      // So are a model call and its request.
      span("web", "w3", "w", "llm anthropic"),
      span("web", "w4", "w3", "api api.anthropic.com"),
      // This host is a service. One call reached it, one did not.
      span("web", "w5", "w", "api billing.internal"),
      span("web", "w6", "w", "api billing.internal", { status_code: "error" }),
      span("billing", "b1", "w5"),
      // Its parent is a call too, but of another service.
      span("billing", "b2", "w5", "postgresql shop@db", { duration_ns: ms(50) }),
      // A queue stays, although the message led to a service.
      span("web", "w7", "w", "kafka orders"),
      span("worker", "k1", "w7"),
      span("worker", "k2", "k1", "postgresql shop@db", { duration_ns: ms(30), status_code: "error" }),
      span("worker", "k3", "k1", "api "),
      span("worker", "old", "", "redis cache", { start_time: minutesAgo(25 * 60) }),
      // The same id in another trace, where `w` is a call.
      span("web", "w", "", "kafka orders", { trace_id: other }),
      // Sent again, as a retry does. The query below it is still one.
      span("web", "w", "", "kafka orders", { trace_id: other }),
      span("worker", "k4", "w", "postgresql shop@db", { trace_id: other }),
      // The same ids elsewhere, where `w` is a call. That makes nothing of ours part of it.
      span("web", "w", "", "redis theirs", { workspace_id: other }),
      span("web", "x", "w", "redis inner", { workspace_id: other }),
      span("web", "w5", "", "api shop.example.com", { workspace_id: other }),
    ],
  });

  const map = await queryTopology(forWorkspace(workspace_id));
  const said = (m: { calls: number; errorPct: number; p95Ms: number }) => `${m.calls} calls, ${m.errorPct.toFixed(0)}% errors, p95 ${m.p95Ms.toFixed(0)}`;
  assert.deepEqual(
    Object.fromEntries(map.peers.map((p) => [`${p.system} ${p.name}`, [said(p), ...p.calledBy.map((c) => `${c.service}: ${said(c)}`)]])),
    {
      "postgresql shop@db": [
        "4 calls, 25% errors, p95 47",
        "worker: 2 calls, 50% errors, p95 29",
        "billing: 1 calls, 0% errors, p95 50",
        "web: 1 calls, 0% errors, p95 10",
      ],
      "api ": ["1 calls, 0% errors, p95 10", "worker: 1 calls, 0% errors, p95 10"],
      "kafka orders": ["3 calls, 0% errors, p95 10", "web: 3 calls, 0% errors, p95 10"],
      "llm anthropic": ["1 calls, 0% errors, p95 10", "web: 1 calls, 0% errors, p95 10"],
    },
  );
  assert.equal(map.peers[0].callsPerMin, 4 / WINDOW_MINUTES);
  assert.equal(map.totalPeers, 4);
  assert.deepEqual(
    map.edges.map((e) => [e.from, e.to, e.calls]).sort(),
    [["web", "billing", 2], ["web", "worker", 3]],
  );

  const theirs = await queryTopology(forWorkspace(other));
  assert.deepEqual(theirs.peers.map((p) => p.name).sort(), ["shop.example.com", "theirs"]);
});

test("the busiest PEER_CAP systems are drawn with every caller, and the total counts them all", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);

  const { queryTopology } = await import("./topology");
  const workspace_id = `ws_itr_${randomBytes(4).toString("hex")}`;
  const trace_id = randomBytes(8).toString("hex");
  const systems = PEER_CAP * 10 + 30; // more than one read brings back
  const values = Array.from({ length: systems }, (_, i) => {
    const call = (service: string, n: number) =>
      spanRow({ workspace_id, trace_id, span_id: `${service}-${i}-${n}`, service, start_time: minutesAgo(5), peer_system: "redis", peer_name: `r${String(i).padStart(3, "0")}` });
    return i < 2 ? [call("web", 1), call("web", 2), call("rare", 1)] : [call("web", 1)];
  }).flat();
  await seed.insert({ table: "spans", format: "JSONEachRow", values });

  const { peers, totalPeers } = await queryTopology(forWorkspace(workspace_id));
  assert.equal(peers.length, PEER_CAP);
  assert.equal(totalPeers, systems);
  assert.deepEqual(peers.slice(0, 3).map((p) => [p.name, p.calls, p.calledBy.map((c) => c.service)]), [
    ["r000", 3, ["web", "rare"]],
    ["r001", 3, ["web", "rare"]],
    ["r002", 1, ["web"]],
  ]);
});

test("the span topology (D396) against a seeded ClickHouse", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);

  const { queryTopology } = await import("./topology");
  await seed.insert({ table: "spans", format: "JSONEachRow", values: FIXTURE });

  const topology = await queryTopology(forWorkspace(WORKSPACE_ID));
  const node = (service: string) => topology.nodes.find((n) => n.service === service);

  await t.test("a node per service that sent a span, with its rates over the window", () => {
    assert.deepEqual(
      [...topology.nodes.map((n) => n.service)].sort(),
      ["topo-agent", "topo-gateway", "topo-mixed", "topo-plural"],
      "the node set is the window's services — no more, no fewer",
    );
    assert.deepEqual(node("topo-gateway"), {
      service: "topo-gateway",
      layer: "api",
      spans: 1,
      spansPerMin: 1 / WINDOW_MINUTES,
      errorPct: 0,
      p95Ms: 300,
      isEntry: true,
    });
    const agent = node("topo-agent")!;
    assert.equal(agent.spans, 3);
    assert.equal(agent.p95Ms, 200, "every agent span ran 200ms, so p95 is exactly 200");
    assert.equal(agent.errorPct.toFixed(2), (100 / 3).toFixed(2), "1 error span in 3");
    assert.equal(agent.isEntry, false, "every agent span has a parent — it is not an entry point");
  });

  await t.test("the layer is the plurality of the service's spans, ties broken by layerOrder", () => {
    assert.equal(node("topo-plural")!.layer, "llm", "two llm spans beat one api span");
    assert.equal(node("topo-mixed")!.layer, "tool", "one llm and one tool tie; tool precedes llm in layerOrder");
  });

  await t.test("an edge is a cross-service parent/child in one trace, carrying the child's error rate", () => {
    assert.deepEqual(topology.edges, [
      {
        from: "topo-gateway",
        to: "topo-agent",
        calls: 2,
        callsPerMin: 2 / WINDOW_MINUTES,
        errorPct: 50,
      },
    ]);
  });

  await t.test("a parent/child pair inside ONE service draws no edge", () => {
    assert.equal(
      topology.edges.some((e) => e.from === e.to),
      false,
      "topo-agent -> topo-agent is a call the map must not invent a hop for",
    );
  });

  await t.test("a 25h-old span is outside the window — no node, and no edge either", () => {
    assert.equal(node("topo-stale"), undefined);
    assert.equal(node("topo-ancient"), undefined);
    assert.equal(
      topology.edges.some((e) => e.from === "topo-stale" || e.to === "topo-ancient"),
      false,
      "the linked 25h-old pair must not survive the edge read's bound",
    );
  });

  await t.test("totalServices counts the window's services, and nodeCap states the cap applied", () => {
    assert.equal(topology.totalServices, 4);
    assert.equal(topology.nodeCap, 40);
  });

  // D423(a): a span with no `service.name` does not name a service — the rule
  // `trace_summaries_mv` already applies, now applied to the map. NODES_SQL's
  // `service != ''` is the load-bearing half: without it this tenant reports a
  // nameless node and a totalServices of 2 that `/app/services` disagrees with.
  // The absent edge is over-determined — the edge read's own `service != ''`
  // drops the unnamed parent before the join, AND `queryTopology` draws edges
  // only between RENDERED nodes — so removing either edge-side predicate alone
  // leaves this green.
  await t.test("a span with no service name is not a service: no node, no edge, no place in the total", async () => {
    const unnamed = await queryTopology(forWorkspace(WORKSPACE_D));
    assert.deepEqual(
      unnamed.nodes.map((n) => n.service),
      ["topo-named"],
      "the unnamed root is not a node; its named child is",
    );
    assert.deepEqual(unnamed.edges, [], "no hop is drawn out of a service the map will not name");
    assert.equal(unnamed.totalServices, 1, "the D402 banner counts named services only");
  });

  // D402: the banner's N is the engine's, computed in the same statement. Under
  // the cap the two numbers are equal and prove nothing — this is the tenant
  // where they differ.
  await t.test("over the cap: NODE_CAP nodes by span volume, and a total that still counts them all", async () => {
    const capped = await queryTopology(forWorkspace(WORKSPACE_C));
    assert.equal(capped.nodes.length, NODE_CAP, "the cap is applied by the engine, not by the caller");
    assert.equal(
      capped.totalServices,
      NODE_CAP + 1,
      "count() OVER () must count the window's services, never the rows the LIMIT left",
    );
    assert.equal(
      capped.nodes.some((n) => n.service === CAP_SERVICES[NODE_CAP]),
      false,
      "every service ties at one span, so the ORDER BY's `service ASC` drops the last name",
    );
  });

  // D403: the leak class this module could reintroduce. Workspace B holds the
  // same (trace_id, span_id) pair under the same service names, so an unscoped
  // PARENT side gives A's two children a second parent to match (calls 4, not
  // 2) and an unscoped CHILD side hands A workspace B's call as well (calls 3,
  // error rate 33%, not 2 and 50%). Both are proven by the numbers asserted
  // above and below, and neither can hide behind the rendered-nodes filter.
  await t.test("no join side crosses tenants, though both hold the same trace_id, span_ids and service names", async () => {
    assert.equal(
      topology.nodes.some((n) => n.service === "topo-b-only"),
      false,
      "workspace A read a service only workspace B runs",
    );

    const other = await queryTopology(forWorkspace(WORKSPACE_B));
    assert.deepEqual(
      other.nodes.map((n) => n.service).sort(),
      ["topo-agent", "topo-b-only", "topo-gateway"],
      "workspace B must see its own three services and nothing of A's",
    );
    assert.equal(other.nodes.find((n) => n.service === "topo-agent")!.spans, 1, "A's 3 agent spans are not B's");
    // Control: B's own cross-service hop DOES resolve — the counts above are a
    // scoped read, not a join that happens to match nothing.
    assert.deepEqual(other.edges, [
      {
        from: "topo-gateway",
        to: "topo-agent",
        calls: 1,
        callsPerMin: 1 / WINDOW_MINUTES,
        errorPct: 0,
      },
    ]);
  });
});
