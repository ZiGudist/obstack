/**
 * The frozen alerts contract (S7.1 packet §0 + D481/D482/D483).
 *
 * CLIENT-SAFE by the `metrics-types.ts` rule (D366): the rules list, the events
 * feed and the rule editor are client components, and a client component cannot
 * import a `server-only` module for a type alone (S1.5/D10). The ONE runtime
 * import here is `./metrics-types`, which is itself client-safe and holds the
 * agg-validity table — D390 says that table has exactly one definition, so a
 * metric alert condition reuses `VALID_AGGS` rather than restating it.
 *
 * This module is also half of a cross-language artifact (D483): the same schema
 * exists as a Go struct in `services/ingest/internal/alerting/condition.go`, and
 * the two are frozen against each other by
 * `services/ingest/internal/alerting/testdata/condition-fixtures.json` — one
 * fixture file, two consumers, identical verdicts. Change a rule here and the
 * Go side must move with it or the parity tests go red.
 */
import { alertAggs, eachOf, MAX_GROUP_BY, runLabelOf } from "./alert-groups";
import { VALID_AGGS, type MetricAgg, type MetricCatalogEntry } from "./metrics-types";

/**
 * D482: the alert lookback vocabulary is NEW and deliberately not `MetricRange`.
 * `MetricRange` (1h/6h/24h) is a CHART WIDTH — how much history a graph draws.
 * This is an ALERT LOOKBACK — how much history one evaluation aggregates over.
 * The two answer different questions and will drift (a 5m lookback is a useless
 * chart width; a 24h lookback is a useless pager), so overloading `MetricRange`
 * would couple two vocabularies that have no reason to stay equal. Its
 * "extensible at M6" hook is exercised by NOT being extended here.
 *
 * Every window is ≤ 1h, which is what lets evaluation read the raw/1m tier by
 * construction — no rollup-grain choice is implied by this list.
 */
export type AlertWindow = "5m" | "15m" | "30m" | "1h";

/** A window in milliseconds (`windowSeconds` in evaluator.go). */
export const alertWindowMs = (window: AlertWindow): number =>
  ({ "5m": 5, "15m": 15, "30m": 30, "1h": 60 })[window] * 60_000;

/** The window vocabulary as a runtime list, for validation and the editor's options. */
export const ALERT_WINDOWS: readonly AlertWindow[] = ["5m", "15m", "30m", "1h"];

/** Threshold comparison. Two operators only — `>=`/`<=` add no alerting power over a float threshold. */
export type AlertOp = ">" | "<";

/** The operator vocabulary as a runtime list. */
export const ALERT_OPS: readonly AlertOp[] = [">", "<"];

/** The metric type vocabulary, derived from the ONE agg-validity table (D390) — never restated. */
export const METRIC_TYPES = Object.keys(VALID_AGGS) as readonly MetricCatalogEntry["type"][];

/** D481: the two trace-side signals. Both are computed over `trace_summaries`. */
export type TraceSignal = "error_rate_pct" | "p95_ms";

/** The trace-signal vocabulary as a runtime list. */
export const TRACE_SIGNALS: readonly TraceSignal[] = ["error_rate_pct", "p95_ms"];

/**
 * The lowest severity a log condition can ask for, weakest first: the floors of
 * the Logs screen (`SEVERITY_ORDER`, lib/logs-filter.ts) without `debug`, which
 * leaves no line out, so not asking is its only spelling.
 */
export const LOG_SEVERITIES = ["info", "warn", "error", "fatal"] as const;
export type LogSeverity = (typeof LOG_SEVERITIES)[number];

/** The longest text a log condition looks for, in characters. */
export const MAX_LOG_TEXT = 200;

/**
 * What a rule does when its window is empty because nothing arrived. Doing
 * nothing is the key's ABSENCE and has no value here, so a rule that does not ask
 * to be told is stored exactly as it was before this key existed: the evaluator
 * is strict about keys too, and an older one refuses a condition that carries
 * this. What counts as "nothing arrived" is the evaluator's to say
 * (`services/ingest/internal/alerting/silence.go`).
 */
