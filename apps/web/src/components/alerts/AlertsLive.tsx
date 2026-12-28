import Link from "next/link";
import { ArrowUpRight, BookOpen } from "lucide-react";
import {
  formatAlertCondition,
  type AlertEventRow,
  type AlertRuleRow,
  type FiringGroups,
  type NotificationChannelRow,
} from "@/lib/alert-types";
import type { RuleStart } from "./condition-draft";
import { ChannelManager, NewRuleButton, RuleControls } from "./AlertsEditor";

/**
 * Alerts, live (S7.1 T6): a SERVER component fed exclusively by
 * `server/alerts.ts` through `alerts/page.tsx`. No `@/mock/` import anywhere
 * in this file — the fixture's anomaly events (token-spend spike, tool-failure
 * cluster) and one-click remediation `actions` have no evaluated counterpart,
 * so they are ABSENT rather than staged (D13/packet §0); what the feed shows
 * is an event a rule's own evaluation produced, with its delivery truth —
 * `failed` included, honestly (D485).
 *
 * The interactive parts live next door in `AlertsEditor.tsx` (client): every
 * mutation is a server action, and its answer is either the store's own
 * sentence (printed verbatim) or the fresh row, after which `router.refresh()`
 * re-reads this page — one definition of what the surface shows.
 *
 * `readOnlyAction` is the demo's (`AlertsMock.tsx`): it has no session to write
 * with, so every control that would write is left out, and this is rendered
 * where the first of them was. `intro` is the demo's too, a line under the title.
 */
const sevStyle = {
  critical: { color: "var(--color-err)", label: "CRITICAL" },
  warning: { color: "var(--color-warn)", label: "WARNING" },
  info: { color: "var(--color-mid)", label: "INFO" },
} as const;

/** D485: the delivery truth, one style per state — a failed webhook is a fact
 *  the feed states, never a row quietly dropped. */
const deliveryStyle = {
  pending: { color: "var(--color-faint)", label: "pending" },
  delivered: { color: "var(--color-ok)", label: "delivered" },
  failed: { color: "var(--color-err)", label: "delivery failed" },
} as const;

