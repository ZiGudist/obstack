/** Sample objectives in the product's own row type, measured by its own arithmetic. */
import { sloBudget, type SloIndicator, type SloRow } from "@/lib/slo-types";

const EVALUATED_AT = "2026-08-09T13:38:00.000Z";

/** The numbers and the status come from `sloBudget`, so a card cannot say "at risk" over a target it has missed. */
const slo = (
  id: string,
  name: string,
  indicator: SloIndicator,
  target: number,
  counts: { good: number; total: number },
  rest: { channel?: boolean; since?: string } = {},
): SloRow => {
  const { currentPct, budgetBurnedPct, status } = sloBudget(counts.good, counts.total, target);
  return {
    id,
    name,
    indicator,
    target,
    window: "7d",
    channelId: rest.channel ? "ch-incidents" : null,
    channelName: rest.channel ? "#incidents" : null,
    enabled: true,
    status,
    currentPct,
    budgetBurnedPct,
    goodCount: counts.good,
    totalCount: counts.total,
    evaluatedAt: EVALUATED_AT,
    lastTransitionAt: rest.since ?? null,
    onSchedule: true,
  };
};

export const slos: SloRow[] = [
  slo("slo-chat-latency", "Chat latency", { kind: "latency", service: "gateway", thresholdMs: 2000 }, 99, { good: 273400, total: 275716 }, { channel: true, since: "2026-08-09T13:12:00.000Z" }),
  slo("slo-availability", "API availability", { kind: "availability", service: "gateway" }, 99.5, { good: 275044, total: 275716 }, { channel: true, since: "2026-08-04T08:16:00.000Z" }),
  slo("slo-agent", "Agent runs", { kind: "availability", service: "agent-worker" }, 99.9, { good: 85552, total: 85672 }, { since: "2026-08-09T13:14:00.000Z" }),
  slo("slo-everything", "Everything under 10 s", { kind: "latency", service: null, thresholdMs: 10000 }, 99.5, { good: 360808, total: 361388 }, {}),
];