export const ON_NO_DATA_ALERT = "alert";

/**
 * D481: an alert over the metrics leg. The vocabulary IS the D363 contract —
 * `type` + `agg` validity is `VALID_AGGS` verbatim, `filters` is the
 * observed-attribute-key shape `MetricSeriesQuery.filters` already uses.
 * Evaluation = the aggregate over `window`, compared to `threshold` with `op`.
 */
export interface MetricAlertCondition {
  source: "metric";
  /** OTLP metric name = the identity; non-empty. */
  metric: string;
  /** REQUIRED and named by the caller, never inferred — the D384 reason. */
  type: MetricCatalogEntry["type"];
  /** Must be in `VALID_AGGS[type]` (D390). */
  agg: MetricAgg;
  window: AlertWindow;
  op: AlertOp;
  threshold: number;
  /** attrKey -> exact value; `{}` means "the metric as a whole". */
  filters: Record<string, string>;
  onNoData?: typeof ON_NO_DATA_ALERT;
  /**
   * The labels that tell apart what the rule counts each on its own (`alert-groups.ts`).
   * Left out, it watches everything together, and is stored as before this key existed.
   */
  groupBy?: string[];
}

/**
 * D481: an alert over the traces leg, covering the mock's headline rules
 * (error rate, p95) honestly. `service: null` = every service in the workspace.
 */
export interface TraceAlertCondition {
  source: "trace";
  signal: TraceSignal;
  /** A `service.name` value, or null for all services; non-empty when set. */
  service: string | null;
  window: AlertWindow;
  op: AlertOp;
  threshold: number;
  onNoData?: typeof ON_NO_DATA_ALERT;
}

/**
 * An alert over the log lines: how many in `window` match. They match as on the
 * Logs screen (`queries/logs.ts`): `text` is words that all have to be in the line,
 * in any order and case. Null is "any", and one of the three filters is set.
 *
 * Zero lines is a count like any other, so there is no `onNoData`. `op` is ">"
 * alone: a count is also low when lines are late, because the receiver or its store
 * was down, and nothing in the count tells the two apart.
 */
export interface LogAlertCondition {
  source: "log";
  service: string | null;
  minSeverity: LogSeverity | null;
  text: string | null;
  window: AlertWindow;
  op: ">";
  /** A number of lines. */
  threshold: number;
}

/** The longest time between two runs that a job rule can ask for. Two of them are "every day" and
 *  "every week" with some time to spare: a run that starts on the minute does not end on it. */
export const JOB_INTERVALS = ["15m", "1h", "2h", "6h", "12h", "25h", "8d"] as const;
export type JobInterval = (typeof JOB_INTERVALS)[number];

/** How long one of them is (`jobTimes` in job.go), and how it reads behind "every". */
const JOB_TIMES: Record<JobInterval, { minutes: number; text: string }> = {
  "15m": { minutes: 15, text: "15 minutes" },
  "1h": { minutes: 60, text: "hour" },
  "2h": { minutes: 120, text: "2 hours" },
  "6h": { minutes: 360, text: "6 hours" },
  "12h": { minutes: 720, text: "12 hours" },
  "25h": { minutes: 1500, text: "25 hours" },
  "8d": { minutes: 11_520, text: "8 days" },
};
export const jobIntervalMs = (every: JobInterval): number => JOB_TIMES[every].minutes * 60_000;
export const jobIntervalText = (every: JobInterval): string => JOB_TIMES[every].text;

/**
 * An alert on something that runs on a schedule and stopped: a cron job, an import, an n8n
 * workflow. A run is a trace whose root has the name `job`, whether it failed or not, and the
 * alert fires when none has ended for `every`. There is no window and no threshold.
 */
export interface JobAlertCondition {
  source: "job";
  /** The name of the root span, exactly. */
  job: string;
  /** The service of the root span. Null = any, for a name that only one of them has. */
  service: string | null;
  every: JobInterval;
}

