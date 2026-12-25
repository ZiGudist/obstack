"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { Search } from "lucide-react";
import type { ConnectedSource } from "@/mock/types";
import { categories, connectors, guideHref, type Connector } from "./connectors";
import { ConnectModal, type ModalEndpoints } from "./ConnectModal";
import { OTLP_GRPC_ENDPOINT, OTLP_HTTP_ENDPOINT } from "@/lib/ingest-endpoint";
import { fmtPerMin } from "@/lib/format";
import type { RefusalState } from "@/server/ingest-health";

const sourceStatus: Record<
  ConnectedSource["status"],
  { color: string; label: string }
> = {
  healthy: { color: "var(--color-ok)", label: "healthy" },
  degraded: { color: "var(--color-warn)", label: "degraded" },
  silent: { color: "var(--color-err)", label: "no events" },
};

/**
 * One of the workspace's keys, as the connected panel receives it — the D100
 * `api_key_health` row and nothing else (the ONE counter path: this surface
 * never queries spans to count them a second way).
 *
 * The drop counts arrive RAW and are classified here rather than by the page,
 * so the classification is one pure function this file's test drives directly;
 * the page's job is the workspace scope and the date formatting, which is where
 * every other live surface puts them (settings/page.tsx).
 */
export interface LiveSource {
  keyId: string;
  name: string;
  prefix: string;
  revoked: boolean;
  accepted: number;
  droppedDecode: number;
  droppedUnsupported: number;
  droppedQuota: number;
  /** Metrics points refused past the D363 §2 cardinality cap (packet §2's
   *  honest-UI leg) — a label-explosion bug, not the plan's sampling, so
   *  `sourceErrors` counts it beside the receive-path drops below. */
  droppedCardinality: number;
  /** Formatted on the server, like every other rendered instant. Null = never. */
  lastEvent: string | null;
  /**
   * Accepted records per minute over the last complete window (D260), measured
   * from the windowed rows rather than derived from the cumulative totals.
   * Null = no bucket in the window, which renders as an absence and never as a
   * zero nothing measured.
   */
  ratePerMin: number | null;
  /**
   * When and why records were refused (`KeyRefusals`), its times formatted. Null with a
   * drop count above zero means that ingest did not keep their time yet.
   */
  refusals: {
    state: RefusalState;
    count: number;
    first: string | null;
    last: string;
    why: string | null;
  } | null;
}

/**
 * The rate as it reads — routed through the ONE per-minute formatter (D409),
 * now shared with the map and the service catalog/detail rather than hedging
 * its own precision here.
 */
export function formatRate(ratePerMin: number | null): string {
  if (ratePerMin === null) return "—";
  return `${fmtPerMin(ratePerMin)}/min`;
}

/**
 * What fills the connected panel. The two modes are one prop rather than two
 * components because the catalog below the panel is identical in both (D204/
 * D208) — only the panel differs, and the mode that decides it is the page's
 * (`dataMode`), never this component's guess.
 *
 * The demo rows stay fabricated sample data (D208) and reach this file as props:
 * a live surface does not import `@/mock/connectors`.
 */
export type ConnectedPanel =
  | {
      mode: "live";
      sources: LiveSource[];
      asOf: string | null;
      /** False where no plan applies (`server/plan-limits.ts`), so nothing is ever sampled. */
      limited: boolean;
      /**
       * How many complete minutes `ratePerMin` was averaged over. It arrives as
       * a prop rather than being imported because the definition lives in the
       * server module that runs the query (`server/ingest-health.ts`) and this
       * is a client component — the same server-resolves-and-passes shape the
       * endpoints and the formatted instants already take (D277).
       */
      rateWindowMinutes: number;
      /** How many days `refusals.count` covers; a prop for the same reason. */
      refusalDays: number;
    }
  | { mode: "demo"; sources: ConnectedSource[] };

/** Errors: decode plus unsupported plus cardinality-cap drops. Unsupported is
 *  two things that ask for the same answer, a change in the sender: a request of
 *  a type obstack does not read, and a record it cannot store, such as a log line
 *  from next year. Deliberately NOT quota drops — a sampled-out record is the
 *  degradation the plan bought, and summing it in would tell an operator their
 *  exporter is broken while it is working exactly as designed (the basis
 *  `server/ingest-health.ts` states, D162). Cardinality drops join the other two
 *  rather than getting a third bucket: like a decode failure or an unsupported
 *  signal, a workspace hitting its D363 §2 series cap is a fault in what is being
 *  sent (a label-explosion bug, most often) — not a tier the customer bought,
 *  which is the line that keeps quota out. */
