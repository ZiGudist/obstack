import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { Suspense } from "react";
import { AddingUp, AttributeTable, CostByAttribute } from "@/components/costs/CostByAttribute";
import { CostsLive } from "@/components/costs/CostsLive";
import { CostsMock } from "@/components/costs/CostsMock";
import { NothingYetPage } from "@/components/onboarding/NothingYet";
import { costsAttribute, type CostsRange } from "@/lib/costs-types";
import { forWorkspace, type ScopedClickHouse } from "@/server/clickhouse";
import { dataMode } from "@/server/data";
import { nothingHasArrived } from "@/server/onboarding";
import { queryRows } from "@/server/postgres";
import { parseCostsRange, queryCosts, queryCostsByAttribute } from "@/server/queries/costs";
import { getSessionContext } from "@/server/session";
import { unlessLate } from "@/server/telemetry-store";

export const metadata: Metadata = { title: "Costs — obstack" };

/**
 * Costs, live-wired (D367): a server component branching on `dataMode` (the
 * `services/page.tsx` idiom), never the `data.ts` facade — the live branch
 * reads T3's frozen `queryCosts` directly and hands `CostsLive` nothing but
 * resolved, server-fetched props. The mock branch renders `CostsMock`, which
 * draws the same `CostsLive` over sample numbers, with zero props and before
 * any await.
 *
 * `?range=` (D462) and `?by=` are read AFTER the mock branch — the same ordering as
 * `settings/page.tsx`'s D125: awaiting the request-time `searchParams` above
 * the mode check would cost the mock build its prerendered page. `CostsMock`
 * reads both in the browser.
 */
export default async function CostsPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string | string[]; by?: string | string[] }>;
}) {
  if (dataMode !== "live") return <CostsMock />;
  await connection();

  const session = await getSessionContext();
  if (!session) redirect("/login");

  const params = await searchParams;
  const range = parseCostsRange(Array.isArray(params.range) ? params.range[0] : params.range);
  const attribute = costsAttribute(Array.isArray(params.by) ? params.by[0] : params.by);

  const ch = forWorkspace(session.workspaceId);
  const report = await queryCosts(ch, range);
  if (report.totals.calls === 0 && (await nothingHasArrived(session.workspaceId, queryRows))) {
    return <NothingYetPage title="Costs" />;
  }
  return (
    <CostsLive
      report={report}
      attribute={attribute}
      byAttribute={
        <CostByAttribute range={range} attribute={attribute}>
          {/* Read once the report is here, not beside it: one more read at a time would slow the ones above down. */}
          <Suspense key={`${range} ${attribute}`} fallback={<AddingUp />}>
            <Split ch={ch} range={range} attribute={attribute} />
          </Suspense>
        </CostByAttribute>
      }
    />
  );
}

/** The one part of the page that can take long or fail without taking the rest with it. */
async function Split({ ch, range, attribute }: { ch: ScopedClickHouse; range: CostsRange; attribute: string }) {
  const split = await unlessLate(queryCostsByAttribute(ch, range, attribute)).catch((error: unknown) => {
    console.error("[costs] the split by an attribute could not be read", error);
    return "failed" as const;
  });
  return <AttributeTable range={range} attribute={attribute} split={split} />;
}
