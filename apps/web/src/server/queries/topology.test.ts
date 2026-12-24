import assert from "node:assert/strict";
import test from "node:test";
import { layerOrder } from "@/lib/layers";
import { NODE_CAP, PEER_CAP, peerLabel, WINDOW_HOURS, WINDOW_MINUTES } from "@/lib/topology-types";
import { forWorkspace } from "@/server/clickhouse";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { queryTopology } from "./topology";

// run with: npm test --workspace apps/web -- topology
//
// Hermetic (D96/D113), the metrics.test.ts pair to
// topology.integration.test.ts: nothing here needs a live ClickHouse. What a
// fake `ScopedClickHouse` CAN prove is what the query layer sends and how it
// maps what comes back; what the SQL actually computes is the seeded half's.

// ---- unscoped-SQL tripwire, proven red for this module's table -------------
//
// `runScoped` (clickhouse.ts) is the ONE mechanism, already proven generically
// in tenancy.test.ts; this proves it still bites for the statements this
// module introduces over `obstack.spans`.

test("tripwire: a bare SELECT against obstack.spans is refused before any query runs", async () => {
  const ch = forWorkspace("ws_topology_tripwire");
  await assert.rejects(
    ch.queryRows("SELECT service, count() FROM obstack.spans GROUP BY service"),
    /refusing unscoped SQL/,
  );
});

// ---- what the query layer sends (D113: no query names a workspace) ---------

type Call = { sql: string; params: Record<string, unknown> };

function recorder(rowsFor: (sql: string) => unknown[]): { ch: ScopedClickHouse; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    ch: {
      async queryRows<Row>(sql: string, params: Record<string, unknown> = {}): Promise<Row[]> {
        calls.push({ sql, params });
        return rowsFor(sql) as Row[];
      },
    },
  };
}

const isEdgeSql = (sql: string) => sql.includes("INNER JOIN");
const isEntrySql = (sql: string) => sql.includes("SELECT DISTINCT");
const isPeerSql = (sql: string) => sql.includes("GROUPING SETS");
/** Rows for the node and edge reads; the other two find nothing. */
const nodesAndEdges = (nodes: unknown[], edges: unknown[] = []) => (sql: string) =>
  isEdgeSql(sql) ? edges : isEntrySql(sql) || isPeerSql(sql) ? [] : nodes;

const nodeRow = (over: Record<string, unknown> = {}) => ({
  service: "gateway",
  spans: "1440",
  error_spans: "0",
  p95_ms: 12,
  is_entry: 1,
  layer: "api",
  total_services: "2",
  ...over,
});

test("every read is scoped, bounded to the one 24h window, and name no workspace of their own", async () => {
  const { ch, calls } = recorder(() => []);
  await queryTopology(ch);

  assert.equal(calls.length, 4, "the map is four reads: nodes, edges, entries and peers");
  for (const call of calls) {
    assert.ok(call.sql.includes("{workspace_id:"), "a statement carried no workspace placeholder");
    assert.ok(
      !("workspace_id" in call.params),
      "the scope is the only thing allowed to bind a workspace_id (D113)",
    );
    assert.ok(
      call.sql.includes("toIntervalHour({window_hours:UInt32})"),
      "every read is bounded by the contract's window, bound as a parameter",
    );
    assert.equal(call.params.window_hours, WINDOW_HOURS, "the bound window is the contract's 24h");
    assert.ok(!call.sql.includes("FINAL"), "spans is a plain MergeTree — nothing here may use FINAL");
  }
});