/** The stored shape of `alert_rules.condition` (JSONB), discriminated on `source`. */
export type AlertCondition = MetricAlertCondition | TraceAlertCondition | LogAlertCondition | JobAlertCondition;

/**
 * How long what somebody saves may be, far above what anybody needs: the receiver reads it at each
 * check, and repeats it in each message.
 */
export const MAX_ALERT_NAME = 200;
export const MAX_ALERT_ADDRESS = 2_000;
export const MAX_ALERT_CONDITION = 10_000;

/** What `validateAlertCondition` answers: the narrowed condition, or the reason it is unwritable. */
export type AlertConditionValidation =
  | { ok: true; condition: AlertCondition }
  | { ok: false; error: string };

/** The exact key set of each variant — the "unknown keys rejected" half of strictness. */
const METRIC_KEYS = ["source", "metric", "type", "agg", "window", "op", "threshold", "filters"] as const;
const TRACE_KEYS = ["source", "signal", "service", "window", "op", "threshold"] as const;
const LOG_KEYS = ["source", "service", "minSeverity", "text", "window", "op", "threshold"] as const;
const JOB_KEYS = ["source", "job", "service", "every"] as const;
/** The key that a metric and a trace condition may leave out, and the one that only a metric one can have. */
const OPTIONAL_KEY = "onNoData";
const GROUP_KEY = "groupBy";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `keys(value)` must equal `expected` exactly — no unknown key, no missing key — give or take `optional`. */
function keySetError(value: Record<string, unknown>, expected: readonly string[], optional: readonly string[]): string | null {
  const allowed = new Set<string>([...expected, ...optional]);
  const unknown = Object.keys(value).filter((k) => !allowed.has(k));
  if (unknown.length > 0) return `unknown key${unknown.length > 1 ? "s" : ""} ${unknown.sort().join(", ")}`;
  const missing = expected.filter((k) => !Object.hasOwn(value, k));
  if (missing.length > 0) return `missing key${missing.length > 1 ? "s" : ""} ${missing.join(", ")}`;
  return null;
}

function nonEmpty(value: unknown, field: string): string | null {
  if (typeof value !== "string") return `${field} must be a string`;
  if (value.trim() === "") return `${field} must not be empty`;
  return null;
}

/**
 * D483 (web half): validate on write — a rule the Go evaluator cannot parse must
 * be unwritable. STRICT on purpose: unknown keys rejected, every key required
 * (`onNoData` and `groupBy` may be left out, and are then left out of what is stored),
 * `threshold` a finite number (JSON `1e999` parses to Infinity, which is not a
 * threshold), names non-empty, filter values strings. The Go half
 * (`ParseCondition`) applies the same rules and the shared fixture file proves
 * the two agree case by case.
 */