export function sourceErrors(source: LiveSource): number {
  return source.droppedDecode + source.droppedUnsupported + source.droppedCardinality;
}

/**
 * A key is a connected SOURCE once ANY record has been counted on it — accepted
 * or dropped. A key nothing has ever hit is not a source anyone connected: it is
 * a credential, and the keys tab in settings is where credentials are listed.
 * But a key whose every record was rejected IS a connection, a broken one, and
 * that is precisely what an operator opens this panel to find out — the D100
 * row exists, so hiding it behind `lastEvent` would answer "nothing has reached
 * this workspace" to someone whose exporter has been sending all along.
 */
export function connectedSourcesOf(sources: LiveSource[]): LiveSource[] {
  return sources.filter(
    (source) =>
      source.lastEvent !== null || sourceErrors(source) > 0 || source.droppedQuota > 0,
  );
}

/** A revoked key that carried events is listed and SAID to be revoked — the
 *  events happened, and the key no longer works. `silent` is the key records
 *  arrived on of which none was ever accepted: not healthy, and not a receive
 *  error either when the plan's quota sampled them all out.
 *
 *  The error count is for the key's whole life, so it alone says nothing about now:
 *  a key that had records refused and has been fine since is healthy. */
export function liveSourceStatus(
  source: LiveSource,
): "healthy" | "refused" | "partly" | "silent" | "revoked" {
  if (source.revoked) return "revoked";
  if (sourceErrors(source) > 0) {
    if (source.lastEvent === null) return "refused";
    if (source.refusals && source.refusals.state !== "past") return source.refusals.state;
  }
  return source.lastEvent === null ? "silent" : "healthy";
}

/** The line under a key that had something refused: how many, when, what came after. */
export function refusalNote(source: LiveSource, days: number): string | null {
  const errors = sourceErrors(source);
  if (errors === 0) return null;
  const n = (count: number) => count.toLocaleString("en-US");

  const { refusals } = source;
  if (!refusals) return `${n(errors)} refused earlier. obstack did not keep when and why.`;

  const { count, first, last } = refusals;
  const single = first === null || first === last;
  let when = `${n(count)} refused ${single ? "at" : `since ${first}, the last at`} ${last}.`;
  if (count === 0) when = `${n(errors)} refused, the last at ${last}.`;
  else if (count < errors) when = `${n(count)} refused in the last ${days} days, the last at ${last}.`;

  const after = {
    refused: "Nothing has been accepted since.",
    partly: "Other records were accepted.",
    past: "Since then records were accepted and none refused.",
  }[refusals.state];
  return `${when} ${after}`;
}

const liveStatusStyle: Record<
  ReturnType<typeof liveSourceStatus>,
  { color: string; label: string }
> = {
  healthy: { color: "var(--color-ok)", label: "healthy" },
  refused: { color: "var(--color-err)", label: "refused" },
  partly: { color: "var(--color-warn)", label: "partly refused" },
  silent: { color: "var(--color-warn)", label: "nothing accepted" },
  revoked: { color: "var(--color-err)", label: "revoked" },
};