// D403: `runScoped`'s tripwire is satisfied by ONE `{workspace_id:` in the
// statement, so a self-join carrying the predicate on the child side alone
// passes the runtime guard and still matches another tenant's parent span. No
// runtime mechanism can catch that; this SQL-text assertion and the seeded
// cross-tenant probe in topology.integration.test.ts are what do.
test("D403: BOTH sides of the self-join carry the workspace predicate", async () => {
  const { ch, calls } = recorder(() => []);
  await queryTopology(ch);

  const edges = calls.find((c) => isEdgeSql(c.sql));
  assert.ok(edges, "no self-join statement was issued");
  assert.equal(
    (edges.sql.match(/\{workspace_id:/g) ?? []).length,
    2,
    "one occurrence satisfies runScoped's tripwire while the other join side reads every tenant (D403)",
  );
  assert.equal(
    (edges.sql.match(/toIntervalHour\(\{window_hours:UInt32\}\)/g) ?? []).length,
    2,
    "both join sides must also be bounded to the window",
  );
  assert.ok(
    edges.sql.includes("c.service != p.service"),
    "an edge is a call between DIFFERENT services",
  );
  assert.ok(
    edges.sql.includes("c.parent_span_id = p.span_id") && edges.sql.includes("c.trace_id = p.trace_id"),
    "the join is parent/child within one trace",
  );
});

test("every side of the entry read is scoped and bounded, and its services are entries too", async () => {
  const { ch, calls } = recorder((sql) =>
    isEntrySql(sql) ? [{ service: "web" }, { service: "beyond-the-cap" }] : nodesAndEdges([nodeRow({ service: "web", is_entry: 0 }), nodeRow({ service: "db", is_entry: 0 })])(sql),
  );
  const { nodes } = await queryTopology(ch);
  assert.deepEqual(nodes.map((n) => [n.service, n.isEntry]), [["web", true], ["db", false]]);
  const { sql } = calls.find((c) => isEntrySql(c.sql))!;
  const reads = (sql.match(/FROM obstack\./g) ?? []).length;
  assert.equal(reads, 4);
  assert.equal((sql.match(/\{workspace_id:/g) ?? []).length, reads);
  assert.equal((sql.match(/now\(\) - toIntervalHour\(\{window_hours:UInt32\}\)/g) ?? []).length, 6, "both span reads, and each summaries read twice");
});

test("the node read caps at NODE_CAP by span count and asks the engine for the pre-cap total", async () => {
  const { ch, calls } = recorder(() => []);
  await queryTopology(ch);
  const nodes = calls.find((c) => !isEdgeSql(c.sql));
  assert.ok(nodes);
  assert.ok(nodes.sql.includes("LIMIT {node_cap:UInt32}"), "the cap is bound, never interpolated");
  assert.equal(nodes.params.node_cap, NODE_CAP);
  assert.ok(nodes.sql.includes("ORDER BY count() DESC"), "the cap ranks by span volume (D402)");
  assert.ok(nodes.sql.includes("count() OVER ()"), "the banner's N is computed in the same query");
  assert.deepEqual(
    nodes.params.layer_order,
    layerOrder,
    "the layer tie-break reads lib/layers.ts rather than restating the order in SQL",
  );
});

// ---- how the rows are mapped (D396's arithmetic) ---------------------------

test("rows map to the contract exactly: rates over the window, the child's error rate on the edge", async () => {
  const { ch } = recorder(
    nodesAndEdges(
      [
        nodeRow({ service: "gateway", spans: "1440", error_spans: "144", p95_ms: 328, is_entry: 1 }),
        nodeRow({ service: "agent", spans: "720", error_spans: "0", p95_ms: 40, is_entry: 0, layer: "agent" }),
      ],
      // The same edge, by the two names its calls went by.
      [
        { from_service: "gateway", to_service: "agent", via: "agent.internal", calls: "700", error_calls: "70" },
        { from_service: "gateway", to_service: "agent", via: null, calls: "20", error_calls: "2" },
      ],
    ),
  );

  const topology = await queryTopology(ch);

  assert.deepEqual(topology.nodes, [
    {
      service: "gateway",
      layer: "api",
      spans: 1440,
      spansPerMin: 1440 / WINDOW_MINUTES,
      errorPct: 10,
      p95Ms: 328,
      isEntry: true,
    },
    {
      service: "agent",
      layer: "agent",
      spans: 720,
      spansPerMin: 720 / WINDOW_MINUTES,
      errorPct: 0,
      p95Ms: 40,
      isEntry: false,
    },
  ]);
  assert.deepEqual(topology.edges, [
    { from: "gateway", to: "agent", calls: 720, callsPerMin: 720 / WINDOW_MINUTES, errorPct: 10 },
  ]);
  assert.equal(topology.nodeCap, NODE_CAP);
});

test("totalServices is the engine's pre-cap count, never the number of rows that survived it", async () => {
  const { ch } = recorder(
    nodesAndEdges([nodeRow({ service: "a", total_services: "77" }), nodeRow({ service: "b", total_services: "77" })]),
  );
  const topology = await queryTopology(ch);
  assert.equal(topology.totalServices, 77);
  assert.equal(topology.nodes.length, 2);
});

test("an edge naming a service the cap dropped is not drawn (D396: edges are between rendered nodes)", async () => {
  const { ch } = recorder(
    nodesAndEdges(
      [nodeRow({ service: "gateway" }), nodeRow({ service: "agent", layer: "agent" })],
      [
        { from_service: "gateway", to_service: "agent", via: null, calls: "10", error_calls: "0" },
        { from_service: "gateway", to_service: "capped-out", via: null, calls: "9", error_calls: "9" },
        { from_service: "capped-out", to_service: "agent", via: null, calls: "8", error_calls: "0" },
      ],
    ),
  );
  const topology = await queryTopology(ch);
  assert.deepEqual(
    topology.edges.map((e) => `${e.from}->${e.to}`),
    ["gateway->agent"],
  );
});

test("a workspace that has sent nothing answers empty, never a fabricated node", async () => {
  const { ch } = recorder(() => []);
  assert.deepEqual(await queryTopology(ch), {
    nodes: [],
    edges: [],
    totalServices: 0,
    nodeCap: NODE_CAP,
    peers: [],
    totalPeers: 0,
    peerCap: PEER_CAP,
  });
});

// ---- what a service calls that is not a service -----------------------------

const peerRow = (system: string, name: string, service: string, over: Record<string, unknown> = {}) => ({
  system,
  name,
  service,
  calls: "10",
  error_calls: "0",
  p95_ms: 5,
  total: "1",
  ...over,
});

const withPeers = (peers: unknown[], edges: unknown[] = []) =>
  recorder((sql) =>
    isPeerSql(sql) ? peers : nodesAndEdges([nodeRow({ service: "web" }), nodeRow({ service: "Billing" })], edges)(sql),
  ).ch;

test("both reads of the calls are scoped, bounded and capped", async () => {
  const { ch, calls } = recorder(() => []);
  await queryTopology(ch);
  const { sql, params } = calls.find((c) => isPeerSql(c.sql))!;
  assert.equal((sql.match(/FROM obstack\.spans/g) ?? []).length, 2);
  assert.equal((sql.match(/\{workspace_id:/g) ?? []).length, 2);
  assert.equal((sql.match(/now\(\) - toIntervalHour\(\{window_hours:UInt32\}\)/g) ?? []).length, 2);
  assert.ok(sql.includes("place <= {peer_limit:UInt32}"));
  assert.ok((params.peer_limit as number) > PEER_CAP, "room for those that turn out to be services");
});

test("a database is one peer with the services that call it, in its callers' numbers", async () => {
  const { peers, totalPeers } = await queryTopology(
    withPeers([
      peerRow("postgresql", "shop@db", "", { calls: "1440", error_calls: "144", p95_ms: 12 }),
      peerRow("postgresql", "shop@db", "web", { calls: "720", error_calls: "144", p95_ms: 20 }),
      peerRow("postgresql", "shop@db", "Billing", { calls: "700", p95_ms: 3 }),
      peerRow("postgresql", "shop@db", "beyond-the-cap", { calls: "20" }),
    ]),
  );
  assert.equal(totalPeers, 1);
  assert.deepEqual(peers, [
    {
      system: "postgresql",
      name: "shop@db",
      calls: 1440,
      callsPerMin: 1440 / WINDOW_MINUTES,
      errorPct: 10,
      p95Ms: 12,
      calledBy: [
        { service: "web", calls: 720, callsPerMin: 720 / WINDOW_MINUTES, errorPct: 20, p95Ms: 20 },
        { service: "Billing", calls: 700, callsPerMin: 700 / WINDOW_MINUTES, errorPct: 0, p95Ms: 3 },
      ],
    },
  ]);
});

test("an API that is one of the workspace's own services is no second box", async () => {
  const both = (system: string, name: string) => [
    peerRow(system, name, "", { total: "6" }),
    peerRow(system, name, "web", { total: "6" }),
  ];
  const { peers, totalPeers } = await queryTopology(
    withPeers(
      [
        ...both("api", "agent.internal"), // a call to it led to the agent's span
        ...both("api", "billing"), // it goes by the service's name
        ...both("api", "api.stripe.com"),
        ...both("api", ""), // an address without a name
        ...both("kafka", "agent.internal"), // a topic keeps its box
        ...both("postgresql", "billing"),
      ],
      [
        { from_service: "web", to_service: "agent", via: "agent.internal", calls: "9", error_calls: "0" },
        { from_service: "web", to_service: "Billing", via: null, calls: "9", error_calls: "0" },
      ],
    ),
  );
  assert.deepEqual(peers.map((p) => `${p.system} ${p.name}`), ["api api.stripe.com", "api ", "kafka agent.internal", "postgresql billing"]);
  assert.equal(totalPeers, 4);
  assert.deepEqual(peers.map(peerLabel), ["api.stripe.com", "IP addresses", "agent.internal", "billing"]);
});

test("no more than PEER_CAP peers are drawn, and none that only a hidden service calls", async () => {
  const total = String(PEER_CAP + 6);
  const { peers, totalPeers } = await queryTopology(
    withPeers([
      peerRow("redis", "hidden", "", { total }),
      peerRow("redis", "hidden", "beyond-the-cap", { total }),
      ...Array.from({ length: PEER_CAP + 5 }, (_, i) => [
        peerRow("api", `host-${i}`, "", { total }),
        peerRow("api", `host-${i}`, "web", { total }),
      ]).flat(),
    ]),
  );
  assert.equal(peers.length, PEER_CAP);
  assert.equal(peers[0].name, "host-0");
  assert.equal(totalPeers, PEER_CAP + 6);
});
