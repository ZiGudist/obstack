import {
  ALERT_OPS,
  ALERT_WINDOWS,
  ON_NO_DATA_ALERT,
  TRACE_SIGNALS,
  type AlertCondition,
} from "@/lib/alert-types";
import { VALID_AGGS, type MetricCatalogEntry } from "@/lib/metrics-types";

/** What the form offers for `onNoData`; the first is the key left out. */
export const NO_DATA_CHOICES = ["do nothing", "alert me"] as const;

/** One filter as the form holds it. `value` is null until one is chosen: an empty text is a value too. */
export type FilterDraft = { key: string; value: string | null };

export type ConditionDraft = {
  source: "metric" | "trace";
  metric: string;
  metricType: MetricCatalogEntry["type"];
  agg: string;
  filters: FilterDraft[];
  signal: (typeof TRACE_SIGNALS)[number];
  service: string;
  window: (typeof ALERT_WINDOWS)[number];
  op: (typeof ALERT_OPS)[number];
  threshold: string;
  onNoData: (typeof NO_DATA_CHOICES)[number];
};

export const EMPTY_DRAFT: ConditionDraft = {
  source: "metric",
  metric: "",
  metricType: "gauge",
  agg: VALID_AGGS.gauge[0],
  filters: [],
  signal: "error_rate_pct",
  service: "",
  window: "5m",
  op: ">",
  threshold: "",
  onNoData: "do nothing",
};

export function draftFrom(condition: AlertCondition): ConditionDraft {
  const onNoData = condition.onNoData === ON_NO_DATA_ALERT ? "alert me" : "do nothing";
  if (condition.source === "metric") {
    return {
      ...EMPTY_DRAFT,
      source: "metric",
      metric: condition.metric,
      metricType: condition.type,
      agg: condition.agg,
      filters: Object.entries(condition.filters).map(([key, value]) => ({ key, value })),
      window: condition.window,
      op: condition.op,
      threshold: String(condition.threshold),
      onNoData,
    };
  }
  return {
    ...EMPTY_DRAFT,
    source: "trace",
    signal: condition.signal,
    service: condition.service ?? "",
    window: condition.window,
    op: condition.op,
    threshold: String(condition.threshold),
    onNoData,
  };
}

/** The structured condition the draft states. The store re-validates (D483's
 *  web half) — this builds, it never judges. */
export function conditionFrom(draft: ConditionDraft): unknown {
  const threshold = Number(draft.threshold);
  const onNoData = draft.onNoData === "alert me" ? { onNoData: ON_NO_DATA_ALERT } : {};
  if (draft.source === "metric") {
    return {
      source: "metric",
      metric: draft.metric.trim(),
      type: draft.metricType,
      agg: draft.agg,
      window: draft.window,
      op: draft.op,
      threshold,
      filters: Object.fromEntries(draft.filters.filter((f) => f.value !== null).map((f) => [f.key, f.value])),
      ...onNoData,
    };
  }
  return {
    source: "trace",
    signal: draft.signal,
    service: draft.service.trim() === "" ? null : draft.service.trim(),
    window: draft.window,
    op: draft.op,
    threshold,
    ...onNoData,
  };
}

/** What the choice means, in the form, for the draft as it stands. */
export function noDataHint(draft: ConditionDraft): string {
  if (draft.onNoData === "do nothing") return "If the data stops, this rule stays silent.";
  const starts =
    draft.source === "metric"
      ? "the metric has arrived twice in 24 hours, so a wrong name never alerts"
      : "traces have arrived twice in 24 hours";
  return `Alerts when nothing arrives for ${draft.window}, or for longer if longer gaps are usual. It starts once ${starts}. If the data stops every night, it alerts then too.`;
}
