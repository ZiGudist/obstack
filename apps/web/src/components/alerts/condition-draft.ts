import {
  ALERT_OPS,
  ALERT_WINDOWS,
  LOG_SEVERITIES,
  ON_NO_DATA_ALERT,
  TRACE_SIGNALS,
  validateAlertCondition,
  type AlertCondition,
  type JobInterval,
} from "@/lib/alert-types";
import { alertAggs, eachOf, groupsOf, runLabelOf } from "@/lib/alert-groups";
import { HOST_ATTR, VALID_AGGS, type MetricCatalogEntry } from "@/lib/metrics-types";
import { SLO_SILENCE_WINDOW } from "@/lib/silence";
import type { SloRow } from "@/lib/slo-types";

/** What the form offers for `onNoData`; the first is the key left out. */
export const NO_DATA_CHOICES = ["do nothing", "alert me"] as const;

/** What the form offers for the lowest severity of a log line; the first is null. */
export const LOG_SEVERITY_CHOICES = ["any", ...LOG_SEVERITIES] as const;

/** What the count for a log rule answers (`/app/alerts/log-lines`). `lines` is null when counting took too long. */
export type LogLinesNow = { lines: number | null; atMs: number };

/** One filter as the form holds it. `value` is null until one is chosen: an empty text is a value too. */
export type FilterDraft = { key: string; value: string | null };

export type ConditionDraft = {
  source: AlertCondition["source"];
  metric: string;
  metricType: MetricCatalogEntry["type"];
  agg: string;
  filters: FilterDraft[];
  /** The labels that tell apart what a metric rule watches each on its own; none is everything together. */
  groupBy: string[];
  signal: (typeof TRACE_SIGNALS)[number];
  /** of a trace rule, of a log rule and of one on a job */
  service: string;
  job: string;
  every: JobInterval;
  minSeverity: (typeof LOG_SEVERITY_CHOICES)[number];
  text: string;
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
  groupBy: [],
  signal: "error_rate_pct",
  service: "",
  job: "",
  every: "25h",
  minSeverity: "any",
  text: "",
  window: "5m",
  op: ">",
  threshold: "",
  onNoData: "do nothing",
};

