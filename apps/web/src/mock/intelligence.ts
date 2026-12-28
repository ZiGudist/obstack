/** Sample alerts in the product's own row types, and the deploys and cost ideas of the planned Evals page. */
import type { AlertEventRow, AlertRuleRow, NotificationChannelRow } from "@/lib/alert-types";

export const alertChannels: NotificationChannelRow[] = [
  { id: "ch-incidents", name: "#incidents", kind: "slack_webhook", targetMasked: "https://hooks.slack.com/...x8Qa", enabled: true },
  { id: "ch-ops", name: "ops webhook", kind: "webhook", targetMasked: "https://hooks.loopwork.example/...tack", enabled: true },
];

/**
 * Every rule is one the evaluator accepts: a threshold on a trace signal, on a
 * metric the app sends or on a number of its log lines, or a job that has to run. `corpus-honesty.test.ts` runs the product's own
 * validator over them, so the demo cannot offer a rule nobody can write.
 */
export const alertRules: AlertRuleRow[] = [
  {
    id: "rule-error-rate",
    name: "Error rate",
    condition: { source: "trace", signal: "error_rate_pct", service: null, window: "15m", op: ">", threshold: 5 },
    severity: "critical",
    channelId: "ch-incidents",
    channelName: "#incidents",
    enabled: true,
    runbook: "https://wiki.loopwork.example/runbooks/error-rate",
    state: "ok",
    lastTriggeredAt: "2026-08-09T13:06:10.000Z",
  },
  {
    id: "rule-slow-requests",
    name: "Slow requests",
    condition: { source: "trace", signal: "p95_ms", service: "gateway", window: "15m", op: ">", threshold: 8000 },
    severity: "warning",
    channelId: "ch-incidents",
    channelName: "#incidents",
    enabled: true,
    runbook: "https://wiki.loopwork.example/runbooks/latency",
    state: "ok",
    lastTriggeredAt: "2026-08-09T13:07:12.000Z",
  },
  {
    id: "rule-queue-depth",
    name: "Queue depth",
    condition: {
      source: "metric",
      metric: "worker.queue.depth",
      type: "gauge",
      agg: "max",
      window: "5m",
      op: ">",
      threshold: 100,
      filters: { queue: "ticket-events" },
      onNoData: "alert",
    },
    severity: "warning",
    channelId: "ch-ops",
    channelName: "ops webhook",
    enabled: true,
    runbook: null,
    state: "ok",
    lastTriggeredAt: "2026-08-09T13:08:33.000Z",
  },
  {
    id: "rule-tool-timeouts",
    name: "Tool timeouts",
    condition: {
      source: "metric",
      metric: "agent.tool.timeouts",
      type: "sum",
      agg: "sum",
      window: "5m",
      op: ">",
      threshold: 10,
      filters: { tool: "search_kb" },
    },
    severity: "warning",
    channelId: "ch-incidents",
    channelName: "#incidents",
    enabled: true,
    runbook: null,
    state: "ok",
    lastTriggeredAt: "2026-08-09T12:58:20.000Z",
  },
  {
    id: "rule-slow-queries",
    name: "Slow queries",
    condition: { source: "log", service: "postgres", minSeverity: null, text: "slow query", window: "15m", op: ">", threshold: 3 },
    severity: "warning",
    channelId: "ch-ops",
    channelName: "ops webhook",
    enabled: true,
    runbook: null,
    state: "ok",
    lastTriggeredAt: null,
  },
  {
    id: "rule-replica-disk",
    name: "db-replica-1: disk",
    condition: {
      source: "metric",
      metric: "system.filesystem.utilization",
      type: "gauge",
      agg: "max",
      window: "15m",
      op: ">",
      threshold: 0.9,
      filters: { "host.name": "db-replica-1" },
    },
    severity: "warning",
    channelId: "ch-ops",
    channelName: "ops webhook",
    enabled: true,
    runbook: null,
    state: "firing",
    lastTriggeredAt: "2026-08-09T11:50:10.000Z",
  },
  {
    id: "rule-refunds-run",
    name: "Refund workflow runs",
    condition: { source: "job", job: "Refund requests", service: "n8n", every: "12h" },
    severity: "warning",
    channelId: "ch-ops",
    channelName: "ops webhook",
    enabled: true,
    runbook: null,
    state: "ok",
    lastTriggeredAt: null,
    lastRunAt: "2026-08-09T12:14:15.412Z",
  },
  {
    id: "rule-agent-steps",
    name: "Agent runs too long",
    condition: {
      source: "metric",
      metric: "agent.run.steps",
      type: "histogram",
      agg: "p99",
      window: "30m",
      op: ">",
      threshold: 12,
      filters: {},
    },
    severity: "info",
    channelId: "ch-ops",
    channelName: "ops webhook",
    enabled: false,
    runbook: null,
    state: "ok",
    lastTriggeredAt: "2026-08-06T17:42:05.000Z",
  },
];

