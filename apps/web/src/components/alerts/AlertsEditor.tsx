"use client";

import { useEffect, useState, useTransition, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Pencil, Plus, Send, Trash2, X } from "lucide-react";
import {
  ALERT_OPS,
  ALERT_WINDOWS,
  MAX_LOG_TEXT,
  METRIC_TYPES,
  TRACE_SIGNALS,
  type AlertRuleRow,
  type AlertSeverity,
  type NotificationChannelKind,
  type NotificationChannelRow,
} from "@/lib/alert-types";
import { unitLabel } from "@/lib/format";
import type { AttributeValues, MetricCatalogEntry } from "@/lib/metrics-types";
import { forgetOpener } from "@/lib/opened-by";
import { useDrawnWorkspace } from "@/components/shell/DrawnWorkspace";
import {
  createAlertRule,
  createNotificationChannel,
  deleteAlertRule,
  deleteNotificationChannel,
  sendTestNotification,
  setAlertRuleEnabled,
  setNotificationChannelEnabled,
  updateAlertRule,
} from "./actions";
import {
  aggsOf,
  channelFor,
  chosenFilters,
  conditionFrom,
  draftFrom,
  EMPTY_DRAFT,
  filterHint,
  groupChoices,
  groupHint,
  LOG_SEVERITY_CHOICES,
  logLinesHint,
  logLinesQuery,
  noDataChoices,
  noDataHint,
  withGroups,
  withMetric,
  type ConditionDraft,
  type FilterDraft,
  type LogLinesNow,
  type RuleStart,
} from "./condition-draft";
import { JobFields } from "./JobFields";

/**
 * The client controls of the live alerts surface (the `DashboardEditor.tsx`
 * shape): the new-rule / edit-rule form, the enabled toggles, channel
 * management and the test-notification button. Every mutation is a server
 * action next door, and its answer is either the store's own sentence (D430,
 * printed VERBATIM — this file authors none of them) or the fresh row, after
 * which `router.refresh()` re-reads the page.
 *
 * No `@/mock/` import (D391). The condition form writes the STRUCTURED shape
 * (D481) — the human-readable string is `formatAlertCondition`'s render and is
 * never composed or parsed here.
 */
const NO_WORKSPACE = "alerts belong to a workspace, and this session has none";
const UNREACHABLE = "that change could not be confirmed — reload to see what the store holds";

const FIELD =
  "rounded-md border border-line bg-surface px-2.5 py-1.5 tabular-nums text-[13px] text-ink placeholder:text-faint focus:border-line-strong focus:outline-none";
const BUTTON =
  "flex items-center gap-1.5 rounded-md border border-line-strong bg-raised px-3 py-1.5 tabular-nums text-[13px] text-ink hover:bg-overlay disabled:opacity-40 disabled:hover:bg-raised";
const QUIET =
  "rounded-md border border-line px-3 py-1.5 tabular-nums text-[13px] text-faint hover:text-ink disabled:opacity-40";
const ICON_BUTTON =
  "rounded border border-line p-1 text-faint hover:border-line-strong hover:text-ink disabled:opacity-40";
const LABEL = "flex flex-col gap-1 text-[12px] first-letter:uppercase text-faint";

const SEVERITIES: readonly AlertSeverity[] = ["critical", "warning", "info"];
const CHANNEL_KINDS: readonly NotificationChannelKind[] = ["webhook", "slack_webhook"];

/** One runner for every action: the store's sentence, or a refresh (D429). */
function useAlertMutation() {
  const router = useRouter();
  const [notice, setNotice] = useState<string | null>(null);
  const [pending, run] = useTransition();

  const call = (work: () => Promise<{ refused: string } | object | null>, accepted?: () => void) =>
    run(async () => {
      try {
        const result = await work();
        if (result === null) return setNotice(NO_WORKSPACE);
        if (typeof result === "object" && "refused" in result) {
          return setNotice((result as { refused: string }).refused);
        }
        setNotice(null);
        accepted?.();
        router.refresh();
      } catch (failure) {
        console.error("[alerts] mutation", failure);
        setNotice(UNREACHABLE);
      }
    });

  return { notice, setNotice, pending, call };
}

function Notice({ text }: { text: string | null }) {
  if (!text) return null;
  return (
    <p className="mt-2 tabular-nums text-[13px]" style={{ color: "var(--color-warn)" }} role="status">
      {text}
    </p>
  );
}