export function validateAlertCondition(value: unknown): AlertConditionValidation {
  if (!isPlainObject(value)) return { ok: false, error: "condition must be a JSON object" };

  const source = value.source;
  if (source !== "metric" && source !== "trace" && source !== "log" && source !== "job") {
    return { ok: false, error: `source must be "metric", "trace", "log" or "job"` };
  }

  const keyError =
    source === "job"
      ? keySetError(value, JOB_KEYS, [])
      : source === "log"
        ? keySetError(value, LOG_KEYS, [])
        : source === "metric"
          ? keySetError(value, METRIC_KEYS, [OPTIONAL_KEY, GROUP_KEY])
          : keySetError(value, TRACE_KEYS, [OPTIONAL_KEY]);
  if (keyError) return { ok: false, error: `${keyError} for a ${source} condition` };
  if (source === "job") return validateJob(value);

  // Shared across the other variants.
  const window = value.window;
  if (!ALERT_WINDOWS.includes(window as AlertWindow)) {
    return { ok: false, error: `window must be one of ${ALERT_WINDOWS.join(", ")}` };
  }
  const op = value.op;
  if (!ALERT_OPS.includes(op as AlertOp)) {
    return { ok: false, error: `op must be one of ${ALERT_OPS.join(", ")}` };
  }
  const threshold = value.threshold;
  if (typeof threshold !== "number" || !Number.isFinite(threshold)) {
    return { ok: false, error: "threshold must be a finite number" };
  }
  if (source === "log") return validateLog(value, window as AlertWindow, op as AlertOp, threshold);

  const alertsOnNoData = Object.hasOwn(value, OPTIONAL_KEY);
  if (alertsOnNoData && value.onNoData !== ON_NO_DATA_ALERT) {
    return { ok: false, error: `onNoData must be "${ON_NO_DATA_ALERT}" or left out` };
  }
  const onNoData = alertsOnNoData ? { onNoData: ON_NO_DATA_ALERT } as const : {};

  if (source === "trace") {
    const signal = value.signal;
    if (!TRACE_SIGNALS.includes(signal as TraceSignal)) {
      return { ok: false, error: `signal must be one of ${TRACE_SIGNALS.join(", ")}` };
    }
    const service = value.service;
    if (service !== null) {
      const err = nonEmpty(service, "service");
      if (err) return { ok: false, error: err };
    }
    return {
      ok: true,
      condition: {
        source: "trace",
        signal: signal as TraceSignal,
        service: service as string | null,
        window: window as AlertWindow,
        op: op as AlertOp,
        threshold,
        ...onNoData,
      },
    };
  }

  const metricError = nonEmpty(value.metric, "metric");
  if (metricError) return { ok: false, error: metricError };
  const type = value.type;
  if (!METRIC_TYPES.includes(type as MetricCatalogEntry["type"])) {
    return { ok: false, error: `type must be one of ${METRIC_TYPES.join(", ")}` };
  }
  const validAggs = VALID_AGGS[type as MetricCatalogEntry["type"]];
  const agg = value.agg;
  if (typeof agg !== "string" || !validAggs.includes(agg as MetricAgg)) {
    return { ok: false, error: `agg must be one of ${validAggs.join(", ")} for a ${String(type)} metric` };
  }
  const filters = value.filters;
  if (!isPlainObject(filters)) return { ok: false, error: "filters must be an object" };
  for (const [key, filterValue] of Object.entries(filters)) {
    if (typeof filterValue !== "string") return { ok: false, error: `filter ${key} must be a string value` };
  }
  const grouped = Object.hasOwn(value, GROUP_KEY);
  if (grouped) {
    const err = groupByError(value.groupBy, type as MetricCatalogEntry["type"], agg as MetricAgg, alertsOnNoData);
    if (err) return { ok: false, error: err };
  }

  return {
    ok: true,
    condition: {
      source: "metric",
      metric: value.metric as string,
      type: type as MetricCatalogEntry["type"],
      agg: agg as MetricAgg,
      window: window as AlertWindow,
      op: op as AlertOp,
      threshold,
      filters: filters as Record<string, string>,
      ...onNoData,
      ...(grouped ? { groupBy: value.groupBy as string[] } : {}),
    },
  };
}

/** What only a rule that counts each on its own has (`parseGroupBy` in condition.go, which says why). */
function groupByError(groupBy: unknown, type: MetricCatalogEntry["type"], agg: MetricAgg, alertsOnNoData: boolean): string | null {
  if (!Array.isArray(groupBy) || groupBy.length === 0 || groupBy.length > MAX_GROUP_BY) {
    return `groupBy must be a list of 1 to ${MAX_GROUP_BY} labels, or left out`;
  }
  for (const [i, label] of groupBy.entries()) {
    const err = nonEmpty(label, "a label in groupBy");
    if (err) return err;
    if (label.includes("\0")) return "a label in groupBy must not contain a NUL character";
    if (groupBy.indexOf(label) < i) return `groupBy has the label ${label} twice`;
  }
  if (!alertAggs(type, true).includes(agg)) return `${agg} cannot be combined with groupBy`;
  const run = alertsOnNoData ? runLabelOf(groupBy) : undefined;
  return run === undefined ? null : `onNoData cannot be combined with groupBy ${run}, which every release changes`;
}

