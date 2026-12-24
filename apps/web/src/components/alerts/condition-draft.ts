import {
  ALERT_OPS,
  ALERT_WINDOWS,
  ON_NO_DATA_ALERT,
  TRACE_SIGNALS,
  type AlertCondition,
} from "@/lib/alert-types";
import { VALID_AGGS, type MetricCatalogEntry } from "@/lib/metrics-types";
import { SLO_SILENCE_WINDOW } from "@/lib/silence";
import type { SloRow } from "@/lib/slo-types";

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

/**
 * A rule that says so when the traces of an objective stop. The window is the one
 * they were judged by. The threshold stays the author's to choose: an objective is
 * a limit over days, and as one over minutes it would alert on every small spike.
 */
export function draftForSlo(slo: SloRow): ConditionDraft {
  return {
    ...EMPTY_DRAFT,
    source: "trace",
    signal: slo.indicator.kind === "latency" ? "p95_ms" : "error_rate_pct",
    service: slo.indicator.service ?? "",
    window: SLO_SILENCE_WINDOW,
    onNoData: "alert me",
  };
}

/** The draft with another metric. An aggregation that its type does not have gives way to the type's first (D390). */
export function withMetric(draft: ConditionDraft, metric: string, metricType: MetricCatalogEntry["type"]): ConditionDraft {
  const aggs: readonly string[] = VALID_AGGS[metricType];
  return { ...draft, metric, metricType, agg: aggs.includes(draft.agg) ? draft.agg : aggs[0] };
}

/** The filters that are complete, as a condition holds them. */
export function chosenFilters(filters: FilterDraft[]): Record<string, string> {
  return Object.fromEntries(filters.flatMap((f) => (f.key === "" || f.value === null ? [] : [[f.key, f.value]])));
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
      filters: chosenFilters(draft.filters),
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

/**
 * What the filters do, or why there is nothing to pick, for the draft as it
 * stands. `catalog` is null while it is being read.
 */
export function filterHint(draft: ConditionDraft, catalog: MetricCatalogEntry[] | null, failed: boolean): string {
  const metric = draft.metric.trim();
  if (failed) return "The attributes could not be read. Filters that are set stay as they are.";
  if (metric === "") return "Choose the metric first, then what to watch in it.";
  if (catalog === null) return "Reading the attributes of this metric.";

  const arrived = catalog.filter((m) => m.name === metric);
  const entry = arrived.find((m) => m.type === draft.metricType);
  if (!entry) {
    return arrived.length > 0
      ? `${metric} arrives as a ${arrived.map((m) => m.type).join(" and a ")}, not as a ${draft.metricType}.`
      : `No ${draft.metricType} called ${metric} has arrived, so there are no attributes to pick from yet.`;
  }
  const strange = draft.filters.find((f) => f.key !== "" && f.value !== "" && !entry.attrKeys.includes(f.key));
  if (strange) return `${metric} has no attribute ${strange.key}, so this rule matches nothing.`;
  if (draft.filters.length > 0) return "The rule watches only the data that matches every filter.";
  if (entry.attrKeys.length === 0) return "This metric has no attributes to filter by.";
  return draft.onNoData === "alert me"
    ? "Without a filter, the rule watches every series of the metric together, and the data has stopped only when all of them stop."
    : "Without a filter, the rule watches every series of the metric together.";
}

/** What the choice means, in the form, for the draft as it stands. */
export function noDataHint(draft: ConditionDraft): string {
  if (draft.onNoData === "do nothing") return "If the data stops, this rule stays silent.";
  const starts =
    draft.source === "trace"
      ? "traces have arrived twice in 24 hours"
      : draft.filters.length > 0
        ? "data that matches the filters has arrived twice in 24 hours, so a wrong name or value never alerts"
        : "the metric has arrived twice in 24 hours, so a wrong name never alerts";
  return `Alerts when nothing arrives for ${draft.window}, or for longer if longer gaps are usual. It starts once ${starts}. If the data stops every night, it alerts then too.`;
}
