"use client";

import { useState } from "react";
import { X } from "lucide-react";
import { type FilterDraft, valueText } from "@/lib/metric-filters";
import type { AttributeValues, MetricCatalogEntry } from "@/lib/metrics-types";
import { useRead } from "@/lib/use-read";

/**
 * One filter of a chart in a form: an attribute that the metric has, and one of the
 * values that it had in the last day, or a typed one. The rule form in
 * `components/alerts/AlertsEditor.tsx` has the same row, with words for a rule, and
 * `components/traces/AttributeFilters.tsx` has one where both halves are typed.
 */
export const FIELD =
  "w-full min-w-0 rounded-md border border-line bg-raised px-2.5 py-1.5 tabular-nums text-[13px] text-ink placeholder:text-faint focus:border-line-strong focus:outline-none disabled:opacity-40";
export const NOTE = "text-[13px] leading-relaxed text-mid";
const TYPED = "typed";

export function FilterRow({
  metric,
  keys,
  others,
  filter,
  onChange,
  onRemove,
}: {
  metric: MetricCatalogEntry;
  /** The attributes on offer: those that no other filter has. */
  keys: string[];
  /** The other filters. Only values that came together with theirs are on offer. */
  others: Record<string, string>;
  filter: FilterDraft;
  onChange: (filter: FilterDraft) => void;
  onRemove: () => void;
}) {
  return (
    <div className="flex items-start gap-2">
      <select
        aria-label="attribute"
        className={`${FIELD} flex-1`}
        value={filter.key}
        onChange={(e) => onChange({ key: e.target.value, value: null })}
        required
      >
        {filter.key === "" && <option value="">choose an attribute</option>}
        {keys.map((key) => (
          <option key={key} value={key}>
            {key}
          </option>
        ))}
      </select>
      <span className="py-1.5 tabular-nums text-[13px] text-faint">=</span>
      <FilterValue
        key={`${metric.name}\0${metric.type}\0${filter.key}`}
        url={
          filter.key === ""
            ? null
            : `/app/alerts/attributes?${new URLSearchParams({
                metric: metric.name,
                type: metric.type,
                key: filter.key,
                filters: String(new URLSearchParams(others)),
              })}`
        }
        value={filter.value}
        label={`value of ${filter.key || "the attribute"}`}
        onChange={(value) => onChange({ ...filter, value })}
      />
      <RemoveFilter onClick={onRemove} />
    </div>
  );
}

export function RemoveFilter({ onClick }: { onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label="Remove this filter"
      className="mt-1 rounded border border-line p-1 text-faint hover:border-line-strong hover:text-ink"
    >
      <X className="h-3 w-3" />
    </button>
  );
}

function FilterValue({
  url,
  value,
  label,
  onChange,
}: {
  url: string | null;
  value: string | null;
  label: string;
  onChange: (value: string | null) => void;
}) {
  const { data, failed } = useRead<AttributeValues>(url);
  const [typing, setTyping] = useState(false);

  if (typing) {
    return (
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <input
          aria-label={label}
          className={FIELD}
          value={value ?? ""}
          onChange={(e) => onChange(e.target.value || null)}
          placeholder="the exact value"
          autoFocus
        />
        <button
          type="button"
          className={`${NOTE} self-start underline underline-offset-2 hover:text-ink`}
          onClick={() => {
            setTyping(false);
            onChange(null);
          }}
        >
          choose from the list
        </button>
      </div>
    );
  }

  // A chosen value stays when the list is read again for another filter.
  const values = new Set([...(data?.values ?? []), ...(value === null ? [] : [value])]);
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <select
        aria-label={label}
        className={FIELD}
        value={value === null ? "" : JSON.stringify(value)}
        onChange={(e) => (e.target.value === TYPED ? setTyping(true) : onChange(JSON.parse(e.target.value)))}
        disabled={url === null}
        required
      >
        {value === null && <option value="">{url !== null && data === null && !failed ? "reading the values" : "choose a value"}</option>}
        {[...values].map((v) => (
          // As JSON, so that an empty value is not the option above.
          <option key={v} value={JSON.stringify(v)}>
            {valueText(v)}
          </option>
        ))}
        <option value={TYPED}>another value…</option>
      </select>
      {data?.more && <p className={NOTE}>These are the 200 that sent data last. You can type any other.</p>}
      {data?.values.length === 0 && <p className={NOTE}>No value arrived in the last day.</p>}
      {failed && <p className={NOTE}>The values could not be read. You can type one.</p>}
    </div>
  );
}
