import "server-only";
import { layerOrder } from "@/lib/layers";
import {
  NODE_CAP,
  PEER_CAP,
  WINDOW_HOURS,
  WINDOW_MINUTES,
  type PeerCalls,
  type Topology,
  type TopologyEdge,
  type TopologyNode,
} from "@/lib/topology-types";
import type { Layer } from "@/lib/types";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { topSpansInWindow, topSpansInWindowPg } from "@/server/queries/trace-roots";
import { forStore } from "@/server/telemetry-store";

/** A span carrying no `service.name` does not name a service — the `trace_summaries_mv`'s own rule (`groupUniqArrayIf(toString(service), service != '')`), applied to the map (D423). */
const NAMED_SERVICE = "service != ''";

/**
 * The service map's reads over `obstack.spans` (D396). No range argument
 * (D394): the window is `WINDOW_HOURS`, bound as a parameter so the surface and
 * the query cannot state different windows.
 *
 * The plurality layer is computed IN SQL from the layer counts of the service's
 * own spans, with `layerOrder` bound as an array parameter rather than restated
 * here — `lib/layers.ts` stays the one definition of that order, and the tie
 * rule ("plurality, then `layerOrder`") is one `arraySort` key: `-count` first,
 * then the layer's position in the bound array. The `sumMap` expression appears
 * twice because a SELECT-list alias is not visible to a sibling expression on
 * this engine (measured on clickhouse-server 26.3.17.110: `Unknown expression
 * or function identifier 'layer_counts'`).
 *
 * `count() OVER ()` is the D402 banner's true N: window functions are evaluated
 * after GROUP BY and before LIMIT, so it counts the services in the window, not
 * the rows that survived the cap (measured on the pinned engine — the same
 * statement at LIMIT 1 and LIMIT 40 reports the same total).
 */
const NODES_SQL = `
SELECT
    service,
    toString(count())                                               AS spans,
    toString(countIf(status_code = 'error'))                        AS error_spans,
    ifNotFinite(quantile(0.95)(duration_ns) / 1e6, 0)               AS p95_ms,
    countIf(parent_span_id = '') > 0                                AS is_entry,
    arraySort(
        x -> (-x.2, indexOf({layer_order:Array(String)}, x.1)),
        arrayZip(
            sumMap([toString(layer)], [toUInt64(1)]).1,
            sumMap([toString(layer)], [toUInt64(1)]).2
        )
    )[1].1                                                          AS layer,
    toString(count() OVER ())                                       AS total_services
FROM obstack.spans
WHERE workspace_id = {workspace_id:String}
  AND start_time >= now() - toIntervalHour({window_hours:UInt32})
  AND ${NAMED_SERVICE}
GROUP BY service
ORDER BY count() DESC, service ASC
LIMIT {node_cap:UInt32}`;

/**
 * The edge read: a parent span and a child span in the SAME trace whose
 * services differ. Both sides are their own scoped subquery, and D403 is why
 * they are written this way — `runScoped`'s tripwire is satisfied by ONE
 * `{workspace_id:` occurrence, so a self-join with only the child side bound
 * would happily match another tenant's parent span carrying the same
 * `(trace_id, span_id)` and draw an edge into a service this workspace has
 * never run. Each side filters to the workspace and the window BEFORE the join;
 * `topology.integration.test.ts` seeds exactly that colliding pair in two
 * workspaces and proves neither sees the other.
 *
 * An INNER join is the contract: an edge exists only when both spans are in the
 * store, so an uninstrumented hop draws nothing rather than a guessed link.
 *
 * `via` is the API that the caller's span named. It turned out to be the callee, and
 * is no box of its own (`queryTopology`).
 */
