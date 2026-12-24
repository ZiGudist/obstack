"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { CostsLive } from "@/components/costs/CostsLive";
import { COSTS_RANGES, DEFAULT_COSTS_RANGE, type CostsRange } from "@/lib/costs-types";
import { costsReport } from "@/mock/economics";

/**
 * The demo's costs: the product's own page over sample numbers. It used to be a
 * page of its own, with revenue, margins and infrastructure dollars that nothing
 * in obstack measures.
 *
 * The range is read in the browser because the demo is prerendered: its server
 * never sees a query string. The Suspense fallback is the page as it is built,
 * on the default range.
 *
 * The wrapper is the tour's anchor for the demo: the step is about the page.
 */
export function CostsMock() {
  return (
    <div data-tour="costs">
      <Suspense fallback={<CostsLive report={costsReport(DEFAULT_COSTS_RANGE)} />}>
        <CostsInRange />
      </Suspense>
    </div>
  );
}

function CostsInRange() {
  const asked = useSearchParams().get("range");
  const range: CostsRange = COSTS_RANGES.find((r) => r === asked) ?? DEFAULT_COSTS_RANGE;
  return <CostsLive report={costsReport(range)} />;
}
