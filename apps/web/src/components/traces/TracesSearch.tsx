"use client";

import { useCallback, useState, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ChevronLeft, ChevronRight, Search, SlidersHorizontal, X } from "lucide-react";
import { fmtCost, fmtMs, fmtTokens, when } from "@/lib/format";
import { costCell, withUnknown } from "@/lib/llm-labels";
import { lookBackMs, lookBackWords, type LookBack } from "@/lib/look-back";
import { LayerDot } from "@/components/ui/LayerChip";
import { SavedViewsMenu } from "@/components/saved-views/SavedViewsMenu";
import { EmptyList, KeepsLess, RangeOptions, SearchesLess } from "@/components/ui/LookBack";
import { AddAttributeFilter, AttributeFilters } from "@/components/traces/AttributeFilters";
import { useAttributeNames } from "@/components/ui/AttributeNames";
import {
  TRACE_STATUSES,
  onlyTraceRange,
  parseTracesUrl,
  tracesHref,
  tracesSearchString,
  tracesViewFilters,
  type TracesFilters,
} from "@/lib/traces-filter";
import { useFilterUrlSync } from "@/lib/use-filter-url-sync";
import type { Layer, Trace } from "@/lib/types";

const serviceLayer: Record<string, Layer> = {
  gateway: "api",
  "agent-worker": "agent",
  tools: "tool",
  "sync-worker": "infra",
};

/**
 * Cost bounds the bar offers. The ladder is the control's vocabulary, not the
 * filter's range: the URL contract takes any number, so a deep link or a saved
 * view carrying a bound off the ladder still filters — the select just has no
 * option to show for it.
 */
const COST_STEPS = [0.01, 0.1, 1] as const;

/**
 * The traces filter bar. Every control's value lives in the URL and matching
 * happens server-side through the facade — nothing here filters `traces`, which
 * would fork the matching rules per mode (D13).
 *
 * Two directions of flow, and both are the URL:
 * - an edit lands in `edited`, is serialized, and (debounced, so a typed word is
 *   one list query rather than one per keystroke) replaces the URL;
 * - a URL that moves underneath the bar — back/forward, a link into a filtered
 *   view, a saved view applied — is adopted into `edited`, so the inputs never
 *   keep mount-time values while the list shows something else.
 *
 * Both directions are `useFilterUrlSync` (D72), shared with `/app/logs`: the
 * rule for telling an echo of this bar's own navigation from someone else's is
 * one tested module, not one implementation per surface.
 *
 * `service` and `model` are typed exactly rather than picked from a list: the
 * facade has no distinct-values entry point for them, and a hardcoded option
 * list would be the mock's vocabulary — buttons that reliably return nothing on
 * real data, which is why the shipped presets were dropped (D47(iv)). The names
 * of the attributes are typed too, with those of the workspace's own spans on offer.
 */