// ---- the rule form (create and edit are the one form, D481) -----------------

const ATTRIBUTES_PATH = "/app/alerts/attributes";

/** What a GET answers: `data` is null until it is here, and `failed` says that it will not come. */
function useRead<T>(url: string | null): { data: T | null; failed: boolean } {
  const [answer, setAnswer] = useState<{ url: string; data: T | null } | null>(null);
  useEffect(() => {
    if (url === null) return;
    let stopped = false;
    void (async () => {
      const response = await fetch(url, { cache: "no-store" }).catch(() => null);
      const data = response?.ok ? ((await response.json().catch(() => null)) as T | null) : null;
      if (!stopped) setAnswer({ url, data });
    })();
    return () => {
      stopped = true;
    };
  }, [url]);
  const current = answer?.url === url ? answer : null;
  return { data: current?.data ?? null, failed: current !== null && current.data === null };
}

/** `value`, once it has stood still for half a second: a count per typed letter helps nobody. */
function useSettled<T>(value: T): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), 500);
    return () => clearTimeout(timer);
  }, [value]);
  return settled;
}

/** The option of a list that turns it into a text field. */
const TYPED = "typed";

/** The way back from there. */
function BackToList({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" className="self-start tabular-nums text-[13px] text-mid underline hover:text-ink" onClick={onClick}>
      pick from the list
    </button>
  );
}

/**
 * The metric: picked from those that arrive, which sets its type as well, or typed
 * with one, for a rule that is written before its data is there.
 */
function MetricField({
  draft,
  catalog,
  failed,
  onChange,
}: {
  draft: ConditionDraft;
  catalog: MetricCatalogEntry[] | null;
  failed: boolean;
  onChange: (metric: string, type: MetricCatalogEntry["type"]) => void;
}) {
  // Undefined until the person chose, so that only the way back takes the focus.
  const [typing, setTyping] = useState<boolean>();
  const { metric, metricType } = draft;
  // The one the rule came with stays on offer, also when it no longer arrives.
  const [stored] = useState({ name: metric, type: metricType });
  const nothingToPick = failed || catalog?.length === 0;

  if (typing || nothingToPick) {
    return (
      <>
        <div className="flex flex-col gap-1 sm:col-span-2">
          <label className={LABEL}>
            Metric name
            <input
              className={FIELD}
              value={metric}
              onChange={(e) => onChange(e.target.value, metricType)}
              placeholder="http.server.duration"
              autoFocus={typing}
              required
            />
          </label>
          {!nothingToPick && <BackToList onClick={() => setTyping(false)} />}
        </div>
        <label className={LABEL}>
          Type
          <select
            className={FIELD}
            value={metricType}
            onChange={(e) => onChange(metric, e.target.value as MetricCatalogEntry["type"])}
          >
            {METRIC_TYPES.map((type) => (
              <option key={type} value={type}>
                {type}
              </option>
            ))}
          </select>
        </label>
      </>
    );
  }

  const arrived = catalog ?? [];
  const extra = [stored, { name: metric.trim(), type: metricType }].filter(
    (m, i, all) =>
      m.name !== "" &&
      !arrived.some((a) => a.name === m.name && a.type === m.type) &&
      all.findIndex((o) => o.name === m.name && o.type === m.type) === i,
  );
  const pair = (m: { name: string; type: string }) => JSON.stringify([m.name, m.type]);
  return (
    <label className={`${LABEL} sm:col-span-2`}>
      Metric
      <select
        className={`${FIELD} w-full`}
        value={metric.trim() === "" ? "" : pair({ name: metric.trim(), type: metricType })}
        onChange={(e) => {
          if (e.target.value === TYPED) return setTyping(true);
          const [name, type] = JSON.parse(e.target.value);
          onChange(name, type);
        }}
        autoFocus={typing === false}
        required
      >
        {metric.trim() === "" && <option value="">{catalog ? "choose a metric" : "reading the metrics"}</option>}
        {extra.map((m) => (
          <option key={pair(m)} value={pair(m)}>
            {m.name} · {m.type}
            {catalog ? " (has not arrived)" : ""}
          </option>
        ))}
        {arrived.map((m) => (
          <option key={pair(m)} value={pair(m)}>
            {m.name} · {m.type}
            {unitLabel(m.unit) && ` · ${unitLabel(m.unit)}`}
          </option>
        ))}
        <option value={TYPED}>another metric…</option>
      </select>
    </label>
  );
}

