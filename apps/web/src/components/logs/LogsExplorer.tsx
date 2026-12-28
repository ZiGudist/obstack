"use client";

import { memo, useCallback, useEffect, useId, useState, type MouseEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowUpRight, ChevronRight, RefreshCw, Search } from "lucide-react";
import { SavedViewsMenu } from "@/components/saved-views/SavedViewsMenu";
import { EmptyList, KeepsLess, NOTE, RangeOptions } from "@/components/ui/LookBack";
// The surface's URL contract — parameter names, defaults, serialization —
// shared with the server page so this bar cannot disagree with the parse on the
// other side of the round trip (D65).
import {
  SEVERITY_ORDER,
  DEFAULT_LOG_SEVERITY,
  logsHref,
  logsSearchString,
  logsViewFilters,
  olderLogsHref,
  onlyLogRange,
  spanLabel,
  utcDay,
  type LogsFilters,
} from "@/lib/logs-filter";
import { lookBackMs, lookBackWords, type LookBack } from "@/lib/look-back";
import { useFilterUrlSync } from "@/lib/use-filter-url-sync";
import type { Severity } from "@/lib/types";
// Type-only, so nothing from the server graph is emitted into the client
// bundle: the D13 facade rule says this surface knows `@/server/data` and
// nothing below it — never `@/server/queries/*`, never `@/mock/*` (D51(d)).
// `@/server/saved-views` is a facade of the same standing for the other store:
// the menu reaches it through server actions, and this file only names a type.
import type { LogLine, LogServers, OlderLogs } from "@/server/data";
import type { SavedViewFilters } from "@/server/saved-views";
import { LogLineDetails } from "./LogLineDetails";
import { serverChoices } from "./server-choices";

/**
 * The severity floors the bar offers: every rank except the strongest, because
 * a "fatal+" floor is a filter nobody reaches for and the weakest one is how
 * the control says "no floor". Labels are derived, so the vocabulary has one
 * definition (D65) — this dropdown cannot offer a value the parser rejects.
 */
const SEVERITY_CHOICES = SEVERITY_ORDER.slice(0, -1).map((sev) => ({
  value: sev,
  label: sev === DEFAULT_LOG_SEVERITY ? "severity: all" : `${sev}+`,
}));

const sevColor: Record<Severity, string> = {
  debug: "var(--color-faint)",
  info: "var(--color-mid)",
  warn: "var(--color-warn)",
  error: "var(--color-err)",
  fatal: "var(--color-err)",
};