export function ConnectionsHub({
  data,
  endpoints,
}: {
  data: ConnectedPanel;
  // D281: the server-resolved OTLP pair, passed by the live page. The demo
  // deployment has no configurable ingest to override, so its absent prop
  // falls back to the same client-safe loopback constants this surface always
  // rendered — byte-identical mock/demo copy (D208/D266).
  endpoints?: ModalEndpoints;
}) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<Connector | null>(null);
  const resolvedEndpoints: ModalEndpoints = endpoints ?? {
    http: OTLP_HTTP_ENDPOINT,
    grpc: OTLP_GRPC_ENDPOINT,
  };

  const filtered = useMemo(
    () =>
      connectors.filter(
        (c) =>
          c.name.toLowerCase().includes(q.toLowerCase()) ||
          c.category.toLowerCase().includes(q.toLowerCase()) ||
          c.blurb.toLowerCase().includes(q.toLowerCase()),
      ),
    [q],
  );

  const bySlug = new Map(connectors.map((c) => [c.slug, c]));

  // Live: only the keys records have been counted on (a key nothing ever hit is
  // a credential, not a connected source). Demo: the sample rows as given.
  const liveRows = data.mode === "live" ? connectedSourcesOf(data.sources) : [];
  const connectedCount = data.mode === "live" ? liveRows.length : data.sources.length;

  return (
    <div className="px-5 py-4">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-[19px] font-semibold text-ink">Connections</h1>
          <p className="mt-0.5 text-[12.5px] text-mid">
            Every source of logs and traces you run, wired into one place.
          </p>
        </div>
        <div className="relative w-64">
          <Search className="absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search sources…"
            className="w-full rounded-md border border-line bg-surface py-1.5 pr-3 pl-8 text-[13px] text-ink placeholder:text-faint focus:border-line-strong focus:outline-none"
          />
        </div>
      </div>

      {/* connected sources — live: this workspace's keys and what has actually
          arrived on them; demo: the fabricated sample rows (D208). The tour
          anchor stays on this section through the rewrite (D212). */}
      <section className="mb-6 rounded-lg border border-line bg-surface" data-tour="connections">
        <div className="border-b border-line px-3.5 py-2">
          <h2 className="font-mono text-[11px] uppercase tracking-widest text-faint">
            connected · {connectedCount}
          </h2>
        </div>
        {data.mode === "live" ? (
          liveRows.length === 0 ? (
            /* Not a zero row and not an empty table: what is missing, and the
               two things that end it (D142). A workspace lands here with keys
               it has issued and nothing sent on them, so the sentence is about
               events, not about keys. */
            <div className="px-3.5 py-5">
              <p className="text-[13px] text-ink">No sources yet.</p>
              <p className="mt-1 max-w-prose text-[12.5px] leading-relaxed text-mid">
                Nothing has reached this workspace on any key. Issue one in the{" "}
                <Link href="/app/onboarding" className="text-ink underline underline-offset-2">
                  Quickstart
                </Link>{" "}
                and follow a connect flow below — the first accepted event fills this panel with
                what carried it and when.
              </p>
            </div>
          ) : (
            <div className="divide-y divide-line/50">
              {liveRows.map((s) => {
                const status = liveSourceStatus(s);
                const st = liveStatusStyle[status];
                const errors = sourceErrors(s);
                const current = status === "refused" || status === "partly";
                const note = refusalNote(s, data.refusalDays);
                return (
                  <div
                    key={s.keyId}
                    className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3.5 py-2.5"
                  >
                    <div className="min-w-0 flex-1 basis-full sm:basis-0">
                      <p className="truncate text-[13px] text-ink">{s.name}</p>
                      <p className="font-mono text-[10.5px] text-faint">{s.prefix}…</p>
                    </div>
                    <span
                      className="flex items-center gap-1.5 font-mono text-[11px]"
                      style={{ color: st.color }}
                    >
                      <span
                        className="pulse-dot h-1.5 w-1.5 rounded-full"
                        style={{ background: st.color }}
                      />
                      {st.label}
                    </span>
                    {/* The measured rate (D260): accepted records per minute
                        over the last complete window, from the windowed rows —
                        not the cumulative total divided by anything. */}
                    <span className="w-24 text-right font-mono text-[11px] text-ink">
                      {formatRate(s.ratePerMin)}
                    </span>
                    <span className="w-32 text-right font-mono text-[11px] text-mid">
                      {s.accepted.toLocaleString("en-US")} accepted
                    </span>
                    {data.limited && (
                      <span className="w-24 text-right font-mono text-[11px] text-faint">
                        {s.droppedQuota.toLocaleString("en-US")} sampled
                      </span>
                    )}
                    <span className="w-40 text-right font-mono text-[11px] text-faint">
                      last event {s.lastEvent ?? "never"}
                    </span>
                    <span
                      className="w-16 text-right font-mono text-[11px]"
                      style={{ color: current ? st.color : "var(--color-faint)" }}
                    >
                      {errors.toLocaleString("en-US")} errs
                    </span>
                    {note && (
                      <div className="basis-full text-[12px] leading-relaxed text-mid">
                        <p style={current ? { color: st.color } : undefined}>{note}</p>
                        {/* Ingest wrote the sentence, but the name in it is the sender's. */}
                        {s.refusals?.why && (
                          <p className="wrap-anywhere">
                            {s.refusals.count === 1 ? "Reason" : "Reason for the last"}: {s.refusals.why}
                          </p>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )
        ) : (
          <div className="divide-y divide-line/50">
            {data.sources.map((s) => {
              const c = bySlug.get(s.connectorSlug);
              const st = sourceStatus[s.status];
              return (
                <div
                  key={s.name}
                  className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3.5 py-2.5"
                >
                  <span
                    className="flex h-7 w-7 items-center justify-center rounded-md border border-line bg-raised font-mono text-[10.5px] font-semibold"
                    style={{ color: c?.markColor }}
                  >
                    {c?.mark}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-[13px] text-ink">{s.name}</p>
                    <p className="font-mono text-[10.5px] text-faint">{c?.name}</p>
                  </div>
                  <span
                    className="flex items-center gap-1.5 font-mono text-[11px]"
                    style={{ color: st.color }}
                  >
                    <span
                      className="pulse-dot h-1.5 w-1.5 rounded-full"
                      style={{ background: st.color }}
                    />
                    {st.label}
                  </span>
                  <span className="w-24 text-right font-mono text-[11px] text-mid">
                    {formatRate(s.ratePerMin)}
                  </span>
                  <span className="w-20 text-right font-mono text-[11px] text-faint">
                    {s.lastEvent}
                  </span>
                  <span
                    className="w-16 text-right font-mono text-[11px]"
                    style={{ color: s.errorCount ? "var(--color-warn)" : "var(--color-faint)" }}
                  >
                    {s.errorCount ? `${s.errorCount} errs` : "0 errs"}
                  </span>
                </div>
              );
            })}
          </div>
        )}
        {data.mode === "live" && (
          /* The one staleness statement (D162), on the surface that shows the
             numbers. Two different facts, each said as what it is (D260): the
             rate is measured over complete minutes, the totals are lifetime
             counters, and both are as fresh as the last metering flush. */
          <p className="border-t border-line px-3.5 py-2 font-mono text-[10.5px] leading-relaxed text-faint">
            {data.asOf
              ? `rate is accepted records per minute over the last ${data.rateWindowMinutes} complete minutes, and — means no records of any kind arrived on that key in the window; ${data.limited ? "accepted and sampled are cumulative per key" : "accepted is cumulative per key"}, as of ${data.asOf} — errors are receive-path or cardinality-cap drops: requests obstack could not read, records it cannot store, and new series over the limit, all of them since the key was made${data.limited ? "; sampled records are the plan's quota, not a fault" : ""}`
              : "no events on any key yet — these counts start with the first accepted record"}
          </p>
        )}
      </section>

      {/* catalog */}
      {categories.map((cat) => {
        const items = filtered.filter((c) => c.category === cat);
        if (items.length === 0) return null;
        return (
          <section key={cat} className="mb-6">
            <h2 className="mb-2 font-mono text-[11px] uppercase tracking-widest text-faint">
              {cat}
            </h2>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
              {items.map((c) => (
                /* The button lies over the card instead of around it, because a
                   link may not sit inside a button. The guide link comes later
                   and is `relative`, so it stays on top and can be clicked. */
                <div
                  key={c.slug}
                  className="group relative flex items-start gap-3 rounded-lg border border-line bg-surface p-3 text-left transition-colors hover:border-line-strong hover:bg-raised"
                >
                  <button
                    type="button"
                    onClick={() => setOpen(c)}
                    aria-label={c.name}
                    className="absolute inset-0 rounded-lg"
                  />
                  <span
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md border border-line bg-raised font-mono text-[13px] font-semibold"
                    style={{ color: c.markColor }}
                  >
                    {c.mark}
                  </span>
                  <span className="min-w-0">
                    <span className="flex flex-wrap items-center gap-x-2">
                      <span className="truncate text-[13px] font-medium text-ink">{c.name}</span>
                      {c.status === "available" ? (
                        <span
                          className="rounded-[3px] px-1 py-px font-mono text-[9px] tracking-wide"
                          style={{
                            color: "var(--color-ok)",
                            background: "color-mix(in srgb, var(--color-ok) 12%, transparent)",
                          }}
                        >
                          CONNECT
                        </span>
                      ) : (
                        <span className="rounded-[3px] bg-overlay px-1 py-px font-mono text-[9px] tracking-wide text-faint">
                          SOON
                        </span>
                      )}
                      {c.status === "coming-soon" && c.guide && (
                        <Link
                          href={guideHref(c.guide)}
                          aria-label={`Read the guide: ${c.name}`}
                          className="relative text-[11px] text-ink underline underline-offset-2"
                        >
                          Read the guide
                        </Link>
                      )}
                    </span>
                    <span className="mt-0.5 block text-[12px] leading-snug text-mid">
                      {c.blurb}
                    </span>
                  </span>
                </div>
              ))}
            </div>
          </section>
        );
      })}

      {filtered.length === 0 && (
        <p className="py-10 text-center text-[13px] text-faint">
          No sources match “{q}”. Try a different name, or request it — the catalog grows by demand.
        </p>
      )}

      {open && (
        <ConnectModal connector={open} endpoints={resolvedEndpoints} onClose={() => setOpen(null)} />
      )}
    </div>
  );
}