/** What a metric rule watches: all the data together, or each server, container or other group on its own. */
function GroupsField({
  draft,
  catalog,
  onChange,
}: {
  draft: ConditionDraft;
  catalog: MetricCatalogEntry[] | null;
  onChange: (groupBy: string[]) => void;
}) {
  const [stored] = useState(draft.groupBy);
  return (
    <>
      <label className={LABEL}>
        Watch
        <select
          className={`${FIELD} w-full`}
          value={JSON.stringify(draft.groupBy)}
          onChange={(e) => onChange(JSON.parse(e.target.value))}
        >
          {groupChoices(draft, catalog, stored).map(({ labels, text }) => (
            <option key={text} value={JSON.stringify(labels)}>
              {text}
            </option>
          ))}
        </select>
      </label>
      <p className="self-end pb-1.5 text-[13px] leading-relaxed text-mid sm:col-span-2" aria-live="polite">
        {groupHint(draft, catalog)}
      </p>
    </>
  );
}

/** The filters of a metric rule: an attribute that the metric has, and one of its values. */
function FiltersField({
  draft,
  catalog,
  failed,
  onChange,
}: {
  draft: ConditionDraft;
  catalog: MetricCatalogEntry[] | null;
  failed: boolean;
  onChange: (filters: FilterDraft[]) => void;
}) {
  const { filters } = draft;
  const entry = catalog?.find((m) => m.name === draft.metric.trim() && m.type === draft.metricType);
  const free = (entry?.attrKeys ?? []).filter((key) => !filters.some((f) => f.key === key));

  return (
    <fieldset className="mt-3">
      <legend className="text-[12px] first-letter:uppercase text-faint">filters (optional)</legend>
      {filters.map((filter, i) => (
        <div key={i} className="mt-1.5 flex items-start gap-2">
          <select
            aria-label="attribute"
            className={`${FIELD} min-w-0 flex-1`}
            value={filter.key}
            onChange={(e) => onChange(filters.with(i, { key: e.target.value, value: null }))}
            required
          >
            {filter.key === "" && <option value="">choose an attribute</option>}
            {[...free, filter.key].filter(Boolean).sort().map((key) => (
              <option key={key} value={key}>
                {key}
              </option>
            ))}
          </select>
          <span className="py-1.5 tabular-nums text-[13px] text-faint">=</span>
          <FilterValue
            key={filter.key}
            url={
              entry?.attrKeys.includes(filter.key)
                ? `${ATTRIBUTES_PATH}?${new URLSearchParams({
                    metric: entry.name,
                    type: entry.type,
                    key: filter.key,
                    filters: String(new URLSearchParams(chosenFilters(filters.slice(0, i)))),
                  })}`
                : null
            }
            narrowed={i > 0}
            filter={filter}
            onChange={(value) => onChange(filters.with(i, { ...filter, value }))}
          />
          <button
            type="button"
            className={`${ICON_BUTTON} mt-1`}
            title="remove filter"
            onClick={() => onChange(filters.toSpliced(i, 1))}
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      ))}
      <div className="mt-1.5 flex items-center gap-2.5">
        <button
          type="button"
          className={`${QUIET} shrink-0`}
          onClick={() => onChange([...filters, { key: "", value: null }])}
          disabled={free.length === 0 || filters.some((f) => f.key === "")}
        >
          add filter
        </button>
        <p className="min-w-0 break-words text-[13px] leading-relaxed text-mid" aria-live="polite">
          {filterHint(draft, catalog, failed)}
        </p>
      </div>
    </fieldset>
  );
}

/**
 * One value: picked from those that arrived, or typed, for one that is not in the
 * list. Below other filters (`narrowed`) the list has the values that arrived with
 * them, so that a pair which never occurs is not on offer.
 */