function clock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}:${String(d.getUTCSeconds()).padStart(2, "0")}`;
}

/**
 * Ages are measured against the clock the query bound its window to (D48/D50) —
 * the request's server time in live mode, the mock clock in mock mode — so a
 * row can never read "3h" inside a window the header calls "last 1h".
 */
function ago(nowMs: number, ts: number): string {
  const m = Math.floor((nowMs - ts) / 60_000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  if (m >= 24 * 60) return `${Math.floor(m / (24 * 60))}d`;
  return `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}`;
}

/**
 * The servers, once they are there: undefined until then, and null when listing them
 * took too long.
 *
 * Not with `use`: a filter change is a transition, and React keeps the page as it is
 * until everything in it is there. The lines would wait for the servers again.
 */
function useServers(known: LogServers | null | undefined, late: Promise<LogServers | null> | undefined) {
  const [arrived, setArrived] = useState<{ late: typeof late; servers: LogServers | null }>();
  useEffect(() => {
    if (!late) return;
    let gone = false;
    const arrive = (servers: LogServers | null) => {
      if (!gone) setArrived({ late, servers });
    };
    // It fails when the connection ends before they are there.
    late.then(arrive, () => arrive(null));
    return () => {
      gone = true;
    };
  }, [late]);
  return late && arrived?.late === late ? arrived.servers : known;
}

interface Older {
  /** the page's own lines, which these come after */
  page: LogLine[];
  lines: LogLine[];
  truncated: boolean;
  state: "ready" | "loading" | "failed";
}

/**
 * The lines loaded after the page's own. They belong to that page: once a filter
 * change or a refresh brings another one, they are gone and the list is at the
 * newest line again. An answer that comes after that changes nothing.
 */
function useOlderLines(page: LogLine[], truncated: boolean, hrefAfter: (id: string) => string) {
  const [kept, setKept] = useState<Older>();
  const older: Older = kept?.page === page ? kept : { page, lines: [], truncated, state: "ready" };

  const load = async () => {
    const last = older.lines.at(-1) ?? page.at(-1);
    if (!last || older.state === "loading") return;
    const answer = (next: Partial<Older>) => setKept((now) => (now?.page === page ? { ...now, ...next } : now));
    setKept({ ...older, state: "loading" });
    try {
      const response = await fetch(hrefAfter(last.id));
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const { logs, truncated } = (await response.json()) as OlderLogs;
      answer({ lines: [...older.lines, ...logs], truncated, state: "ready" });
    } catch {
      answer({ state: "failed" });
    }
  };
  return { ...older, load };
}

/**
 * The logs explorer. Nothing here filters `logs` — matching happens server-side
 * through the facade under one contract per mode (D13); every control change
 * lands in the URL and the page re-reads the table.
 *
 * The `applied*` props are what the server actually queried; `filters` is what
 * the controls currently hold. The header reports the applied values only — a
 * count of what rendered, the query's real bound and the truncation marker
 * (D48/D13/D21). Nothing tails anything: refreshing is a button, and so is
 * reading on past the last line.
 */
export function LogsExplorer({
  logs: page,
  namespaces: knownNamespaces,
  services,
  pods,
  namesCut,
  servers: knownServers,
  late,
  truncated: pageTruncated,
  nowMs,
  q: appliedQ,
  sev: appliedSev,
  service: appliedService,
  namespace: appliedNamespace,
  pod: appliedPod,
  host: appliedHost,
  onTrace: appliedOnTrace,
  range: appliedRange,
  span: appliedSpan,
  ranges,
  asked,
  stopped,
}: {
  /** the newest lines; `useOlderLines` has the ones after them */
  logs: LogLine[];
  /** filter options from the same data the rows came from, never a mock list */
  namespaces: string[];
  services: string[];
  pods: string[];
  /** the three lists have only the names on these lines */
  namesCut?: boolean;
  /** every server, and what the chosen one has of the two lists above; `late` when they are still being listed */
  servers?: LogServers | null;
  late?: Promise<LogServers | null>;
  /** proven by the cap+1 fetch — more rows match than the surface renders */
  truncated: boolean;
  nowMs: number;
  /** what the workspace keeps: the ranges to choose from */
  ranges: LookBack[];
  /** the range in the address */
  asked: LookBack;
  /** the search took too long, so nobody knows what matches */
  stopped: boolean;
} & LogsFilters) {
  const router = useRouter();
  const applied: LogsFilters = {
    q: appliedQ,
    sev: appliedSev,
    service: appliedService,
    namespace: appliedNamespace,
    pod: appliedPod,
    host: appliedHost,
    onTrace: appliedOnTrace,
    range: appliedRange,
    span: appliedSpan,
  };
  const [filters, setFilters] = useState<LogsFilters>(applied);

  // Both directions of the URL flow, shared with the traces bar (D72). This
  // surface used to remember ONE pushed URL, which meant a late echo of an
  // earlier keystroke read as somebody else's navigation and rewound the text
  // typed since; the shared module keeps the pending pushes as a list, so each
  // echo is consumed by itself.
  useFilterUrlSync({
    urlSearch: logsSearchString(applied),
    editedSearch: logsSearchString(filters),
    navigate: useCallback(
      (search: string) => router.replace(logsHref(search), { scroll: false }),
      [router],
    ),
    onAdopt: () => setFilters(applied),
  });

  /**
   * A view carries the surface's WHOLE filter set, so applying one REPLACES the
   * state rather than patching it (D47(ii)): it sets the URL and the sync above
   * adopts the server's parse of it — one state, one parser, never two. It
   * records no pending push, deliberately, so that adoption fires.
   */
  const applyView = (view: SavedViewFilters) => {
    router.replace(logsHref(new URLSearchParams(view).toString()), { scroll: false });
  };

  const set = (patch: Partial<LogsFilters>) => setFilters((f) => ({ ...f, ...patch }));

  // With what the server applied and not what the controls hold: these go on from its lines.
  const older = useOlderLines(page, pageTruncated, (id) => olderLogsHref(applied, nowMs, id));
  const { truncated } = older;
  const logs = [...page, ...older.lines];
  const windowLabel = appliedSpan ? spanLabel(appliedSpan) : `last ${lookBackWords(appliedRange)}`;
  const period = `${appliedSpan ? "from" : "in the"} ${windowLabel}`;
  const dated = (appliedSpan ? appliedSpan.toMs - appliedSpan.fromMs : lookBackMs(appliedRange)) > lookBackMs("24h");
  const longest = ranges[ranges.length - 1];

  const servers = useServers(knownServers, late);
  const serverFilter = serverChoices({ chosen: filters.host, lines: logs, hosts: servers === null ? null : servers?.hosts });
  // When the page's own lists are cut, the servers' read has the rest. A chosen server has its own services and pods.
  const every = (list: "namespaces" | "services" | "pods", known: string[]) =>
    appliedHost && servers && list !== "namespaces" ? servers[list] : [...new Set([...known, ...(servers?.[list] ?? [])])].sort();
  const namespaces = every("namespaces", knownNamespaces);
  const podNames = every("pods", pods);
  // These two can change after the page is there. So with a server they have a fixed
  // width, and the pods stay.
  const width = filters.host ? "md:w-[180px]" : "";

  // Which pod or server a line is from, when one of them says so. Two namespaces can
  // have a pod of one name, so with lines of both it names them too.
  const hasSource = logs.some((l) => l.pod || l.host);
  const nameNamespace = new Set(logs.map((l) => l.namespace).filter(Boolean)).size > 1;

  return (
    <div className="px-5 py-4">
      <div className="mb-4 flex items-center justify-between gap-3">
        <h1 className="font-display text-[19px] font-semibold text-ink">Logs</h1>
        <span className="flex items-center gap-2 tabular-nums text-[13px] text-faint">
          {stopped ? "stopped" : `${logs.length} shown`}{truncated && " · more match"} · {windowLabel}
          <button
            type="button"
            onClick={() => router.refresh()}
            aria-label="Refresh logs"
            className="rounded-md border border-line bg-surface p-1 text-mid hover:border-line-strong hover:text-ink"
          >
            <RefreshCw className="h-3 w-3" />
          </button>
        </span>
      </div>

      {/* On a phone two columns: a long name then cannot take a row for itself and push the lines down. */}
      <div className="mb-3 flex flex-wrap items-center gap-2 max-md:grid max-md:grid-cols-2 max-md:[&>select]:max-w-none max-md:[&>select]:min-w-0">
        <div className="relative min-w-[240px] flex-1 max-md:col-span-2">
          <Search className="absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
          <input
            value={filters.q}
            onChange={(e) => set({ q: e.target.value })}
            placeholder="Search log bodies…"
            className={`w-full rounded-md border border-line bg-surface py-1.5 pl-8 text-[14px] text-ink placeholder:text-faint focus:border-line-strong focus:outline-none ${serverFilter ? "pr-[calc(min(46%,180px)+8px)]" : "pr-3"}`}
          />
          {/* In the search field, because it can come later than the rest: here it moves nothing. */}
          {serverFilter && (
            <NameFilter
              name="server"
              value={filters.host}
              names={serverFilter.names}
              note={serverFilter.note}
              onPick={(host) => set({ host })}
              className="absolute inset-y-0 right-0 w-[min(46%,180px)] rounded-l-none"
            />
          )}
        </div>
        <select
          value={filters.sev}
          onChange={(e) => set({ sev: e.target.value as Severity })}
          aria-label="Minimum severity"
          className="rounded-md border border-line bg-surface px-2.5 py-1.5 text-[14px] text-mid focus:border-line-strong focus:outline-none"
        >
          {SEVERITY_CHOICES.map((choice) => (
            <option key={choice.value} value={choice.value}>
              {choice.label}
            </option>
          ))}
        </select>
        {(namespaces.length > 0 || filters.namespace) && (
          <NameFilter name="namespace" value={filters.namespace} names={namespaces} onPick={(namespace) => set({ namespace })} />
        )}
        <NameFilter name="service" value={filters.service} names={every("services", services)} onPick={(service) => set({ service })} className={width} />
        {(pods.length > 0 || podNames.length > 0 || filters.pod) && (
          <NameFilter name="pod" value={filters.pod} names={podNames} onPick={(pod) => set({ pod })} className={width} />
        )}
        <select
          value={filters.span ? "span" : filters.range}
          onChange={(e) => set({ range: e.target.value as LookBack, span: null })}
          aria-label="Time range"
          className="rounded-md border border-line bg-surface px-2.5 py-1.5 text-[14px] text-mid focus:border-line-strong focus:outline-none"
        >
          {filters.span && <option value="span">{spanLabel(filters.span)}</option>}
          <RangeOptions ranges={ranges} />
        </select>
        <button
          type="button"
          onClick={() => set({ onTrace: !filters.onTrace })}
          className="rounded-md border px-2.5 py-1.5 tabular-nums text-[14px] transition-colors"
          style={{
            borderColor: filters.onTrace
              ? "color-mix(in srgb, var(--color-infra) 45%, var(--color-line))"
              : "var(--color-line)",
            color: filters.onTrace ? "var(--color-infra)" : "var(--color-mid)",
            background: filters.onTrace
              ? "color-mix(in srgb, var(--color-infra) 8%, transparent)"
              : "var(--color-surface)",
          }}
        >
          on-trace only
        </button>
        <SavedViewsMenu
          surface="logs"
          filters={logsViewFilters(filters)}
          onApply={applyView}
        />
      </div>

      <KeepsLess asked={asked} kept={longest} />
      {namesCut && servers === null && (
        <p className={NOTE}>The filters don’t list every service, namespace and pod: reading them all took too long. Choose a shorter time.</p>
      )}
      <div className="overflow-x-auto rounded-lg border border-line bg-surface" data-tour="logs">
        <table className="w-full border-collapse max-md:block md:min-w-[860px]">
          <tbody className="max-md:block">
            {logs.length === 0 && (
              <tr>
                <td className="px-3 py-10 text-center text-[13px] text-faint">
                  <EmptyList
                    what="log lines"
                    stopped={stopped}
                    period={period}
                    filtered={!onlyLogRange(applied)}
                    further={
                      !appliedSpan && appliedRange === longest
                        ? null
                        : { range: longest, href: logsHref(logsSearchString({ ...applied, range: longest, span: null })) }
                    }
                    connect={{ label: "connect a source of logs", href: "/app/connections" }}
                  />
                </td>
              </tr>
            )}
            {logs.map((l) => (
              <LogRow key={l.id} line={l} nowMs={nowMs} dated={dated} hasSource={hasSource} nameNamespace={nameNamespace} />
            ))}
          </tbody>
        </table>
      </div>

      {logs.length > 0 && (
        <div className="flex flex-col items-center gap-2 pt-4 pb-2">
          {truncated && (
            // Not `disabled` while it loads: that takes the focus away, and the next press of Enter would go nowhere.
            <button
              type="button"
              onClick={older.load}
              aria-disabled={older.state === "loading"}
              className="rounded-md border border-line bg-surface px-3 py-1.5 text-[14px] text-mid hover:border-line-strong hover:text-ink aria-disabled:cursor-default aria-disabled:opacity-60"
            >
              Load older lines
            </button>
          )}
          <p role="status" className="text-center text-[13px] text-faint">
            {older.state === "loading"
              ? "Loading older lines…"
              : older.state === "failed"
                ? "The older lines could not be loaded. Try again."
                : truncated
                  ? `${logs.length} shown`
                  : `No older lines match ${period}.`}
          </p>
        </div>
      )}
    </div>
  );
}

/** One of the filters that pick a name out of the data. */
function NameFilter({
  name,
  value,
  names,
  note = null,
  onPick,
  className = "",
}: {
  name: "namespace" | "service" | "pod" | "server";
  value: string;
  names: string[];
  /** why these are not all of them */
  note?: string | null;
  onPick: (value: string) => void;
  className?: string;
}) {
  // A link or a view can name one that wrote nothing in this window. It still
  // filters, so the control has to say so.
  const choices = value === "" || names.includes(value) ? names : [value, ...names];
  return (
    <select
      value={value}
      onChange={(e) => onPick(e.target.value)}
      aria-label={`${name[0].toUpperCase()}${name.slice(1)} filter`}
      className={`max-w-[220px] rounded-md border border-line bg-surface px-2.5 py-1.5 tabular-nums text-[14px] text-mid focus:border-line-strong focus:outline-none ${className}`}
    >
      <option value="">{name}: all</option>
      {choices.map((choice) => (
        <option key={choice} value={choice}>
          {choice}
        </option>
      ))}
      {note && <option disabled>{note}</option>}
    </select>
  );
}

/**
 * One line, and under it its details once it is opened. The row takes a click
 * anywhere; the button in it is what the keyboard and a screen reader use, and
 * its clicks arrive here like any other. On a phone the cells wrap: when, how
 * bad and who first, the text below them.
 *
 * `memo`, because the filter bar renders with every key that is pressed in it, and
 * the list can be thousands of lines long.
 */
const LogRow = memo(function LogRow({
  line,
  nowMs,
  dated,
  hasSource,
  nameNamespace,
}: {
  line: LogLine;
  nowMs: number;
  /** the window is longer than a day, so a time alone does not say when */
  dated: boolean;
  hasSource: boolean;
  nameNamespace: boolean;
}) {
  const [open, setOpen] = useState(false);
  const details = useId();

  const toggle = (event: MouseEvent) => {
    const target = event.target as Element;
    if (target.closest("a")) return;
    // The end of a drag that selected some of the text is not a click on the row.
    if (!target.closest("button") && window.getSelection()?.toString()) return;
    setOpen(!open);
  };

  return (
    <>
      <tr
        onClick={toggle}
        className={`group cursor-pointer border-b border-line/40 last:border-0 max-md:flex max-md:flex-wrap max-md:items-baseline max-md:px-3 max-md:py-1 ${
          open ? "bg-overlay" : "hover:bg-raised"
        }`}
      >
        <td className={`${dated ? "w-[128px]" : "w-[84px]"} py-[5px] align-baseline md:pl-2`}>
          <button
            type="button"
            aria-expanded={open}
            aria-controls={open ? details : undefined}
            className="flex items-center gap-1 rounded-[3px] tabular-nums text-[12px] whitespace-nowrap text-faint group-hover:text-ink"
          >
            <ChevronRight aria-hidden className={`h-3 w-3 transition-transform ${open ? "rotate-90" : ""}`} />
            <span className="self-baseline">{`${dated ? `${utcDay(line.ts)} ` : ""}${clock(line.ts)}`}</span>
          </button>
        </td>
        <td className="w-[46px] py-[5px] align-baseline">
          <span
            className="text-[12px] font-medium inline-block first-letter:uppercase"
            style={{ color: sevColor[line.severity], fontWeight: line.severity === "fatal" ? 700 : 500 }}
          >
            {line.severity}
          </span>
        </td>
        <td className="w-[130px] max-w-[130px] py-[5px] pr-3 align-baseline tabular-nums text-[13px] leading-relaxed text-ink max-md:max-w-none max-md:min-w-0 max-md:flex-1">
          <span title={line.service} className="block truncate">
            {line.service}
          </span>
        </td>
        <td className="py-[5px] pr-3 align-baseline font-mono text-[12px] leading-relaxed text-mid [overflow-wrap:anywhere] group-hover:text-ink max-md:order-last max-md:w-full max-md:pt-0 max-md:pr-0">
          {/* A body can be a whole stack trace. The row shows its start, its details show all of it. */}
          <div className="line-clamp-4">{line.body}</div>
        </td>
        {hasSource && (
          <td className="w-[180px] max-w-[180px] py-[5px] pr-2 text-right align-baseline tabular-nums text-[12px] text-faint max-md:hidden">
            {nameNamespace && line.namespace && `${line.namespace}/`}
            {line.pod || (
              <span title={line.host} className="block truncate">
                {line.host}
              </span>
            )}
          </td>
        )}
        <td className="w-[48px] py-[5px] pr-1 text-right align-baseline tabular-nums text-[12px] text-faint max-md:hidden">
          {ago(nowMs, line.ts)}
        </td>
        <td className="w-[70px] py-[5px] text-right align-baseline md:pr-3">
          {line.traceId ? (
            <Link
              href={`/app/traces/${line.traceId}`}
              className="inline-flex items-center gap-0.5 tabular-nums text-[12px] tracking-wide hover:underline"
              style={{ color: "var(--color-infra)" }}
            >
              TRACE <ArrowUpRight className="h-2.5 w-2.5" />
            </Link>
          ) : (
            <span className="tabular-nums text-[12px] text-faint/60">—</span>
          )}
        </td>
      </tr>
      {open && (
        <tr id={details} className="border-b border-line/40 last:border-0 max-md:block">
          <td colSpan={hasSource ? 7 : 6} className="p-0 max-md:block">
            <LogLineDetails id={line.id} />
          </td>
        </tr>
      )}
    </>
  );
});
