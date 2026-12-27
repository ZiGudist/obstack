"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { AttributeTable, CostByAttribute } from "@/components/costs/CostByAttribute";
import { CostsLive } from "@/components/costs/CostsLive";
import {
  COSTS_RANGES,
  costsAttribute,
  DEFAULT_COSTS_ATTRIBUTE,
  DEFAULT_COSTS_RANGE,
  type CostsRange,
} from "@/lib/costs-types";
import { costsByAttribute, costsReport } from "@/mock/economics";

/**
 * The demo's costs: the product's own page over sample numbers. It used to be a
 * page of its own, with revenue, margins and infrastructure dollars that nothing
 * in obstack measures.
 *
 * The range and the attribute are read in the browser because the demo is prerendered:
 * its server never sees a query string. The Suspense fallback is the page as it is
 * built, on the defaults.
 *
 * The wrapper is the tour's anchor for the demo: the step is about the page.
 */
export function CostsMock() {
  return (
    <div data-tour="costs">
      <Suspense fallback={<CostsOf range={DEFAULT_COSTS_RANGE} attribute={DEFAULT_COSTS_ATTRIBUTE} />}>
        <CostsAsked />
      </Suspense>
    </div>
  );
}

function CostsAsked() {
  const params = useSearchParams();
  const range: CostsRange = COSTS_RANGES.find((r) => r === params.get("range")) ?? DEFAULT_COSTS_RANGE;
  return <CostsOf range={range} attribute={costsAttribute(params.get("by"))} />;
}

function CostsOf({ range, attribute }: { range: CostsRange; attribute: string }) {
  return (
    <CostsLive
      report={costsReport(range)}
      attribute={attribute}
      byAttribute={
        <CostByAttribute range={range} attribute={attribute}>
          <AttributeTable range={range} attribute={attribute} split={costsByAttribute(range, attribute)} />
        </CostByAttribute>
      }
    />
  );
}
