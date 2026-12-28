import type { ReactNode } from "react";
import Link from "next/link";
import { fmtCost, fmtTokens } from "@/lib/format";
import { costCell, knownCost } from "@/lib/llm-labels";
import { COSTS_GROUP_CAP, COSTS_RANGES, costsHref, type CostsRange, type CostsReport } from "@/lib/costs-types";
import { HowToRead } from "@/components/ui/HowToRead";

/** D472: the label every sentence on this page uses for its range. */
export const RANGE_LABEL: Record<CostsRange, string> = {
  "24h": "24 hours",
  "7d": "7 days",
  "30d": "30 days",
};

/** D472: the chart heading's bucket noun for each range. */
const BUCKET_LABEL: Record<CostsRange, string> = {
  "24h": "hour",
  "7d": "6 hours",
  "30d": "day",
};

/** D472, frozen — always true, regardless of range: both edge bars are partial. */
const CHART_FOOTNOTE =
  "The first and last bars are partial — they cover the window's edges — so the bars sum to the total above.";

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-line bg-surface px-3.5 py-3">
      <p className="text-[12px] first-letter:uppercase text-faint">{label}</p>
      <p className="mt-1 tabular-nums text-[20px] font-medium text-ink">{value}</p>
    </div>
  );
}

/**
 * Spend over time, rendered as plain CSS bars rather than recharts: the
 * page-level requirement is a server component (D392 — there is no
 * selection or filtering here, so nothing needs client JS), and every
 * `report.series` bucket is rendered as given — the grid's length is
 * clock-dependent (D472) and this never assumes a count.
 */
function SpendBars({ series }: { series: CostsReport["series"] }) {
  const maxCost = Math.max(0, ...series.map((p) => p.costUsd));
  return (
    <div className="flex h-28 items-end gap-px" role="img" aria-label="spend over time">
      {series.map((p) => (
        <div
          key={p.t}
          className="flex-1 rounded-t-sm"
          style={{
            // A zero bucket is a measured zero, not a gap (`IssuesLive`'s
            // Spark): it keeps a floor in the muted colour so an hour with no
            // spend still occupies its slot — and so a window whose every call
            // was unpriced renders as a grid of zeros rather than a blank box
            // under a footnote about bars.
            height: p.costUsd > 0 ? `${Math.max((p.costUsd / maxCost) * 100, 2)}%` : "4%",
            background: p.costUsd > 0 ? "var(--color-llm)" : "var(--color-overlay)",
          }}
          title={`${p.t} · ${fmtCost(p.costUsd)} · ${p.calls} calls`}
        />
      ))}
    </div>
  );
}

type Spend = { costUsd: number; calls: number; uncountedCalls: number; unpricedCalls: number; freeCalls: number };

const unknownCalls = (of: Spend) => of.uncountedCalls + of.unpricedCalls;

export const missing = (of: Spend) => ({ callsWithoutCost: unknownCalls(of), freeCalls: of.freeCalls });

/** A sum of 0 tokens is a dash when a call left its count out: it is not 0. */
const tokens = (sum: number, of: Spend) => (sum === 0 && of.uncountedCalls > 0 ? "—" : fmtTokens(sum));

const REASON = { uncounted: "tokens not reported", unpriced: "unpriced: no price for the model" };

/**
 * Costs, live (D367): trace-derived LLM unit economics, fed exclusively by
 * `server/queries/costs.ts` through `costs/page.tsx`. No `@/mock/` import
 * anywhere in this file (A2) — everything the first design showed that has no
 * trace-derived counterpart (revenue, margin, infra $, forecasts) is ABSENT here
 * rather than zeroed (D362/D13): none of it has a field on `CostsReport` at all,
 * so none of it can be rendered.
 *
 * `byAttribute` is the section "cost by user" (`CostByAttribute.tsx`). It is handed in
 * because its rows come later than the report, and the page does not wait for them.
 *
 * D461: pricing happens at ingest, so a model with no price row lands in
 * `cost_usd` as 0, and so does a call whose sender did not report its tokens.
 * Every figure below that could be that silent zero is named "unknown" instead of
 * shown as `$0.00`, which is kept for calls ingest marked as free (`knownCost`):
 * `fmtCost` itself renders an exact 0 as "—", which is the wanted output for a
 * row without one known cost; the stat card, both cost cells and the closing
 * section all read the counts, so the honesty is never silent.
 */
