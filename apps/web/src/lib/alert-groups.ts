import type { MetricAgg, MetricCatalogEntry } from "./metrics-types";
import { VALID_AGGS } from "./metrics-types";

/**
 * A metric rule can count each server, container or other group on its own: its
 * `groupBy` has the labels that tell them apart. These have a name of their own, here
 * and in a message (`groupNouns` in services/ingest/internal/alerting/each_text.go);
 * any other label is offered by itself. The order of the labels is part of it.
 */
export const GROUP_KINDS: readonly { labels: readonly string[]; each: string }[] = [
  { labels: ["host.name"], each: "each server" },
  { labels: ["host.name", "container.name"], each: "each container" },
  { labels: ["k8s.node.name"], each: "each Kubernetes node" },
  { labels: ["k8s.namespace.name", "k8s.container.name"], each: "each Kubernetes container" },
  { labels: ["k8s.namespace.name", "k8s.pod.name"], each: "each Kubernetes pod" },
];

/**
 * Labels that name one run of a program (`oneRunLabels` in condition.go). A new release has
 * other values for them and the old ones never come back, so a rule that watches each of
 * these cannot say which one stopped.
 */
const RUN_LABELS: readonly string[] = [
  "container.id",
  "k8s.job.name",
  "k8s.pod.name",
  "k8s.pod.uid",
  "k8s.replicaset.name",
  "process.pid",
  "service.instance.id",
];

/** The label for which a rule on each of these cannot watch for silence, if there is one. */
export const runLabelOf = (labels: readonly string[]): string | undefined => labels.find((label) => RUN_LABELS.includes(label));

/** How many labels one rule can have (`maxGroupBy` in condition.go). */
export const MAX_GROUP_BY = 3;

/** What a rule with these labels watches: "each server", or "each value of queue". */
export function eachOf(labels: readonly string[]): string {
  const kind = GROUP_KINDS.find((k) => k.labels.join("\0") === labels.join("\0"));
  return kind?.each ?? `each value of ${labels.join(" + ")}`;
}

/** What a group is called, from its labels' values: `groupName` in each_text.go. */
export function groupName(values: readonly string[]): string {
  return values
    .map((value) => {
      const line = value.replace(/[\p{Cc}\u2028\u2029]/gu, " ").trim();
      const runes = [...line];
      return line === "" ? "(empty)" : runes.length > 60 ? `${runes.slice(0, 60).join("")}…` : line;
    })
    .join("/");
}

/** The groups a metric can be told apart by, from the labels that it has: the named ones first. */
export function groupsOf(attrKeys: readonly string[]): readonly string[][] {
  const named = GROUP_KINDS.filter((k) => k.labels.every((label) => attrKeys.includes(label))).map((k) => [...k.labels]);
  const single = new Set(named.filter((labels) => labels.length === 1).flat());
  return [...named, ...attrKeys.filter((key) => !single.has(key)).map((key) => [key])];
}

/**
 * The aggregations a rule can have. One that counts each on its own has no percentile:
 * those are not worked out by the store (`parseGroupBy` in condition.go).
 */
export function alertAggs(type: MetricCatalogEntry["type"], grouped: boolean): readonly MetricAgg[] {
  return grouped && type === "histogram" ? ["avg"] : VALID_AGGS[type];
}