export function draftFrom(condition: AlertCondition): ConditionDraft {
  if (condition.source === "log") {
    return {
      ...EMPTY_DRAFT,
      source: "log",
      service: condition.service ?? "",
      minSeverity: condition.minSeverity ?? "any",
      text: condition.text ?? "",
      window: condition.window,
      threshold: String(condition.threshold),
    };
  }
  if (condition.source === "job") {
    return { ...EMPTY_DRAFT, source: "job", job: condition.job, service: condition.service ?? "", every: condition.every };
  }
  const onNoData = condition.onNoData === ON_NO_DATA_ALERT ? "alert me" : "do nothing";
  if (condition.source === "metric") {
    return {
      ...EMPTY_DRAFT,
      source: "metric",
      metric: condition.metric,
      metricType: condition.type,
      agg: condition.agg,
      filters: Object.entries(condition.filters).map(([key, value]) => ({ key, value })),
      groupBy: condition.groupBy ?? [],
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

/** What the form of a new rule starts with, when a link says what it is for. */
export interface RuleStart {
  name: string;
  channelId?: string | null;
  draft: ConditionDraft;
}

/** The rule that `/app/alerts?job=<name>&service=<service>` starts, or null when the address names no job. */
export const startForJob = (job: string, service: string): RuleStart | null =>
  job.trim() === "" ? null : { name: job, draft: { ...EMPTY_DRAFT, source: "job", job, service } };

export const jobAlertHref = (job: string, service: string): string =>
  `/app/alerts?${new URLSearchParams({ job, ...(service && { service }) })}`;

export const startForSlo = (slo: SloRow): RuleStart => ({ name: slo.name, channelId: slo.channelId, draft: draftForSlo(slo) });

/**
 * The channel a rule is saved with: the one that was picked, or the first there is.
 * That is the one the list shows, also when the first channel was made while the form was open.
 */
export const channelFor = (picked: string, channels: readonly { id: string }[]): string =>
  channels.some((channel) => channel.id === picked) ? picked : (channels[0]?.id ?? "");

/**
 * The rules a server's page offers, by the metric they watch: the state, the
 * aggregation and the direction in which the metric says something. Without its
 * state a share is the mean of all of them, which never changes. The limit stays
 * the author's, but for the last one, which is the Linux guide's rule for a server
 * that stopped or has just restarted.
 */
const SERVER_RULES: Record<string, { about: string; state?: string } & Partial<ConditionDraft>> = {
  "system.cpu.utilization": { about: "processor", state: "idle", op: "<", window: "15m" },
  "system.memory.utilization": { about: "memory", state: "used", window: "15m" },
  "system.cpu.load_average.5m": { about: "load", window: "15m" },
  "system.filesystem.utilization": { about: "disk", agg: "max", window: "15m" },
  "system.network.io": { about: "network", metricType: "sum", agg: "rate", window: "15m" },
  "system.uptime": { about: "stopped or restarted", agg: "min", op: "<", threshold: "300", onNoData: "alert me" },
};

/** The rule `/app/alerts?host=<host.name>&metric=<metric>` starts, or null when the address names no such rule. */
export function startForServer(host: string, metric: string): RuleStart | null {
  if (host === "" || !Object.hasOwn(SERVER_RULES, metric)) return null;
  const { about, state, ...rest } = SERVER_RULES[metric];
  const filters = [{ key: HOST_ATTR, value: host }, ...(state === undefined ? [] : [{ key: "state", value: state }])];
  return { name: `${host}: ${about}`, draft: { ...EMPTY_DRAFT, metric, filters, ...rest } };
}

export const serverAlertHref = (host: string, metric: string): string =>
  `/app/alerts?${new URLSearchParams({ host, metric })}`;

/** The aggregations the draft can have. */
export const aggsOf = (draft: ConditionDraft) => alertAggs(draft.metricType, draft.groupBy.length > 0);

/** An aggregation that the draft cannot have gives way to the first that it can (D390). */
const withValidAgg = (draft: ConditionDraft): ConditionDraft => {
  const aggs: readonly string[] = aggsOf(draft);
  return aggs.includes(draft.agg) ? draft : { ...draft, agg: aggs[0] };
};

/** The draft with another metric. */
export const withMetric = (draft: ConditionDraft, metric: string, metricType: MetricCatalogEntry["type"]): ConditionDraft =>
  withValidAgg({ ...draft, metric, metricType });

/** The draft that watches each of these on its own, or everything together. */
export const withGroups = (draft: ConditionDraft, groupBy: string[]): ConditionDraft =>
  withValidAgg({ ...draft, groupBy, onNoData: runLabelOf(groupBy) === undefined ? draft.onNoData : "do nothing" });

/** What the draft can do when no data arrives. */
export const noDataChoices = (draft: ConditionDraft): readonly ConditionDraft["onNoData"][] =>
  draft.source === "metric" && runLabelOf(draft.groupBy) !== undefined ? NO_DATA_CHOICES.slice(0, 1) : NO_DATA_CHOICES;

/** What the form offers to watch: the labels, none of them for everything together, and how that reads. */
export function groupChoices(draft: ConditionDraft, catalog: MetricCatalogEntry[] | null, stored: string[]): { labels: string[]; text: string }[] {
  const entry = catalog?.find((m) => m.name === draft.metric.trim() && m.type === draft.metricType);
  const offered = groupsOf(entry?.attrKeys ?? []);
  const same = (a: string[]) => (b: string[]) => a.join("\0") === b.join("\0");
  // The choice the rule came with stays on offer, also when the metric no longer has it.
  const kept = [stored, draft.groupBy].filter(
    (labels, i, all) => labels.length > 0 && !offered.some(same(labels)) && all.findIndex(same(labels)) === i,
  );
  return [
    { labels: [], text: "everything together" },
    ...[...offered, ...kept].map((labels) => ({ labels, text: eachOf(labels) })),
  ];
}

/** What the choice means, in the form, for the draft as it stands. */
export function groupHint(draft: ConditionDraft, catalog: MetricCatalogEntry[] | null): string {
  const last =
    draft.agg === "last"
      ? " last is the average of what each series read last. To catch one full disk among several, take max, or watch each disk on its own."
      : "";
  if (draft.groupBy.length === 0) return `One alert for all the data that matches.${last}`;
  const metric = draft.metric.trim();
  const entry = catalog?.find((m) => m.name === metric && m.type === draft.metricType);
  const missing = draft.groupBy.find((label) => entry && !entry.attrKeys.includes(label));
  if (missing) return `${metric} has no attribute ${missing}, so this rule matches nothing.`;
  const average = draft.metricType === "histogram" ? " It can watch the average, and no percentile." : "";
  return `Each one fires and recovers on its own. All that changes within 5 minutes is one message.${average}${last}`;
}

/** The filters that are complete, as a condition holds them. */
export function chosenFilters(filters: FilterDraft[]): Record<string, string> {
  return Object.fromEntries(filters.flatMap((f) => (f.key === "" || f.value === null ? [] : [[f.key, f.value]])));
}

/** The structured condition the draft states. The store re-validates (D483's
 *  web half) — this builds, it never judges. */
export function conditionFrom(draft: ConditionDraft): unknown {
  // Neither name is trimmed: they are what the runs have, exactly.
  if (draft.source === "job") return { source: "job", job: draft.job, service: draft.service || null, every: draft.every };
  const threshold = Number(draft.threshold);
  if (draft.source === "log") {
    return {
      source: "log",
      service: draft.service.trim() || null,
      minSeverity: draft.minSeverity === "any" ? null : draft.minSeverity,
      text: draft.text.trim() || null,
      window: draft.window,
      op: ">",
      threshold,
    };
  }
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
      ...(draft.groupBy.length > 0 ? { groupBy: draft.groupBy } : {}),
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
  if (draft.groupBy.length > 0) return "Without a filter, the rule watches every series of the metric.";
  return draft.onNoData === "alert me"
    ? "Without a filter, the rule watches every series of the metric together, and the data has stopped only when all of them stop."
    : "Without a filter, the rule watches every series of the metric together.";
}

/** What the choice means, in the form, for the draft as it stands. */
export function noDataHint(draft: ConditionDraft): string {
  if (draft.source === "metric" && draft.groupBy.length > 0) {
    const run = runLabelOf(draft.groupBy);
    if (run === "k8s.pod.name") {
      return "A new release gives every pod a new name, so this rule cannot tell one that stopped from one that was replaced. Watch each Kubernetes container for that.";
    }
    if (run !== undefined) {
      return `A new release changes ${run}, so this rule cannot tell one that stopped from one that was replaced.`;
    }
    return draft.onNoData === "do nothing"
      ? "If one stops sending, this rule says so only if that one was firing, and after an hour."
      : `Names each one that sent regularly for a day and then stops for ${draft.window}, or for longer if longer gaps are usual. One that a new one replaced, or that rests at this hour every day, is not named.`;
  }
  if (draft.onNoData === "do nothing") return "If the data stops, this rule stays silent.";
  const starts =
    draft.source === "trace"
      ? "traces have arrived twice in 24 hours"
      : draft.filters.length > 0
        ? "data that matches the filters has arrived twice in 24 hours, so a wrong name or value never alerts"
        : "the metric has arrived twice in 24 hours, so a wrong name never alerts";
  return `Alerts when nothing arrives for ${draft.window}, or for longer if longer gaps are usual. It starts once ${starts}. If the data stops every night, it alerts then too.`;
}

/**
 * The query string that counts what a log rule would count (`/app/alerts/log-lines`),
 * or null while the draft has nothing to count.
 */
export function logLinesQuery(draft: ConditionDraft): string | null {
  const counted = validateAlertCondition(conditionFrom({ ...draft, threshold: "0" }));
  if (!counted.ok || counted.condition.source !== "log") return null;
  const { service, minSeverity, text, window } = counted.condition;
  const query = new URLSearchParams({ window });
  if (service !== null) query.set("service", service);
  if (minSeverity !== null) query.set("sev", minSeverity);
  if (text !== null) query.set("q", text);
  return query.toString();
}

/**
 * What the count says about the draft as it stands. `now` is null while it is being
 * read. A count that failed or took too long is never a zero.
 */
export function logLinesHint(draft: ConditionDraft, now: LogLinesNow | null, failed: boolean): string {
  if (draft.service.trim() === "" && draft.minSeverity === "any" && draft.text.trim() === "") {
    return "Choose a service, a severity or a text. At least one is needed.";
  }
  if (failed) return "The lines could not be counted.";
  if (now === null) return `Counting the lines of the last ${draft.window}.`;
  if (now.lines === null) {
    return "Counting these lines takes longer than the 5 seconds a rule has, so this rule could not be checked. Choose a shorter window.";
  }
  const at = new Date(now.atMs).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  const counted = `${now.lines.toLocaleString("en-US")} ${now.lines === 1 ? "line" : "lines"} in the ${draft.window} before ${at}`;
  const threshold = draft.threshold.trim() === "" ? NaN : Number(draft.threshold);
  if (!Number.isInteger(threshold) || threshold < 0) return `${counted}.`;
  return `${counted}, so this rule would ${now.lines > threshold ? "" : "not "}alert.`;
}