/** A job condition (`parseJob` in condition.go). */
function validateJob(value: Record<string, unknown>): AlertConditionValidation {
  const { job, service, every } = value;
  const error =
    nameError(job, "job") ??
    (service === null ? null : nameError(service, "service")) ??
    (JOB_INTERVALS.includes(every as JobInterval) ? null : `every must be one of ${JOB_INTERVALS.join(", ")}`);
  if (error) return { ok: false, error };
  return {
    ok: true,
    condition: { source: "job", job: job as string, service: service as string | null, every: every as JobInterval },
  };
}

function nameError(value: unknown, field: string): string | null {
  return nonEmpty(value, field) ?? ((value as string).includes("\0") ? `${field} must not contain a NUL character` : null);
}

/** What only a log condition has (`parseLog` in condition.go). */
function validateLog(value: Record<string, unknown>, window: AlertWindow, op: AlertOp, threshold: number): AlertConditionValidation {
  const refused = (error: string): AlertConditionValidation => ({ ok: false, error });
  if (op !== ">") return refused("op must be > for a log condition");
  if (!Number.isInteger(threshold) || threshold < 0) {
    return refused("threshold must be a whole number of lines, 0 or more");
  }
  const { service, minSeverity, text } = value;
  if (service !== null) {
    const err = nonEmpty(service, "service");
    if (err) return refused(err);
    if ((service as string).includes("\0")) return refused("service must not contain a NUL character");
  }
  if (minSeverity !== null && !LOG_SEVERITIES.includes(minSeverity as LogSeverity)) {
    return refused(`minSeverity must be one of ${LOG_SEVERITIES.join(", ")}`);
  }
  if (text !== null) {
    const err = nonEmpty(text, "text");
    if (err) return refused(err);
    if ([...(text as string)].length > MAX_LOG_TEXT) return refused(`text must be at most ${MAX_LOG_TEXT} characters`);
    if ((text as string).includes("\0")) return refused("text must not contain a NUL character");
  }
  if (service === null && minSeverity === null && text === null) {
    return refused("a log condition needs a service, a severity or a text");
  }
  return {
    ok: true,
    condition: {
      source: "log",
      service: service as string | null,
      minSeverity: minSeverity as LogSeverity | null,
      text: text as string | null,
      window,
      op,
      threshold,
    },
  };
}

/**
 * The ONE condition→string renderer (packet §0): the human-readable condition is
 * RENDERED from the structured condition, never stored and never parsed back.
 * Because nothing reads it, the format is free to change; because it is the only
 * renderer, the rules list and the event title can never disagree about what a
 * rule says.
 *
 *   `sum(rate) http.requests > 100 over 5m · env=prod`
 *   `error_rate_pct > 5 over 15m · service checkout`
 *   `gauge(max) queue.depth > 100 over 5m · or no data`
 *   `gauge(max) system.filesystem.utilization > 0.9 over 15m · type=ext4 · each server`
 *   `log lines > 5 over 5m · service nginx · error+ · words: out of memory`
 *   `Nightly backup has to run at least every 25 hours · service cron`
 *
 * Filters render sorted by key so the same condition always renders the same
 * string regardless of JSON key order.
 */
export function formatAlertCondition(c: AlertCondition): string {
  if (c.source === "job") {
    return `${c.job} has to run at least every ${jobIntervalText(c.every)}${c.service === null ? "" : ` · service ${c.service}`}`;
  }
  if (c.source === "log") {
    const filters = [
      c.service !== null && `service ${c.service}`,
      c.minSeverity !== null && `${c.minSeverity}+`,
      c.text !== null && `words: ${c.text}`,
    ];
    return [`log lines ${c.op} ${c.threshold} over ${c.window}`, ...filters.filter(Boolean)].join(" · ");
  }
  const noData = c.onNoData === ON_NO_DATA_ALERT ? " · or no data" : "";
  if (c.source === "trace") {
    const scope = c.service === null ? "all services" : `service ${c.service}`;
    return `${c.signal} ${c.op} ${c.threshold} over ${c.window} · ${scope}${noData}`;
  }
  const head = `${c.type}(${c.agg}) ${c.metric} ${c.op} ${c.threshold} over ${c.window}`;
  const filters = Object.keys(c.filters)
    .sort()
    .map((k) => `${k}=${c.filters[k]}`);
  const each = c.groupBy === undefined ? "" : ` · ${eachOf(c.groupBy)}`;
  return (filters.length === 0 ? head : `${head} · ${filters.join(" ")}`) + each + noData;
}