export function CostsLive({
  report,
  attribute,
  byAttribute,
}: {
  report: CostsReport;
  /** What the last section splits the cost by, which the range links keep. */
  attribute: string;
  byAttribute: ReactNode;
}) {
  const { totals, range } = report;
  const rangeLabel = RANGE_LABEL[range];

  return (
    <div className="px-5 py-4">
      <div className="mb-1 flex items-center justify-between">
        <h1 className="font-display text-[19px] font-semibold text-ink">Costs</h1>
        <nav className="flex items-center gap-3 tabular-nums text-[13px] text-faint" aria-label="range">
          {COSTS_RANGES.map((r) => (
            <Link
              key={r}
              href={costsHref(r, attribute)}
              aria-current={r === range ? "page" : undefined}
              className={r === range ? "text-ink" : "hover:text-mid"}
            >
              {RANGE_LABEL[r]}
            </Link>
          ))}
        </nav>
      </div>
      {totals.calls === 0 ? (
        <div className="rounded-lg border border-line bg-surface px-3.5 py-6 text-center tabular-nums text-[14px] text-mid">
          <p>{`No LLM calls in this workspace's traces in the last ${rangeLabel}.`}</p>
          <p className="mt-1 text-[13px] text-faint">
            Every call to a model is priced as it arrives, from its model and its tokens.
          </p>
        </div>
      ) : (
        <>
          {/* stat row */}
          <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
            <Stat label={`LLM cost · last ${rangeLabel}`} value={knownCost(totals.costUsd, missing(totals))} />
            <Stat label="calls" value={totals.calls.toLocaleString("en-US")} />
            <Stat label="tokens in" value={tokens(totals.inputTokens, totals)} />
            <Stat label="tokens out" value={tokens(totals.outputTokens, totals)} />
            <Stat label="calls · cost unknown" value={unknownCalls(totals).toLocaleString("en-US")} />
          </div>

          {/* spend over time */}
          <section className="mb-4 rounded-lg border border-line bg-surface px-3.5 py-3">
            <h2 className="mb-2 text-[14px] first-letter:uppercase font-medium text-mid">
              {`Spend per ${BUCKET_LABEL[range]} · last ${rangeLabel}`}
            </h2>
            <SpendBars series={report.series} />
            <HowToRead className="mt-2">
              <p>
                Trace-derived LLM spend, priced at ingest from the model and token counts on every LLM
                span this workspace sent.
              </p>
              <p>{CHART_FOOTNOTE}</p>
            </HowToRead>
          </section>

          <div className="grid gap-4 xl:grid-cols-2">
            {/* by model */}
            <section className="min-w-0 overflow-x-auto rounded-lg border border-line bg-surface" data-tour="costs">
              <div className="border-b border-line px-3.5 py-2.5">
                <h2 className="text-[14px] first-letter:uppercase font-medium text-mid">cost by model</h2>
              </div>
              {report.totalModels > report.byModel.length && (
                <p className="border-b border-line px-3.5 py-2 tabular-nums text-[12px] text-faint">
                  {`showing ${COSTS_GROUP_CAP} of ${report.totalModels} models`}
                </p>
              )}
              <table className="w-full min-w-[560px] border-collapse">
                <thead>
                  <tr className="border-b border-line text-left text-[12px] [&_th]:first-letter:uppercase text-faint">
                    <th className="py-2 pl-3.5 font-medium">model</th>
                    <th className="py-2 pl-4 font-medium">system</th>
                    <th className="py-2 pl-4 text-right font-medium">cost</th>
                    <th className="py-2 pl-4 text-right font-medium">calls</th>
                    <th className="py-2 pl-4 text-right font-medium">tokens in</th>
                    <th className="py-2 pr-3.5 pl-4 text-right font-medium">tokens out</th>
                  </tr>
                </thead>
                <tbody>
                  {report.byModel.map((m) => (
                    <tr key={m.model} className="border-b border-line/50 last:border-0">
                      <td className="py-2.5 pl-3.5 tabular-nums text-[13px] text-ink">
                        {m.model === "" ? "unknown" : m.model}
                      </td>
                      <td className="py-2.5 pl-4 tabular-nums text-[13px] text-faint">{m.system}</td>
                      <td className="py-2.5 pl-4 text-right whitespace-nowrap tabular-nums text-[13px] text-mid">{costCell(m.costUsd, missing(m), m.calls)}</td>
                      <td className="py-2.5 pl-4 text-right tabular-nums text-[13px] text-mid">
                        {m.calls.toLocaleString("en-US")}
                      </td>
                      <td className="py-2.5 pl-4 text-right tabular-nums text-[13px] text-faint">
                        {tokens(m.inputTokens, m)}
                      </td>
                      <td className="py-2.5 pr-3.5 pl-4 text-right tabular-nums text-[13px] text-faint">
                        {tokens(m.outputTokens, m)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>

            {/* by service */}
            <section className="min-w-0 overflow-x-auto rounded-lg border border-line bg-surface">
              <div className="border-b border-line px-3.5 py-2.5">
                <h2 className="text-[14px] first-letter:uppercase font-medium text-mid">cost by service</h2>
              </div>
              {report.totalServices > report.byService.length && (
                <p className="border-b border-line px-3.5 py-2 tabular-nums text-[12px] text-faint">
                  {`showing ${COSTS_GROUP_CAP} of ${report.totalServices} services`}
                </p>
              )}
              <table className="w-full min-w-[420px] border-collapse">
                <thead>
                  <tr className="border-b border-line text-left text-[12px] [&_th]:first-letter:uppercase text-faint">
                    <th className="py-2 pl-3.5 font-medium">service</th>
                    <th className="py-2 text-right font-medium">cost</th>
                    <th className="py-2 pl-4 text-right font-medium">calls</th>
                    <th className="py-2 pr-3.5 pl-4 text-right font-medium">models</th>
                  </tr>
                </thead>
                <tbody>
                  {report.byService.map((s) => (
                    <tr key={s.service} className="border-b border-line/50 last:border-0">
                      <td className="py-2.5 pl-3.5 tabular-nums text-[13px] text-ink">
                        {s.service === "" ? "(no service)" : s.service}
                      </td>
                      <td className="py-2.5 text-right tabular-nums text-[13px] text-mid">{costCell(s.costUsd, missing(s), s.calls)}</td>
                      <td className="py-2.5 pl-4 text-right tabular-nums text-[13px] text-mid">
                        {s.calls.toLocaleString("en-US")}
                      </td>
                      <td className="py-2.5 pr-3.5 pl-4 text-right tabular-nums text-[13px] text-faint">
                        {s.modelCount}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>

            {byAttribute}
          </div>

          {unknownCalls(totals) > 0 && (
            <section className="mt-4 rounded-lg border border-line bg-surface">
              <div className="border-b border-line px-3.5 py-2.5">
                <h2 className="text-[14px] first-letter:uppercase font-medium text-mid">calls without a known cost</h2>
              </div>
              <div className="space-y-2 px-3.5 py-2.5 tabular-nums text-[13px] leading-relaxed text-faint">
                {totals.uncountedCalls > 0 && (
                  <p>
                    {`${totals.uncountedCalls} calls did not report all of their tokens, so the totals above can be too low. A stream without usage, a stream left early or a failed call often reports none.`}
                  </p>
                )}
                {totals.unpricedCalls > 0 && (
                  <p>
                    {`${totals.unpricedCalls} calls across ${report.totalUnpricedModels} models carry no price row, so their cost is unknown — not $0.`}{" "}
                    <Link
                      href="/app/docs/what-obstack-does-not-do"
                      className="underline decoration-line underline-offset-2 hover:text-mid"
                    >
                      why
                    </Link>
                  </p>
                )}
              </div>
              {report.totalUnknownCosts > report.unknownCosts.length && (
                <p className="border-t border-line px-3.5 py-2 tabular-nums text-[12px] text-faint">
                  {`showing ${COSTS_GROUP_CAP} of ${report.totalUnknownCosts}`}
                </p>
              )}
              <table className="w-full min-w-[320px] border-collapse">
                <thead>
                  <tr className="border-b border-t border-line text-left text-[12px] [&_th]:first-letter:uppercase text-faint">
                    <th className="py-2 pl-3.5 font-medium">model</th>
                    <th className="py-2 text-right font-medium">calls</th>
                    <th className="py-2 pr-3.5 pl-4 text-right font-medium">why</th>
                  </tr>
                </thead>
                <tbody>
                  {report.unknownCosts.map((u) => (
                    <tr key={`${u.model} ${u.reason}`} className="border-b border-line/50 last:border-0">
                      <td className="py-2.5 pl-3.5 tabular-nums text-[13px] text-ink">
                        {u.model === "" ? "unknown" : u.model}
                      </td>
                      <td className="py-2.5 text-right tabular-nums text-[13px] text-mid">
                        {u.calls.toLocaleString("en-US")}
                      </td>
                      <td className="py-2.5 pr-3.5 pl-4 text-right tabular-nums text-[13px] text-faint">{REASON[u.reason]}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
        </>
      )}
    </div>
  );
}