export function TracesSearch({
  traces,
  total,
  nowMs,
  pageCount,
  filters,
  ranges,
  longest,
  asked,
  stopped,
}: {
  traces: Trace[];
  total: number;
  /** the request's reference clock, per mode (D50/D64) — never sampled here */
  nowMs: number;
  pageCount: number;
  filters: TracesFilters;
  /** what the workspace keeps: the ranges to choose from */
  ranges: LookBack[];
  /** the longest of them that this search reads whole; these rows are never from further back */
  longest: LookBack;
  /** the range in the address */
  asked: LookBack;
  /** the search took too long, so nobody knows what matches */
  stopped: boolean;
}) {
  // The APPLIED bound, not a fixed string and not the pending one: these rows and this
  // total came from it (D50).
  const searched = lookBackMs(filters.range) > lookBackMs(longest) ? longest : filters.range;
  const router = useRouter();
  const [edited, setEdited] = useState<TracesFilters>(filters);
  const { names, ask } = useAttributeNames(edited.range);

  useFilterUrlSync({
    urlSearch: tracesSearchString(filters),
    editedSearch: tracesSearchString(edited),
    navigate: useCallback(
      (search: string) => router.replace(tracesHref(search), { scroll: false }),
      [router],
    ),
    onAdopt: () => setEdited(filters),
  });

  const [open, setOpen] = useState(false);
  const active = activeFilters(edited);

  // Any filter change is a new question, so it starts at the first page; the
  // pager is the only control that moves `page`.
  const update = (patch: Partial<TracesFilters>) =>
    setEdited((f) => ({ ...f, ...patch, page: 1 }));

  return (
    <div className="px-5 py-4">
      <div className="mb-4 flex items-center justify-between">
        <h1 className="font-display text-[19px] font-semibold text-ink">Traces</h1>
        <span className="tabular-nums text-[13px] text-faint">
          last {lookBackWords(searched)} · {stopped ? "stopped" : `${traces.length} of ${total} traces`}
        </span>
      </div>

      {/* filter bar */}
      <div className="mb-3 flex flex-wrap items-center gap-2" data-tour="traces">
        <div className="relative min-w-[240px] flex-1">
          <Search className="absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
          <input
            value={edited.q}
            onChange={(e) => update({ q: e.target.value })}
            placeholder="Search traces, spans, prompts, logs…"
            className="w-full rounded-md border border-line bg-surface py-1.5 pr-3 pl-8 text-[14px] text-ink placeholder:text-faint focus:border-line-strong focus:outline-none"
          />
        </div>
        <select
          value={edited.range}
          onChange={(e) => update({ range: e.target.value as TracesFilters["range"] })}
          aria-label="Time range filter"
          className="rounded-md border border-line bg-surface px-2.5 py-1.5 text-[14px] text-mid focus:border-line-strong focus:outline-none"
        >
          <RangeOptions ranges={ranges} />
        </select>
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          aria-controls="trace-filters"
          className="flex items-center gap-1.5 rounded-md border border-line bg-surface px-2.5 py-1.5 text-[14px] text-mid hover:border-line-strong hover:text-ink"
        >
          <SlidersHorizontal className="h-3.5 w-3.5" />
          Filters
          {active.length > 0 && (
            <span className="min-w-5 rounded-full bg-overlay px-1.5 text-center text-[12px] text-ink tabular-nums">{active.length}</span>
          )}
        </button>
        {/* Views come from the workspace's rows and nowhere else: one filter
            set, replaced whole, back to the first page. */}
        <SavedViewsMenu
          surface="traces"
          filters={tracesViewFilters(edited)}
          // By its address, so that the page cuts a range the plan no longer keeps, and says so.
          onApply={(view) => router.replace(tracesHref(tracesSearchString(parseTracesUrl(view))), { scroll: false })}
        />
        {/* Closed, what is set stays in view, and one press takes it away. */}
        {!open &&
          active.map(({ name, value, clear }, i) => (
            <button
              key={`${i} ${name}`}
              type="button"
              onClick={() => update(clear)}
              aria-label={`Remove the filter ${name}: ${value}`}
              className="flex max-w-full items-center gap-1.5 rounded-md bg-raised px-2 py-1 text-[13px] text-mid hover:text-ink"
            >
              <span className="truncate">
                {name}: <span className="text-ink">{value}</span>
              </span>
              <X className="h-3 w-3 shrink-0" />
            </button>
          ))}
        {/* Hidden and not taken away: a link or a saved view fills these while they are closed. */}
        <div
          id="trace-filters"
          hidden={!open}
          className="basis-full rounded-lg border border-line bg-surface p-3.5 [&:not([hidden])]:flex [&:not([hidden])]:flex-wrap [&:not([hidden])]:items-end [&:not([hidden])]:gap-3"
        >
          <label className={PICK_LABEL}>
            Service
            <input
              value={edited.service}
              onChange={(e) => update({ service: e.target.value })}
              placeholder="any"
              aria-label="Service filter"
              className={PICK}
            />
          </label>
          <label className={PICK_LABEL}>
            Model
            <input
              value={edited.model}
              onChange={(e) => update({ model: e.target.value })}
              placeholder="any"
              aria-label="Model filter"
              className={PICK}
            />
          </label>
          <label className={PICK_LABEL}>
            Status
            <select
              value={edited.status}
              onChange={(e) => update({ status: e.target.value as TracesFilters["status"] })}
              aria-label="Status filter"
              className={PICK}
            >
              {TRACE_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          </label>
          <label className={PICK_LABEL}>
            Duration
            <select
              value={edited.minMs}
              onChange={(e) => update({ minMs: Number(e.target.value) })}
              aria-label="Duration filter"
              className={PICK}
            >
              <option value={0}>any</option>
              <option value={1000}>&gt; 1s</option>
              <option value={5000}>&gt; 5s</option>
              <option value={10000}>&gt; 10s</option>
            </select>
          </label>
          <label className={PICK_LABEL}>
            Cost over
            <select
              value={edited.minCost}
              onChange={(e) => update({ minCost: Number(e.target.value) })}
              aria-label="Minimum cost filter"
              className={PICK}
            >
              <option value={0}>any</option>
              {COST_STEPS.map((c) => (
                <option key={c} value={c}>
                  &gt; {fmtCost(c)}
                </option>
              ))}
            </select>
          </label>
          <label className={PICK_LABEL}>
            Cost up to
            <select
              value={edited.maxCost}
              onChange={(e) => update({ maxCost: Number(e.target.value) })}
              aria-label="Maximum cost filter"
              className={PICK}
            >
              <option value={-1}>any</option>
              {COST_STEPS.map((c) => (
                <option key={c} value={c}>
                  ≤ {fmtCost(c)}
                </option>
              ))}
            </select>
          </label>
          {/* A new row is empty and asks nothing yet, so it leaves the page where it is. */}
          <AddAttributeFilter
            count={edited.attributes.length}
            onAdd={() => setEdited((f) => ({ ...f, attributes: [...f.attributes, { key: "", value: "" }] }))}
          />
          <AttributeFilters
            filters={edited.attributes}
            names={names}
            onAskNames={ask}
            onChange={(attributes) => update({ attributes })}
          />
        </div>
      </div>

      <KeepsLess asked={asked} kept={ranges[ranges.length - 1]} />
      <SearchesLess range={filters.range} searched={searched} />

      {/* results */}
      <div className="overflow-x-auto rounded-lg border border-line bg-surface">
        <table className="w-full min-w-[820px] border-collapse text-[14px]">
          <thead>
            <tr className="border-b border-line text-left text-[12px] [&_th]:first-letter:uppercase text-faint">
              <th className="py-2 pl-3 font-medium">trace</th>
              <th className="py-2 pl-3 font-medium">layers</th>
              <th className="py-2 pl-3 text-right font-medium">duration</th>
              <th className="py-2 pl-3 text-right font-medium">tokens</th>
              <th className="py-2 pl-3 text-right font-medium">cost</th>
              <th className="py-2 pl-4 font-medium">model</th>
              <th className="py-2 pr-3 text-right font-medium">age</th>
            </tr>
          </thead>
          <tbody>
            {traces.length === 0 && (
              <tr>
                <td colSpan={7} className="px-3 py-10 text-center text-[13px] text-faint">
                  {/* On a phone the table is wider than the screen, and the way out has to be on it. */}
                  <div className="max-md:w-[calc(100vw-66px)]">
                    <EmptyList
                      what="traces"
                      stopped={stopped}
                      period={`in the last ${lookBackWords(searched)}`}
                      filtered={!onlyTraceRange(filters)}
                      further={
                        searched === longest
                          ? null
                          : { range: longest, href: tracesHref(tracesSearchString({ ...filters, range: longest, page: 1 })) }
                      }
                      connect={{ label: "connect an app", href: "/app/onboarding" }}
                    />
                  </div>
                </td>
              </tr>
            )}
            {traces.map((t) => (
              <tr key={t.id} className="group border-b border-line/50 last:border-0 hover:bg-raised">
                <td className="py-0 pl-3">
                  <Link href={`/app/traces/${t.id}`} title={`Trace ${t.id}`} className="flex items-center gap-2.5 py-2">
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{
                        background: t.status === "ok" ? "var(--color-ok)" : "var(--color-err)",
                      }}
                    />
                    <span className="max-w-[32rem] min-w-0">
                      <span title={t.rootName} className="block truncate tabular-nums text-[13px] text-ink">
                        {t.rootName}
                      </span>
                      <span className="flex gap-1.5 text-[12px] text-faint">
                        {t.service && (
                          <>
                            <span title={t.service} className="min-w-0 truncate">
                              {t.service}
                            </span>
                            <span className="shrink-0">·</span>
                          </>
                        )}
                        <span className="shrink-0 font-mono">{t.id.slice(0, 8)}</span>
                      </span>
                    </span>
                  </Link>
                </td>
                <td className="py-2 pl-3">
                  <span className="flex items-center gap-1">
                    {t.services.map((s) => (
                      <LayerDot key={s} layer={serviceLayer[s] ?? "infra"} />
                    ))}
                    {t.models.length > 0 && <LayerDot layer="llm" />}
                  </span>
                </td>
                <td
                  className="py-2 pl-3 text-right tabular-nums text-[13px]"
                  style={{
                    color: t.durationMs > 5000 ? "var(--color-warn)" : "var(--color-mid)",
                  }}
                >
                  {fmtMs(t.durationMs)}
                </td>
                <td className="py-2 pl-3 text-right whitespace-nowrap tabular-nums text-[13px] text-mid">
                  {t.totalTokens ? withUnknown(fmtTokens(t.totalTokens), t.callsWithoutTokens) : "—"}
                </td>
                <td className="py-2 pl-3 text-right whitespace-nowrap tabular-nums text-[13px] text-mid">
                  {costCell(t.costUsd, t)}
                </td>
                <td className="py-2 pl-4 tabular-nums text-[13px] text-faint">
                  {t.models.length ? t.models[t.models.length - 1] : "—"}
                </td>
                <td className="py-2 pr-3 text-right tabular-nums text-[13px] text-faint">
                  {when(t.startedAt, nowMs)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Pages are links, not state: page N is addressable, shareable and
          rendered by the server from its URL alone (D44). They page `filters`,
          the set these rows came from — not a half-typed edit still in the
          bar, which is a list nobody is looking at yet. */}
      {pageCount > 1 && (
        <div className="mt-3 flex items-center justify-between">
          <span className="tabular-nums text-[13px] text-faint">
            page {filters.page} of {pageCount}
          </span>
          <span className="flex items-center gap-1.5">
            <PageLink filters={filters} to={filters.page - 1} disabled={filters.page <= 1}>
              <ChevronLeft className="h-3.5 w-3.5" />
              prev
            </PageLink>
            <PageLink
              filters={filters}
              to={filters.page + 1}
              disabled={filters.page >= pageCount}
            >
              next
              <ChevronRight className="h-3.5 w-3.5" />
            </PageLink>
          </span>
        </div>
      )}
    </div>
  );
}

const PICK_LABEL = "flex flex-col gap-1 text-[12px] text-faint max-sm:w-[calc(50%-0.375rem)]";
const PICK =
  "w-[132px] rounded-md border border-line bg-bg px-2.5 py-1.5 text-[14px] text-ink placeholder:text-faint focus:border-line-strong focus:outline-none max-sm:w-full";

/** The filters behind the button that narrow the list, in words, and what takes each away. */
function activeFilters(f: TracesFilters): { name: string; value: string; clear: Partial<TracesFilters> }[] {
  const of = (on: boolean, name: string, value: string, clear: Partial<TracesFilters>) => (on ? [{ name, value, clear }] : []);
  return [
    ...of(f.service !== "", "Service", f.service, { service: "" }),
    ...of(f.model !== "", "Model", f.model, { model: "" }),
    ...of(f.status !== "all", "Status", f.status, { status: "all" }),
    ...of(f.minMs > 0, "Duration", `over ${fmtMs(f.minMs)}`, { minMs: 0 }),
    ...of(f.minCost > 0, "Cost", `over ${fmtCost(f.minCost)}`, { minCost: 0 }),
    ...of(f.maxCost >= 0, "Cost limit", `up to ${f.maxCost === 0 ? "$0" : fmtCost(f.maxCost)}`, { maxCost: -1 }),
    ...f.attributes.flatMap(({ key, value }, i) =>
      key === "" && value === "" ? [] : [{ name: key || "attribute", value, clear: { attributes: f.attributes.toSpliced(i, 1) } }],
    ),
  ];
}

/** A pager step: a real link while there is a page to reach, plain text at the end. */
function PageLink({
  filters,
  to,
  disabled,
  children,
}: {
  filters: TracesFilters;
  to: number;
  disabled: boolean;
  children: ReactNode;
}) {
  const className = "flex items-center gap-1 rounded-md border border-line px-2.5 py-1.5 text-[14px]";
  if (disabled) {
    return <span className={`${className} text-faint opacity-50`}>{children}</span>;
  }
  return (
    <Link
      href={tracesHref(tracesSearchString({ ...filters, page: to }))}
      className={`${className} bg-surface text-mid hover:border-line-strong hover:text-ink`}
    >
      {children}
    </Link>
  );
}