// ---- packet §0 row shapes ---------------------------------------------------

/** D484: severity is the RULE author's choice — how loud this rule is — not a per-event guess. */
export type AlertSeverity = "critical" | "warning" | "info";

/** D484: the whole per-rule state machine. Transitions are the only event producers. */
export type AlertRuleState = "ok" | "firing";

/** D485/D490: the delivery truth of one event, rendered honestly in the feed (D13). */
export type AlertDelivery = "pending" | "delivered" | "failed";

/** D486: the two v1 channel kinds. Both are one HTTPS POST; the kind shapes the payload. */
export type NotificationChannelKind = "webhook" | "slack_webhook";

/** `listAlertRules(ws)` row. `condition` is structured; the string is rendered by `formatAlertCondition`. */
export interface AlertRuleRow {
  id: string;
  name: string;
  condition: AlertCondition;
  severity: AlertSeverity;
  channelId: string;
  channelName: string;
  enabled: boolean;
  /** A free-text URL, or null — rendered as a link when present (packet §0). */
  runbook: string | null;
  state: AlertRuleState;
  /** ISO UTC, or null when the rule has never fired. */
  lastTriggeredAt: string | null;
  /** Set while the rule's evaluations fail: since when, in ISO UTC, and why. It keeps its
   *  state and sends nothing meanwhile (services/ingest/internal/alerting/unchecked.go). */
  unchecked?: { since: string; why: string };
  /** Only of a rule on a job: when it last ended a run, as far as the evaluator has seen, in ISO UTC.
   *  Null is never, and such a rule does not alert. Left out until the evaluator has looked. */
  lastRunAt?: string | null;
}

/** Why a rule is not checked, from the word that the evaluation left. */
export function uncheckedText(because: string | null): string {
  switch (because) {
    case "slow":
      return "reading its data takes too long";
    case "unread":
      return "its data could not be read";
    case "condition":
      return "this version of obstack cannot read the rule";
    case "unwritten":
      return "a name in its data could not be stored";
    default:
      return "the check failed";
  }
}

/**
 * Whom people were told of, of a rule that counts each on its own: the ones that have been
 * firing the longest, and how many there are in all.
 */
export interface FiringGroups {
  /** "web-3", or "shop/api" for two labels, as a message says it. */
  names: string[];
  all: number;
}

/** `listAlertEvents(ws, limit)` row, newest-first. */
export interface AlertEventRow {
  id: string;
  /** D491: nullable — a `sendTestNotification` event belongs to no rule. */
  ruleId: string | null;
  /** The rule's name at read time, or null for a rule-less (test) event. */
  ruleName: string | null;
  /** D511/D513 (S7.3): set when the event is an SLO's transition — `ruleId` is then null. */
  sloId: string | null;
  /** The SLO's name at read time, or null. */
  sloName: string | null;
  severity: AlertSeverity;
  title: string;
  detail: string;
  /** Deep link into the product, or null. */
  link: string | null;
  delivery: AlertDelivery;
  /** ISO UTC. */
  at: string;
}

/** `listNotificationChannels(ws)` row. The target is ALWAYS masked on read (D487). */
export interface NotificationChannelRow {
  id: string;
  name: string;
  kind: NotificationChannelKind;
  /** scheme+host+last-4 — never the whole target, on any read path (D487). */
  targetMasked: string;
  enabled: boolean;
}
