import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { ExploreLive } from "@/components/explore/ExploreLive";
import { ExploreMock } from "@/components/explore/ExploreMock";
import { readExploreUrl } from "@/lib/explore-query";
import { forWorkspace } from "@/server/clickhouse";
import { dataMode } from "@/server/data";
import { listDashboards } from "@/server/dashboards";
import { queryRows } from "@/server/postgres";
import { metricListInTime, queryMetricSeries } from "@/server/queries/metrics";
import { activeSeriesInTime } from "@/server/queries/series-cap";
import { getSessionContext } from "@/server/session";
import { ReadTimeout } from "@/server/telemetry-store";
import { getUsage, nextPlan } from "@/server/usage";

export const metadata: Metadata = { title: "Explore metrics — obstack" };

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
 * refuse to answer falls back to one it answers (`lib/explore-query.ts`) — the UI
 * itself never constructs such a combination, so this only guards a hand-edited
 * or stale link.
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
  // Four independent reads, in parallel (the `connections/page.tsx:50` idiom):
  // the discovered catalog, the workspace's active-series count (the cap
  // banner states this from `metric_series` itself rather than inferring), the
  // limit it is held against (the layout's own `getUsage`, so no query more), and
  // the workspace's dashboards (D433) — `ExploreLive`'s "save to dashboard"
  // list, read straight from `server/dashboards.ts` rather than through the
  // mutation-only server actions in `components/dashboards/actions.ts`. The first two
  // grow with the workspace, so the page opens without them when they take too long.
  const [catalog, active, { planId, seriesLimit }, dashboards] = await Promise.all([
    metricListInTime(ch),
    activeSeriesInTime(ch),
    getUsage(session.workspaceId, queryRows),
    listDashboards(session.workspaceId, queryRows),
  ]);

  const { offered, query } = readExploreUrl(await searchParams, catalog);
  const capReached = active !== null && active >= seriesLimit;
  const bigger = capReached ? await nextPlan(planId, "seriesLimit", queryRows) : null;
  const page = {
    listTooLate: catalog === null,
    seriesCap: seriesLimit,
    capReached,
    biggerPlan: bigger && { name: bigger.name, seriesLimit: bigger.seriesLimit },
    dashboards,
  };

  if (!query) return <ExploreLive catalog={[]} query={null} result={{ series: [], totalGroups: 0 }} {...page} />;

  const result = await queryMetricSeries(ch, query).catch((error: unknown) => {
    if (error instanceof ReadTimeout) return null;
    throw error;
  });

  return <ExploreLive catalog={offered} query={query} result={result} {...page} />;
}
