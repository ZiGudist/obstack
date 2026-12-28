"use client";

import { useState } from "react";
import { Plus } from "lucide-react";
import { FilterRow } from "@/components/metrics/FilterRow";
import { type FilterDraft, unfiltered } from "@/lib/metric-filters";
import type { MetricCatalogEntry } from "@/lib/metrics-types";

const BUTTON =
  "flex items-center gap-1.5 rounded-md border border-line px-2.5 py-1 tabular-nums text-[12px] text-mid hover:border-line-strong hover:text-ink disabled:opacity-40";

/** One more filter for the chart in Explore. It is drawn when the filter is applied, and not with each choice on the way there. */
export function AddFilter({
  metric,
  filters,
  onAdd,
}: {
  metric: MetricCatalogEntry;
  filters: Record<string, string>;
  onAdd: (attr: string, value: string) => void;
}) {
  const [draft, setDraft] = useState<FilterDraft | null>(null);
  const keys = unfiltered(metric.attrKeys, filters);
  if (keys.length === 0) return null;

  if (!draft) {
    return (
      <button type="button" onClick={() => setDraft({ key: "", value: null })} className={BUTTON}>
        <Plus className="h-3 w-3" />
        add filter
      </button>
    );
  }
  return (
    <form
      className="w-full max-w-xl space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (draft.key === "" || draft.value === null) return;
        onAdd(draft.key, draft.value);
        setDraft(null);
      }}
    >
      <FilterRow metric={metric} keys={keys} others={filters} filter={draft} onChange={setDraft} onRemove={() => setDraft(null)} />
      <button type="submit" disabled={draft.value === null} className={BUTTON}>
        apply
      </button>
    </form>
  );
}