function FilterValue({
  url,
  narrowed,
  filter,
  onChange,
}: {
  url: string | null;
  narrowed: boolean;
  filter: FilterDraft;
  onChange: (value: string | null) => void;
}) {
  const { data, failed } = useRead<AttributeValues>(url);
  // The value the rule came with stays on offer, also when it no longer arrives.
  const [stored] = useState(filter.value);
  // Undefined until the person chose, as in MetricField.
  const [typing, setTyping] = useState<boolean>();
  const label = `value of ${filter.key || "the attribute"}`;

  if (typing) {
    return (
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <input
          aria-label={label}
          className={`${FIELD} w-full`}
          value={filter.value ?? ""}
          onChange={(e) => onChange(e.target.value)}
          placeholder="the exact value"
          autoFocus
          required
        />
        <BackToList
          onClick={() => {
            setTyping(false);
            if (filter.value === "") onChange(null);
          }}
        />
      </div>
    );
  }

  const arrived = data?.values ?? [];
  const offered = [...new Set([...arrived, stored, filter.value])].filter((value) => value !== null);
  const gone = (value: string) => data !== null && !data.more && !arrived.includes(value);
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <select
        aria-label={label}
        className={`${FIELD} w-full`}
        value={filter.value === null ? "" : JSON.stringify(filter.value)}
        onChange={(e) => (e.target.value === TYPED ? setTyping(true) : onChange(JSON.parse(e.target.value)))}
        disabled={filter.key === ""}
        autoFocus={typing === false}
        required
      >
        {filter.value === null && (
          <option value="">{url !== null && data === null && !failed ? "reading the values" : "choose a value"}</option>
        )}
        {offered.sort().map((value) => (
          // As JSON, so that an empty value is not the option above.
          <option key={value} value={JSON.stringify(value)}>
            {value === "" ? "(empty)" : value}
            {gone(value) ? (narrowed ? " (none with the filters above)" : " (none in 24 hours)") : ""}
          </option>
        ))}
        <option value={TYPED}>another value…</option>
      </select>
      {data?.more && (
        <p className="text-[13px] leading-relaxed text-faint">The 200 that sent data last.</p>
      )}
      {failed && <p className="text-[13px] leading-relaxed text-faint">The values could not be read.</p>}
    </div>
  );
}

const LOG_LINES_PATH = "/app/alerts/log-lines";

/** Which log lines a rule counts. The services on offer are those that wrote one in the last hour. */
function LogFields({ draft, onChange }: { draft: ConditionDraft; onChange: (part: Partial<ConditionDraft>) => void }) {
  const { data: services } = useRead<string[]>(LOG_LINES_PATH);
  return (
    <>
      <label className={LABEL}>
        Service (blank = all)
        <input
          className={FIELD}
          value={draft.service}
          onChange={(e) => onChange({ service: e.target.value })}
          placeholder="nginx"
          list="log-services"
        />
        <datalist id="log-services">
          {services?.map((service) => (
            <option key={service} value={service} />
          ))}
        </datalist>
      </label>
      <label className={LABEL}>
        Lowest severity
        <select
          className={FIELD}
          value={draft.minSeverity}
          onChange={(e) => onChange({ minSeverity: e.target.value as ConditionDraft["minSeverity"] })}
        >
          {LOG_SEVERITY_CHOICES.map((severity) => (
            <option key={severity} value={severity}>
              {severity === "any" || severity === "fatal" ? severity : `${severity} or above`}
            </option>
          ))}
        </select>
      </label>
      <label className={`${LABEL} sm:col-span-2`}>
        Text in the line (optional)
        <input
          className={FIELD}
          value={draft.text}
          onChange={(e) => onChange({ text: e.target.value })}
          placeholder="out of memory"
          maxLength={MAX_LOG_TEXT}
        />
      </label>
      <p className="self-end pb-1.5 text-[13px] leading-relaxed text-mid">
        Every word has to be in the line, in any order. It can be part of a longer word.
      </p>
    </>
  );
}

/** How many lines the rule would count now, beside the threshold they are held against. */
function LogCount({ draft }: { draft: ConditionDraft }) {
  const query = logLinesQuery(draft);
  const settled = useSettled(query);
  const { data, failed } = useRead<LogLinesNow>(settled === null ? null : `${LOG_LINES_PATH}?${settled}`);
  const current = settled === query;
  return (
    <p className="self-end pb-1.5 text-[13px] leading-relaxed text-mid" aria-live="polite">
      {logLinesHint(draft, current ? data : null, current && failed)}
    </p>
  );
}