const EDGES_SQL = `
SELECT
    p.service                                              AS from_service,
    c.service                                              AS to_service,
    if(p.peer_system = 'api', toString(p.peer_name), NULL) AS via,
    toString(count())                                      AS calls,
    toString(countIf(c.status_code = 'error'))             AS error_calls
FROM (
    SELECT trace_id, parent_span_id, service, status_code
    FROM obstack.spans
    WHERE workspace_id = {workspace_id:String}
      AND start_time >= now() - toIntervalHour({window_hours:UInt32})
      AND parent_span_id != ''
      AND ${NAMED_SERVICE}
) AS c
INNER JOIN (
    SELECT trace_id, span_id, service, peer_system, peer_name
    FROM obstack.spans
    WHERE workspace_id = {workspace_id:String}
      AND start_time >= now() - toIntervalHour({window_hours:UInt32})
      AND ${NAMED_SERVICE}
) AS p
ON c.trace_id = p.trace_id AND c.parent_span_id = p.span_id
WHERE c.service != p.service
GROUP BY from_service, to_service, via
ORDER BY count() DESC, from_service ASC, to_service ASC, via ASC`;

/** The same two reads on Postgres; `mode()` is the plurality layer, as in `services.ts`. */
const NODES_SQL_PG = `
SELECT
    service,
    count(*)::text                                                         AS spans,
    (count(*) FILTER (WHERE status_code = 'error'))::text                  AS error_spans,
    percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ns) / 1e6        AS p95_ms,
    bool_or(parent_span_id = '')::int                                      AS is_entry,
    ({layer_order:Array(String)})[mode() WITHIN GROUP (
        ORDER BY array_position({layer_order:Array(String)}, layer::text))] AS layer,
    (count(*) OVER ())::text                                               AS total_services
FROM telemetry.spans
WHERE workspace_id = {workspace_id:String}
  AND start_time >= telemetry.seconds_ago({window_hours:UInt32} * 3600)
  AND ${NAMED_SERVICE}
GROUP BY service
ORDER BY count(*) DESC, service ASC
LIMIT {node_cap:UInt32}`;

/** One pass over the spans, each then matched with its parent. `trace-roots.ts` says why it is a full join. */
const EDGES_SQL_PG = `
WITH span AS MATERIALIZED (
    SELECT trace_id, span_id, nullif(parent_span_id, '') AS parent_span_id, service, status_code,
           CASE WHEN peer_system = 'api' THEN peer_name END AS api
    FROM telemetry.spans
    WHERE workspace_id = {workspace_id:String}
      AND start_time >= telemetry.seconds_ago({window_hours:UInt32} * 3600)
      AND ${NAMED_SERVICE}
)
SELECT
    p.service                                                AS from_service,
    c.service                                                AS to_service,
    p.api                                                    AS via,
    count(*)::text                                           AS calls,
    (count(*) FILTER (WHERE c.status_code = 'error'))::text  AS error_calls
FROM span AS c
FULL JOIN span AS p ON p.trace_id = c.trace_id AND p.span_id = c.parent_span_id
WHERE coalesce(c.service != p.service, false)
GROUP BY from_service, to_service, via
ORDER BY count(*) DESC, from_service ASC, to_service ASC, via ASC`;

/**
 * What the services call that is not a service: a row per system, with `service` '',
 * and one per system and caller. Both come from the calls themselves, because a p95
 * cannot be made of other p95s. A call inside another call of the same service is part
 * of it: the HTTP request of a model call, the driver under an ORM.
 */
const ranked = (grouped: string) => `
SELECT system, name, service, calls, error_calls, p95_ms, total
FROM (
    SELECT *, dense_rank() OVER (ORDER BY system_calls DESC, system ASC, name ASC) AS place
    FROM (
        SELECT *,
            max(calls) OVER (PARTITION BY system, name)         AS system_calls,
            sum(CASE WHEN service = '' THEN 1 ELSE 0 END) OVER () AS total
        FROM (${grouped}) AS grouped
    ) AS counted
) AS placed
WHERE place <= {peer_limit:UInt32}
ORDER BY place ASC, calls DESC, service ASC`;

