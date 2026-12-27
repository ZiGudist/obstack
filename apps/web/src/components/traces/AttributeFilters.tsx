"use client";

import { Plus } from "lucide-react";
import { FIELD, NOTE, RemoveFilter } from "@/components/metrics/FilterRow";
import { MAX_FILTER_KEY_CHARS, MAX_FILTER_VALUE_CHARS } from "@/lib/metric-filters";
import { MAX_ATTRIBUTE_FILTERS, type AttributeFilter } from "@/lib/traces-filter";

/**
 * The attribute filters of the traces bar: the row that a chart's filter has, with both
 * halves typed, because nothing lists the attributes of a workspace's spans.
 */
export function AttributeFilters({
  filters,
  onChange,
}: {
  filters: readonly AttributeFilter[];
  onChange: (filters: AttributeFilter[]) => void;
}) {
  if (filters.length === 0) return null;
  return (
    // A line of its own under the bar, also where the rows alone would fit beside a button.
    <div className="basis-full">
      <div className="max-w-2xl space-y-2">
        {filters.map(({ key, value }, i) => (
          // By place: a row is only its two inputs, and those are controlled.
          <div key={i}>
            <div className="flex items-start gap-2">
              <input
                aria-label="attribute"
                value={key}
                onChange={(e) => onChange(filters.with(i, { key: e.target.value, value }))}
                placeholder="attribute, such as user.id"
                maxLength={MAX_FILTER_KEY_CHARS}
                autoCapitalize="none"
                spellCheck={false}
                autoFocus={key === "" && value === ""}
                className={`${FIELD} flex-1`}
              />
              <span className="py-1.5 font-mono text-[12px] text-faint">=</span>
              <input
                aria-label={`value of ${key || "the attribute"}`}
                value={value}
                onChange={(e) => onChange(filters.with(i, { key, value: e.target.value }))}
                placeholder="the exact value"
                maxLength={MAX_FILTER_VALUE_CHARS}
                autoCapitalize="none"
                spellCheck={false}
                className={`${FIELD} flex-1`}
              />
              <RemoveFilter onClick={() => onChange(filters.toSpliced(i, 1))} />
            </div>
            {key !== "" && filters.slice(0, i).some((other) => other.key === key) && (
              <p className={`mt-1 ${NOTE}`}>There is a filter for {key} already. Only the first one counts.</p>
            )}
          </div>
        ))}
        <p className={NOTE}>
          {filters.length === 1
            ? "Finds the traces with a span that carries exactly this value."
            : "Finds the traces that carry all of these exact values, each on any span."}
        </p>
      </div>
    </div>
  );
}

/** One more row. Gone when there are as many as one search takes. */
export function AddAttributeFilter({ count, onAdd }: { count: number; onAdd: () => void }) {
  if (count >= MAX_ATTRIBUTE_FILTERS) return null;
  return (
    <button
      type="button"
      onClick={onAdd}
      className="flex items-center gap-1.5 rounded-md border border-line bg-surface px-2.5 py-1.5 text-[12.5px] text-mid hover:border-line-strong hover:text-ink"
    >
      <Plus className="h-3 w-3" />
      add attribute filter
    </button>
  );
}