function RuleForm({
  rule,
  start,
  channels,
  onDone,
}: {
  rule: AlertRuleRow | null;
  /** What a new rule starts with. */
  start?: RuleStart;
  channels: NotificationChannelRow[];
  onDone: () => void;
}) {
  const { notice, pending, call } = useAlertMutation();
  const [name, setName] = useState(rule?.name ?? start?.name ?? "");
  const [severity, setSeverity] = useState<AlertSeverity>(rule?.severity ?? "warning");
  const [pickedChannel, setPickedChannel] = useState(rule?.channelId ?? start?.channelId ?? "");
  const channelId = channelFor(pickedChannel, channels);
  const [runbook, setRunbook] = useState(rule?.runbook ?? "");
  const [draft, setDraft] = useState<ConditionDraft>(
    rule ? draftFrom(rule.condition) : (start?.draft ?? EMPTY_DRAFT),
  );
  const { data: catalog, failed } = useRead<MetricCatalogEntry[]>(draft.source === "metric" ? ATTRIBUTES_PATH : null);

  const set = <K extends keyof ConditionDraft>(key: K, value: ConditionDraft[K]) =>
    setDraft((d) => ({ ...d, [key]: value }));

  // A rule on a job has no number and no window: it asks when the last run was.
  const measured = draft.source !== "job";

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const input = {
      name,
      condition: conditionFrom(draft),
      severity,
      channelId,
      runbook: runbook.trim() === "" ? null : runbook.trim(),
    };
    call(() => (rule ? updateAlertRule(rule.id, input) : createAlertRule(input)), onDone);
  };

  const select = (
    value: string,
    onChange: (v: string) => void,
    options: readonly string[],
    label: string,
  ): ReactNode => (
    <label className="flex flex-col gap-1 text-[12px] first-letter:uppercase text-faint">
      {label}
      <select className={FIELD} value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map((o) => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    </label>
  );

  return (
    <form onSubmit={submit} className="mt-2 rounded-lg border border-line bg-raised p-3.5">
      <div className="grid gap-2.5 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-[12px] first-letter:uppercase text-faint">
          Name
          <input
            className={FIELD}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="p95 checkout latency"
            required
          />
        </label>
        {select(severity, (v) => setSeverity(v as AlertSeverity), SEVERITIES, "Severity")}
        <label className="flex flex-col gap-1 text-[12px] first-letter:uppercase text-faint">
          Channel
          <select className={FIELD} value={channelId} onChange={(e) => setPickedChannel(e.target.value)}>
            {channels.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex flex-col gap-1 text-[12px] first-letter:uppercase text-faint">
          Runbook URL (optional)
          <input
            className={FIELD}
            value={runbook}
            onChange={(e) => setRunbook(e.target.value)}
            placeholder="runbooks/latency.md"
          />
        </label>
      </div>

      <div className="mt-3 grid gap-2.5 sm:grid-cols-3">
        <label className={LABEL}>
          Source
          <select
            className={FIELD}
            value={draft.source}
            onChange={(e) => set("source", e.target.value as ConditionDraft["source"])}
          >
            <option value="metric">metric</option>
            <option value="trace">trace</option>
            <option value="log">log lines</option>
            <option value="job">scheduled job (cron, n8n)</option>
          </select>
        </label>
        {draft.source === "log" ? (
          <LogFields draft={draft} onChange={(part) => setDraft((d) => ({ ...d, ...part }))} />
        ) : draft.source === "job" ? (
          <JobFields
            draft={draft}
            onChange={(part) => setDraft((d) => ({ ...d, ...part }))}
            onPick={(job) => setName((n) => (n.trim() === "" ? job : n))}
          />
        ) : draft.source === "metric" ? (
          <>
            <MetricField
              draft={draft}
              catalog={catalog}
              failed={failed}
              onChange={(metric, type) => setDraft((d) => withMetric(d, metric, type))}
            />
            <GroupsField
              draft={draft}
              catalog={catalog}
              onChange={(groupBy) => setDraft((d) => withGroups(d, groupBy))}
            />
            {select(draft.agg, (v) => set("agg", v), aggsOf(draft), "Agg")}
          </>
        ) : (
          <>
            {select(draft.signal, (v) => set("signal", v as ConditionDraft["signal"]), TRACE_SIGNALS, "signal")}
            <label className="flex flex-col gap-1 text-[12px] first-letter:uppercase text-faint">
              Service (blank = all)
              <input
                className={FIELD}
                value={draft.service}
                onChange={(e) => set("service", e.target.value)}
                placeholder="checkout"
              />
            </label>
          </>
        )}
        {measured && select(draft.window, (v) => set("window", v as ConditionDraft["window"]), ALERT_WINDOWS, "Window")}
        {measured && draft.source !== "log" && select(draft.op, (v) => set("op", v as ConditionDraft["op"]), ALERT_OPS, "Op")}
        {measured && (
          <label className="flex flex-col gap-1 text-[12px] first-letter:uppercase text-faint">
            {draft.source === "log" ? "Alert at more than" : "Threshold"}
            <input
              className={FIELD}
              value={draft.threshold}
              onChange={(e) => set("threshold", e.target.value)}
              placeholder={draft.source === "log" ? "5" : "8000"}
              inputMode={draft.source === "log" ? "numeric" : "decimal"}
              required
            />
          </label>
        )}
        {!measured ? null : draft.source === "log" ? (
          <LogCount draft={draft} />
        ) : (
          <>
            {select(
              draft.onNoData,
              (v) => set("onNoData", v as ConditionDraft["onNoData"]),
              noDataChoices(draft),
              "If no data arrives",
            )}
            <p className="self-end pb-1.5 text-[13px] leading-relaxed text-mid sm:col-span-2" aria-live="polite">
              {noDataHint(draft)}
            </p>
          </>
        )}
      </div>
      {draft.source === "metric" && (
        <FiltersField
          draft={draft}
          catalog={catalog}
          failed={failed}
          onChange={(filters) => set("filters", filters)}
        />
      )}

      <div className="mt-3 flex items-center gap-2">
        <button type="submit" className={BUTTON} disabled={pending || channels.length === 0}>
          {rule ? "save rule" : "create rule"}
        </button>
        <button type="button" className={QUIET} onClick={onDone} disabled={pending}>
          cancel
        </button>
        {channels.length === 0 && (
          <span className="tabular-nums text-[13px] text-faint">
            a rule needs a channel — create one below first
          </span>
        )}
      </div>
      <Notice text={notice} />
    </form>
  );
}

/**
 * Two children for a row that wraps: the button beside the heading, and the open form in a line of its own.
 * When the address says what to watch (`?slo=`, `?host=` and `?metric=`, or `?job=`), the form starts open and filled
 * in for it. Once closed, the next one starts empty.
 */
export function NewRuleButton({ channels, start }: { channels: NotificationChannelRow[]; start?: RuleStart }) {
  const router = useRouter();
  const [form, setForm] = useState<{ start?: RuleStart } | null>(start ? { start } : null);
  const close = () => {
    setForm(null);
    forgetOpener(router, "slo", "host", "metric", "job", "service");
  };
  return (
    <>
      <button type="button" className={BUTTON} onClick={form ? close : () => setForm({})}>
        {form ? <X className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
        {form ? "close" : "New rule"}
      </button>
      {form && (
        <div className="basis-full">
          <RuleForm rule={null} start={form.start} channels={channels} onDone={close} />
        </div>
      )}
    </>
  );
}

/** The per-rule row header: name, firing/enabled truth, edit and delete. */
export function RuleControls({
  rule,
  channels,
}: {
  rule: AlertRuleRow;
  channels: NotificationChannelRow[];
}) {
  const { notice, pending, call } = useAlertMutation();
  const [editing, setEditing] = useState(false);

  return (
    <div>
      <div className="flex items-center justify-between gap-2">
        <p className="text-[14px] font-medium text-ink">{rule.name}</p>
        <span className="flex items-center gap-1.5">
          <button
            type="button"
            className={ICON_BUTTON}
            title="edit rule"
            onClick={() => setEditing((e) => !e)}
            disabled={pending}
          >
            <Pencil className="h-3 w-3" />
          </button>
          <button
            type="button"
            className={ICON_BUTTON}
            title="delete rule — its events go with it"
            onClick={() => call(() => deleteAlertRule(rule.id))}
            disabled={pending}
          >
            <Trash2 className="h-3 w-3" />
          </button>
          <button
            type="button"
            role="switch"
            aria-checked={rule.enabled}
            title={rule.enabled ? "disable" : "enable"}
            className="h-3.5 w-6 rounded-full p-px transition-colors"
            style={{
              background: rule.enabled
                ? "color-mix(in srgb, var(--color-ok) 45%, var(--color-line))"
                : "var(--color-line)",
            }}
            onClick={() => call(() => setAlertRuleEnabled(rule.id, !rule.enabled))}
            disabled={pending}
          >
            <span
              className="block h-3 w-3 rounded-full bg-ink transition-transform"
              style={{ transform: rule.enabled ? "translateX(10px)" : "none" }}
            />
          </button>
        </span>
      </div>
      <Notice text={notice} />
      {editing && <RuleForm rule={rule} channels={channels} onDone={() => setEditing(false)} />}
    </div>
  );
}

// ---- channels ---------------------------------------------------------------

export function ChannelManager({ channels }: { channels: NotificationChannelRow[] }) {
  const { notice, pending, call } = useAlertMutation();
  const drawnFor = useDrawnWorkspace();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [kind, setKind] = useState<NotificationChannelKind>("slack_webhook");
  const [target, setTarget] = useState("");

  const submit = (event: FormEvent) => {
    event.preventDefault();
    call(
      () => createNotificationChannel({ name, kind, target }, drawnFor),
      () => {
        setOpen(false);
        setName("");
        setTarget("");
      },
    );
  };

  return (
    <section className="min-w-0">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-[14px] first-letter:uppercase font-medium text-mid">channels</h2>
        <button type="button" className={QUIET} onClick={() => setOpen((o) => !o)}>
          {open ? "close" : "add channel"}
        </button>
      </div>

      {open && (
        <form onSubmit={submit} className="mb-2 rounded-lg border border-line bg-raised p-3.5">
          <div className="grid gap-2.5 sm:grid-cols-3">
            <label className="flex flex-col gap-1 text-[12px] first-letter:uppercase text-faint">
              Name
              <input
                className={FIELD}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="#incidents"
                required
              />
            </label>
            <label className="flex flex-col gap-1 text-[12px] first-letter:uppercase text-faint">
              Kind
              <select
                className={FIELD}
                value={kind}
                onChange={(e) => setKind(e.target.value as NotificationChannelKind)}
              >
                {CHANNEL_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1 text-[12px] first-letter:uppercase text-faint">
              Target url
              <input
                className={FIELD}
                value={target}
                onChange={(e) => setTarget(e.target.value)}
                placeholder="https://hooks.slack.com/services/…"
                required
              />
            </label>
          </div>
          <div className="mt-3 flex items-center gap-2">
            <button type="submit" className={BUTTON} disabled={pending}>
              create channel
            </button>
          </div>
        </form>
      )}

      {channels.length === 0 ? (
        <div className="rounded-lg border border-line bg-surface p-5 text-center">
          <p className="tabular-nums text-[14px] text-mid">
            no channels yet — a rule needs somewhere to deliver
          </p>
        </div>
      ) : (
        <div className="rounded-lg border border-line bg-surface">
          {channels.map((c) => (
            <div key={c.id} className="border-b border-line/50 px-3.5 py-2.5 last:border-0">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[14px] font-medium text-ink">{c.name}</p>
                <span className="flex items-center gap-1.5">
                  <button
                    type="button"
                    className={ICON_BUTTON}
                    title="send a test notification through the real deliverer"
                    onClick={() => call(() => sendTestNotification(c.id))}
                    disabled={pending}
                  >
                    <Send className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    className={ICON_BUTTON}
                    title="delete channel — refused while a rule uses it"
                    onClick={() => call(() => deleteNotificationChannel(c.id))}
                    disabled={pending}
                  >
                    <Trash2 className="h-3 w-3" />
                  </button>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={c.enabled}
                    title={c.enabled ? "disable" : "enable"}
                    className="h-3.5 w-6 rounded-full p-px transition-colors"
                    style={{
                      background: c.enabled
                        ? "color-mix(in srgb, var(--color-ok) 45%, var(--color-line))"
                        : "var(--color-line)",
                    }}
                    onClick={() => call(() => setNotificationChannelEnabled(c.id, !c.enabled))}
                    disabled={pending}
                  >
                    <span
                      className="block h-3 w-3 rounded-full bg-ink transition-transform"
                      style={{ transform: c.enabled ? "translateX(10px)" : "none" }}
                    />
                  </button>
                </span>
              </div>
              <p className="mt-0.5 tabular-nums text-[12px] text-faint">
                {c.kind} · {c.targetMasked}
              </p>
            </div>
          ))}
        </div>
      )}
      <Notice text={notice} />
    </section>
  );
}
