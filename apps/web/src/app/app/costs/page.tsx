import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { CostsLive } from "@/components/costs/CostsLive";
import { CostsMock } from "@/components/costs/CostsMock";
import { NothingYetPage } from "@/components/onboarding/NothingYet";
import { forWorkspace } from "@/server/clickhouse";
import { dataMode } from "@/server/data";
import { nothingHasArrived } from "@/server/onboarding";
import { queryRows } from "@/server/postgres";
import { parseCostsRange, queryCosts } from "@/server/queries/costs";
import { getSessionContext } from "@/server/session";

export const metadata: Metadata = { title: "Costs — obstack" };

/**
 * Costs, live-wired (D367): a server component branching on `dataMode` (the
 * `services/page.tsx` idiom), never the `data.ts` facade — the live branch
 * reads T3's frozen `queryCosts` directly and hands `CostsLive` nothing but
 * resolved, server-fetched props. The mock branch renders `CostsMock`, which
 * draws the same `CostsLive` over sample numbers, with zero props and before
 * any await.
 *
 * `?range=` (D462) is read AFTER the mock branch — the same ordering as
 * `settings/page.tsx`'s D125: awaiting the request-time `searchParams` above
 * the mode check would cost the mock build its prerendered page. `CostsMock`
 * reads the range in the browser.
 */
export default async function CostsPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string | string[] }>;
}) {
  if (dataMode !== "live") return <CostsMock />;
  await connection();

  const session = await getSessionContext();
  if (!session) redirect("/login");

  const params = await searchParams;
  const range = parseCostsRange(Array.isArray(params.range) ? params.range[0] : params.range);

  const report = await queryCosts(forWorkspace(session.workspaceId), range);
  if (report.totals.calls === 0 && (await nothingHasArrived(session.workspaceId, queryRows))) {
    return <NothingYetPage title="Costs" />;
  }
  return <CostsLive report={report} />;
}