const PEERS_SQL = ranked(`
            SELECT
                toString(peer_system)                             AS system,
                toString(peer_name)                               AS name,
                toString(spans.service)                           AS service,
                count()                                           AS calls,
                countIf(status_code = 'error')                    AS error_calls,
                ifNotFinite(quantile(0.95)(duration_ns) / 1e6, 0) AS p95_ms
            FROM obstack.spans AS spans
            WHERE workspace_id = {workspace_id:String}
              AND start_time >= now() - toIntervalHour({window_hours:UInt32})
              AND ${NAMED_SERVICE}
              AND peer_system != ''
              AND (trace_id, parent_span_id, spans.service) NOT IN (
                  SELECT trace_id, span_id, service
                  FROM obstack.spans
                  WHERE workspace_id = {workspace_id:String}
                    AND start_time >= now() - toIntervalHour({window_hours:UInt32})
                    AND peer_system != ''
              )
            GROUP BY GROUPING SETS ((system, name), (system, name, service))
        `);
/** A full join for the reason in `trace-roots.ts`, over the calls alone. */
const PEERS_SQL_PG = `
WITH call AS MATERIALIZED (
    SELECT trace_id, span_id, nullif(parent_span_id, '') AS parent_span_id, service, status_code, duration_ns,
           peer_system, peer_name
    FROM telemetry.spans
    WHERE workspace_id = {workspace_id:String}
      AND start_time >= telemetry.seconds_ago({window_hours:UInt32} * 3600)
      AND ${NAMED_SERVICE}
      AND peer_system != ''
)${ranked(`
            SELECT
                c.peer_system                                                     AS system,
                c.peer_name                                                       AS name,
                coalesce(c.service, '')                                           AS service,
                count(*)::int                                                     AS calls,
                (count(*) FILTER (WHERE c.status_code = 'error'))::int            AS error_calls,
                percentile_cont(0.95) WITHIN GROUP (ORDER BY c.duration_ns) / 1e6 AS p95_ms
            FROM call AS c
            FULL JOIN call AS p ON p.trace_id = c.trace_id AND p.span_id = c.parent_span_id AND p.service = c.service
            WHERE coalesce(c.service, '') != '' AND p.span_id IS NULL
            GROUP BY GROUPING SETS ((c.peer_system, c.peer_name), (c.peer_system, c.peer_name, c.service))
        `)}`;

/** More than are shown, because some turn out to be the workspace's own services. */
const PEER_LIMIT = 10 * PEER_CAP;

/**
 * Where traffic enters when its caller sent nothing: the services of the top spans
 * of traces without a root (`trace-roots.ts`). A read of its own beside the node
 * read, because the nodes are counted in one pass that knows no traces.
 */
const ENTRY_SQL = `
SELECT DISTINCT toString(service) AS service
FROM (${topSpansInWindow("service", "{window_hours:UInt32}")}
)`;
const ENTRY_SQL_PG = `
SELECT DISTINCT service
FROM (${topSpansInWindowPg("service", "{window_hours:UInt32}")}
) AS entries`;

interface NodeRow {
  service: string;
  spans: string;
  error_spans: string;
  p95_ms: number;
  /** UInt8 over the wire. */
  is_entry: number;
  /** `toString` of the `layer` Enum8 — always one of the six `Layer` members. */
  layer: Layer;
  total_services: string;
}

interface EdgeRow {
  from_service: string;
  to_service: string;
  /** The API the caller's span named, if it called one. */
  via: string | null;
  calls: string;
  error_calls: string;
}

interface PeerRow {
  system: string;
  name: string;
  /** '' on the row of the system itself. */
  service: string;
  calls: string | number;
  error_calls: string | number;
  p95_ms: number;
  total: string | number;
}

const pct = (part: number, whole: number): number => (whole === 0 ? 0 : (part / whole) * 100);