/** ": web-3, db-1 and 4 more", or nothing for a rule on everything together. */
function firingNames(groups: FiringGroups | undefined): string {
  if (!groups) return "";
  const rest = groups.all - groups.names.length;
  return `: ${groups.names.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
}

export function AlertsLive({
  rules,
  firing,
  events,
  channels,
  newRule,
  readOnlyAction,
  intro,
}: {
  rules: AlertRuleRow[];
  /** By the id of a rule that watches each server or container on its own: which of them are firing. */
  firing?: Map<string, FiringGroups>;
  events: AlertEventRow[];
  channels: NotificationChannelRow[];
  /** What a new rule is to watch, when the address says so. */
  newRule?: RuleStart;
  readOnlyAction?: React.ReactNode;
  intro?: React.ReactNode;
}) {
  const active = rules.filter((r) => r.enabled).length;

  return (
    <div className="px-5 py-4">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <h1 className="font-display text-[19px] font-semibold text-ink">Alerts</h1>
        {readOnlyAction ?? <NewRuleButton channels={channels} start={newRule} />}
      </div>
      {intro && <p className="-mt-2 mb-4 max-w-3xl text-[12.5px] leading-relaxed text-mid">{intro}</p>}

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_420px]">
        {/* the event feed — what evaluation produced, newest first */}
        <section className="min-w-0">
          <h2 className="mb-2 font-mono text-[11px] uppercase tracking-widest text-faint">
            events · newest first
          </h2>
          {events.length === 0 ? (
            <div className="rounded-lg border border-line bg-surface p-6 text-center">
              <p className="font-mono text-[13px] text-mid">
                no alert events yet — enabled rules evaluate against your own telemetry about once
                a minute
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              {events.map((e) => (
                <div key={e.id} className="rounded-lg border border-line bg-surface p-3.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span
                      className="rounded-[3px] px-1.5 py-px font-mono text-[9.5px] tracking-wide"
                      style={{
                        color: sevStyle[e.severity].color,
                        background: `color-mix(in srgb, ${sevStyle[e.severity].color} 12%, transparent)`,
                      }}
                    >
                      {sevStyle[e.severity].label}
                    </span>
                    <h3 className="text-[13.5px] font-medium text-ink">{e.title}</h3>
                    <span className="ml-auto font-mono text-[10.5px] text-faint">
                      {e.at.slice(0, 16).replace("T", " ")} UTC
                    </span>
                  </div>
                  <p className="mt-1.5 text-[12.5px] leading-relaxed text-mid">{e.detail}</p>
                  <div className="mt-2 flex flex-wrap items-center gap-3">
                    <span
                      className="font-mono text-[10.5px]"
                      style={{ color: deliveryStyle[e.delivery].color }}
                    >
                      {deliveryStyle[e.delivery].label}
                    </span>
                    {e.ruleName && (
                      <span className="font-mono text-[10.5px] text-faint">rule: {e.ruleName}</span>
                    )}
                    {e.sloName && (
                      <span className="font-mono text-[10.5px] text-faint">slo: {e.sloName}</span>
                    )}
                    {e.link && (
                      <Link
                        href={e.link}
                        className="inline-flex items-center gap-1 font-mono text-[11px] hover:underline"
                        style={{ color: "var(--color-api)" }}
                      >
                        view evidence <ArrowUpRight className="h-3 w-3" />
                      </Link>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>

        <div className="min-w-0 space-y-5">
          {/* rules */}
          <section className="min-w-0">
            <h2 className="mb-2 font-mono text-[11px] uppercase tracking-widest text-faint">
              rules · {active} active
            </h2>
            {rules.length === 0 ? (
              <div className="rounded-lg border border-line bg-surface p-5 text-center">
                <p className="font-mono text-[12.5px] text-mid">
                  no rules yet — a rule is a threshold over your own metrics, traces or log lines, or a job
                  that has to run
                </p>
              </div>
            ) : (
              <div className="rounded-lg border border-line bg-surface">
                {rules.map((r) => (
                  <div key={r.id} className="border-b border-line/50 px-3.5 py-2.5 last:border-0">
                    {readOnlyAction ? (
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-[13px] font-medium text-ink">{r.name}</p>
                        <span className="font-mono text-[10px] text-faint">{r.enabled ? "on" : "off"}</span>
                      </div>
                    ) : (
                      <RuleControls rule={r} channels={channels} />
                    )}
                    <p className="mt-0.5 font-mono text-[10.5px] text-mid">
                      {formatAlertCondition(r.condition)}
                    </p>
                    <p className="mt-0.5 font-mono text-[10px] text-faint">
                      → {r.channelName} ·{" "}
                      {r.lastTriggeredAt
                        ? `last triggered ${r.lastTriggeredAt.slice(0, 16).replace("T", " ")} UTC`
                        : "never triggered"}
                      {r.state === "firing" && (
                        <span className="ml-1.5" style={{ color: "var(--color-err)" }}>
                          · firing{firingNames(firing?.get(r.id))}
                        </span>
                      )}
                    </p>
                    {r.enabled && r.lastRunAt !== undefined && (
                      <p className="mt-0.5 font-mono text-[10px] text-faint">
                        {r.lastRunAt
                          ? `last ran ${r.lastRunAt.slice(0, 16).replace("T", " ")} UTC`
                          : "no run seen yet: it can alert from the first one on"}
                      </p>
                    )}
                    {r.unchecked && (
                      <p className="mt-0.5 font-mono text-[10px]" style={{ color: "var(--color-warn)" }}>
                        not checked since {r.unchecked.since.slice(0, 16).replace("T", " ")} UTC: {r.unchecked.why}
                      </p>
                    )}
                    {r.runbook && (
                      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                        <span className="flex items-center gap-1 rounded-[4px] border border-line bg-raised px-1.5 py-0.5 font-mono text-[9.5px] text-mid">
                          <BookOpen className="h-2.5 w-2.5 text-faint" />
                          {r.runbook}
                        </span>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* channels — where events deliver */}
          {readOnlyAction ? (
            <section className="min-w-0">
              <h2 className="mb-2 font-mono text-[11px] uppercase tracking-widest text-faint">channels</h2>
              <div className="rounded-lg border border-line bg-surface">
                {channels.map((c) => (
                  <div key={c.id} className="border-b border-line/50 px-3.5 py-2.5 last:border-0">
                    <p className="text-[13px] font-medium text-ink">{c.name}</p>
                    <p className="mt-0.5 break-all font-mono text-[10px] text-faint">
                      {c.kind} · {c.targetMasked}
                    </p>
                  </div>
                ))}
              </div>
            </section>
          ) : (
            <ChannelManager channels={channels} />
          )}
        </div>
      </div>
    </div>
  );
}