const event = (
  id: string,
  at: string,
  severity: AlertEventRow["severity"],
  title: string,
  detail: string,
  source: { rule: string } | { slo: string },
): AlertEventRow => {
  const rule = "rule" in source ? alertRules.find((r) => r.name === source.rule) : undefined;
  return {
    id,
    ruleId: rule?.id ?? null,
    ruleName: rule?.name ?? null,
    sloId: "slo" in source ? "slo-chat-latency" : null,
    sloName: "slo" in source ? source.slo : null,
    severity,
    title,
    detail,
    // The evaluator links only what a rule on log lines counted, and the demo's has not fired.
    link: null,
    delivery: "delivered",
    at: `2026-08-09T${at}.000Z`,
  };
};

/** The afternoon's events, in the evaluator's own words (`alerting/event_text.go`, `slo_text.go`). */
export const alertEvents: AlertEventRow[] = [
  event(
    "evt-7",
    "13:31:10",
    "info",
    "Error rate: resolved",
    "error_rate_pct across all services over the last 15m measured 3.8%, back within the 5% threshold.",
    { rule: "Error rate" },
  ),
  event(
    "evt-6",
    "13:29:33",
    "info",
    "Queue depth: resolved",
    "worker.queue.depth (gauge max) over the last 5m filtered to queue=ticket-events measured 8, back within the 100 threshold.",
    { rule: "Queue depth" },
  ),
  event(
    "evt-5",
    "13:12:00",
    "warning",
    "Chat latency: at risk — 84% of the error budget consumed",
    "99% of traces under 2000 ms over 7d · service gateway: 99.16% over the last 7d (273,400 of 275,716 traces good); 84% of the error budget consumed.",
    { slo: "Chat latency" },
  ),
  event(
    "evt-4",
    "13:08:33",
    "warning",
    "Queue depth: 214 > 100",
    "worker.queue.depth (gauge max) over the last 5m filtered to queue=ticket-events measured 214 against a threshold of 100.",
    { rule: "Queue depth" },
  ),
  event(
    "evt-3",
    "13:07:12",
    "warning",
    "Slow requests: 9980ms > 8000ms",
    "p95_ms for service gateway over the last 15m measured 9980ms against a threshold of 8000ms.",
    { rule: "Slow requests" },
  ),
  event(
    "evt-2",
    "13:06:10",
    "critical",
    "Error rate: 14.2% > 5%",
    "error_rate_pct across all services over the last 15m measured 14.2% against a threshold of 5%.",
    { rule: "Error rate" },
  ),
  event(
    "evt-1",
    "12:58:20",
    "warning",
    "Tool timeouts: 11 > 10",
    "agent.tool.timeouts (sum sum) over the last 5m filtered to tool=search_kb measured 11 against a threshold of 10.",
    { rule: "Tool timeouts" },
  ),
  event(
    "evt-0",
    "11:50:10",
    "warning",
    "db-replica-1: disk: 0.9001 > 0.9",
    "system.filesystem.utilization (gauge max) over the last 15m filtered to host.name=db-replica-1 measured 0.9001 against a threshold of 0.9.",
    { rule: "db-replica-1: disk" },
  ),
];

export interface Deploy {
  sha: string;
  time: string;
  author: string;
  confidenceBefore: number;
  confidenceAfter: number;
  costPerReqBefore: number;
  costPerReqAfter: number;
  regression: boolean;
  note?: string;
}

export const deploys: Deploy[] = [
  {
    sha: "f4a2c91",
    time: "Aug 9, 11:40",
    author: "nour",
    confidenceBefore: 0.91,
    confidenceAfter: 0.92,
    costPerReqBefore: 0.021,
    costPerReqAfter: 0.019,
    regression: false,
    note: "prompt: tightened draft_reply system prompt",
  },
  {
    sha: "b81de07",
    time: "Aug 8, 14:12",
    author: "omar",
    confidenceBefore: 0.92,
    confidenceAfter: 0.78,
    costPerReqBefore: 0.019,
    costPerReqAfter: 0.024,
    regression: true,
    note: "swapped classify_intent to larger model + longer context",
  },
  {
    sha: "9cc41f2",
    time: "Aug 7, 09:55",
    author: "salma",
    confidenceBefore: 0.9,
    confidenceAfter: 0.92,
    costPerReqBefore: 0.02,
    costPerReqAfter: 0.019,
    regression: false,
    note: "kb retrieval: rerank top-8 → top-4",
  },
];

export interface CostRec {
  title: string;
  detail: string;
  savings: string;
}

export const costRecs: CostRec[] = [
  {
    title: "Route classify_intent to claude-haiku-4-5 everywhere",
    detail:
      "8.1% of classify calls still hit claude-sonnet-5 via the bulk path. Confidence delta between models on this step is 0.00 across 4,120 sampled runs.",
    savings: "~$96/mo",
  },
  {
    title: "Trim draft_reply context: drop KB articles below relevance 0.4",
    detail:
      "31% of prompt tokens come from low-relevance KB articles that the reply never cites. Trimming them shows no confidence change on replayed traces.",
    savings: "~$210/mo",
  },
  {
    title: "Cache classify_intent for duplicate webhook deliveries",
    detail:
      "6.2% of ticket events are redelivered duplicates (same ticket.id + hash) re-classified from scratch.",
    savings: "~$41/mo",
  },
];
