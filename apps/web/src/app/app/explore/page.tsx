import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { ExploreLive } from "@/components/explore/ExploreLive";
import { ExploreMock } from "@/components/explore/ExploreMock";
import { VALID_AGGS, type MetricAgg, type MetricRange, type MetricSeriesQuery } from "@/lib/metrics-types";
import { forWorkspace } from "@/server/clickhouse";
import { dataMode } from "@/server/data";
import { listDashboards } from "@/server/dashboards";
import { queryRows } from "@/server/postgres";
import { listMetricCatalog, queryMetricSeries } from "@/server/queries/metrics";
import { getSessionContext } from "@/server/session";
import { activeSeriesCount, SERIES_CAP } from "./series-cap";

export const metadata: Metadata = { title: "Explore metrics — obstack" };

const RANGES: MetricRange[] = ["1h", "6h", "24h"];
const isRange = (v: unknown): v is MetricRange => RANGES.includes(v as MetricRange);

/**
 * Explore, live-wired (D367): a server component branching on `dataMode` (the
 * `connections/page.tsx:36` idiom), never the `data.ts` facade — the live
 * branch reads T6's frozen contract directly and feeds `ExploreLive` nothing
 * but resolved, server-fetched props. The mock branch renders `ExploreMock`
 * verbatim, with zero props, so the rendered DOM there is unchanged.
 *
 * Filters live in the URL (the `TracesSearch`/`LogsExplorer` house pattern):
 * every read below is scoped to the session's own workspace (D113), and a
 * request that names a metric/range/agg/group combination the contract would
 * refuse to answer falls back to an honest empty result instead of crashing —
 * the UI itself never constructs such a combination, so this only guards a
 * hand-edited or stale link.
 */
export default async function ExplorePage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  if (dataMode !== "live") return <ExploreMock />;
  await connection();

  const session = await getSessionContext();
  if (!session) redirect("/login");

  const ch = forWorkspace(session.workspaceId);
  // Three independent reads, in parallel (the `connections/page.tsx:50` idiom):
  // the discovered catalog, the workspace's active-series count (the cap
  // banner states this from `metric_series` itself rather than inferring), and
  // the workspace's dashboards (D433) — `ExploreLive`'s "save to dashboard"
  // list, read straight from `server/dashboards.ts` rather than through the
  // mutation-only server actions in `components/dashboards/actions.ts`.
  const [catalog, active, dashboards] = await Promise.all([
    listMetricCatalog(ch),
    activeSeriesCount(ch),
    listDashboards(session.workspaceId, queryRows),
  ]);

  const params = await searchParams;
  const requestedMetric = typeof params.metric === "string" ? params.metric : undefined;
  const requestedType = typeof params.type === "string" ? params.type : undefined;
  // D384: `type` joins `metric` as the selection key — a name D378 genuinely
  // dual-emitted as two types needs BOTH to name one catalog row. An exact
  // pair match wins; a name-only match (an older deep link, or `type` missing)
  // still resolves to something rather than falling straight to the default,
  // same honest-degrade posture as every other param below.
  const selected =
    catalog.find((m) => m.name === requestedMetric && m.type === requestedType) ??
    catalog.find((m) => m.name === requestedMetric) ??
    catalog[0] ??
    null;

  if (!selected) {
    return (
      <ExploreLive
        catalog={catalog}
        query={null}
        result={{ series: [], totalGroups: 0 }}
        seriesCap={SERIES_CAP}
        capReached={active >= SERIES_CAP}
        dashboards={dashboards}
      />
    );
  }

  const range: MetricRange = isRange(params.range) ? params.range : "1h";
  const requestedAgg = typeof params.agg === "string" ? params.agg : undefined;
  const agg: MetricAgg =
    requestedAgg && (VALID_AGGS[selected.type] as string[]).includes(requestedAgg)
      ? (requestedAgg as MetricAgg)
      : VALID_AGGS[selected.type][0];
  const requestedGroup = typeof params.group === "string" ? params.group : undefined;
  const groupBy = requestedGroup && selected.attrKeys.includes(requestedGroup) ? requestedGroup : null;

  const query: MetricSeriesQuery = { metric: selected.name, type: selected.type, range, agg, groupBy, filters: {} };
  const result = await queryMetricSeries(ch, query);

  return (
    <ExploreLive
      catalog={catalog}
      query={query}
      result={result}
      seriesCap={SERIES_CAP}
      capReached={active >= SERIES_CAP}
      dashboards={dashboards}
    />
  );
}