/** The scope is the only parameter (D113/D394): no workspace to name, no range to pass. */
export async function queryTopology(ch: ScopedClickHouse): Promise<Topology> {
  const params = { window_hours: WINDOW_HOURS, node_cap: NODE_CAP, layer_order: layerOrder };
  const [nodeRows, edgeRows, entryRows, peerRows] = await Promise.all([
    ch.queryRows<NodeRow>(forStore(NODES_SQL, NODES_SQL_PG), params),
    ch.queryRows<EdgeRow>(forStore(EDGES_SQL, EDGES_SQL_PG), params),
    ch.queryRows<{ service: string }>(forStore(ENTRY_SQL, ENTRY_SQL_PG), params),
    ch.queryRows<PeerRow>(forStore(PEERS_SQL, PEERS_SQL_PG), { window_hours: WINDOW_HOURS, peer_limit: PEER_LIMIT }),
  ]);
  const entries = new Set(entryRows.map((row) => row.service));

  const nodes: TopologyNode[] = nodeRows.map((row) => {
    const spans = Number(row.spans);
    return {
      service: row.service,
      layer: row.layer,
      spans,
      spansPerMin: spans / WINDOW_MINUTES,
      errorPct: pct(Number(row.error_spans), spans),
      p95Ms: row.p95_ms,
      isEntry: row.is_entry === 1 || entries.has(row.service),
    };
  });

  // D396: the edges shown are those between the services shown. A service the
  // cap dropped takes its edges with it rather than leaving a line to nowhere.
  const rendered = new Set(nodes.map((n) => n.service));
  // One edge has a row for each API name its calls went by.
  const summed = new Map<string, { from: string; to: string; calls: number; errors: number }>();
  for (const row of edgeRows) {
    if (!rendered.has(row.from_service) || !rendered.has(row.to_service)) continue;
    const key = JSON.stringify([row.from_service, row.to_service]);
    const edge = summed.get(key) ?? { from: row.from_service, to: row.to_service, calls: 0, errors: 0 };
    edge.calls += Number(row.calls);
    edge.errors += Number(row.error_calls);
    summed.set(key, edge);
  }
  const edges: TopologyEdge[] = [...summed.values()]
    .sort((a, b) => b.calls - a.calls || a.from.localeCompare(b.from) || a.to.localeCompare(b.to))
    .map(({ from, to, calls, errors }) => ({
      from,
      to,
      calls,
      callsPerMin: calls / WINDOW_MINUTES,
      errorPct: pct(errors, calls),
    }));

  // An API that is one of the workspace's own services: a call to it led to that
  // service's span, or it goes by the service's name. It is on the map already.
  const own = new Set(
    [...nodeRows.map((r) => r.service), ...edgeRows.flatMap((r) => [r.from_service, r.to_service, r.via])].map((s) => s?.toLowerCase()),
  );
  const isOwn = (row: PeerRow) => row.system === "api" && own.has(row.name.toLowerCase());
  const measured = (row: PeerRow): Omit<PeerCalls, "service"> => {
    const calls = Number(row.calls);
    return { calls, callsPerMin: calls / WINDOW_MINUTES, errorPct: pct(Number(row.error_calls), calls), p95Ms: row.p95_ms };
  };
  const systems = peerRows.filter((row) => row.service === "");
  const peers = systems
    .filter((row) => !isOwn(row))
    .map((row) => ({
      system: row.system,
      name: row.name,
      ...measured(row),
      calledBy: peerRows
        .filter((r) => r.system === row.system && r.name === row.name && rendered.has(r.service))
        .map((r) => ({ service: r.service, ...measured(r) })),
    }))
    .filter((peer) => peer.calledBy.length > 0)
    .slice(0, PEER_CAP);

  return {
    nodes,
    edges,
    // Every row carries the same pre-cap total; with no services at all there is
    // no row to carry it, and the total is 0.
    totalServices: Number(nodeRows[0]?.total_services ?? 0),
    nodeCap: NODE_CAP,
    peers,
    totalPeers: Number(peerRows[0]?.total ?? 0) - systems.filter(isOwn).length,
    peerCap: PEER_CAP,
  };
}
