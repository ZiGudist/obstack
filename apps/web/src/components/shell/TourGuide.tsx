"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, ArrowRight, Compass, X } from "lucide-react";

export const TOUR_EVENT = "obstack:start-tour";

interface TourStep {
  path: string;
  /** data-tour anchor to spotlight; card falls back to bottom-center if missing */
  target: string;
  title: string;
  body: string;
  /** What it says in a workspace of one's own, where the demo's story is not. `null`: not a step there. */
  live?: string | null;
}

// The tour narrates surfaces in both modes, and most of the surfaces it walks
// still render sample data in live mode too — so a step may describe what a
// screen does, and may point at the demo incident as demo content, but it may
// not promise a capability the product does not have (D60/D63 class). Every
// claim below is present-tense true of the code in this repo.
const steps: TourStep[] = [
  {
    path: "/app",
    target: "overview-charts",
    title: "Overview — your system at a glance",
    body: "Requests, errors, latency and LLM cost in one place. The sample data has one story in it: a spike at 13:05 that shows up in every chart and on every screen of this tour. The dashed violet line beside it marks a deploy.",
    live: "Requests, errors, latency and LLM cost in one place, from the traces you send.",
  },
  {
    path: "/app",
    target: "watches",
    title: "Your watches",
    body: "The widgets you chose to keep in view, shown on the overview above everything else. Add one you care about and it stays; remove it and it is gone — the overview shows only what you picked.",
  },
  {
    // D404: this surface is live-wired as of S6.2, so its words are a claim
    // about the workspace's own topology — capability only, true in both modes
    // (the D60 `/app/logs` treatment). The demo's incident edge is gone from
    // the copy: no live workspace has that spike to point at.
    path: "/app/map",
    target: "map",
    title: "The service map",
    body: "Topology drawn from trace data rather than from manual config: services and the databases, queues and outside systems they call as nodes, calls between them as edges, each edge carrying its traffic and its error rate. Click a service to drill in.",
  },
  {
    path: "/app/traces",
    target: "traces",
    title: "Traces — search everything",
    body: "Filter by status, duration, model or cost — and free-text search reaches inside prompts and log lines, not just span names. The colored dots show which layers each trace crossed.",
  },
  {
    path: "/app/traces/a3f8c1d92b6e407f",
    target: "trace-waterfall",
    title: "The unified trace — obstack's core",
    body: "One request, every layer: API span, agent steps, LLM calls with prompts inline, and the infra track below — in the sample data those diamonds are the pod being OOM-killed mid-completion. Live, “Explain this trace” appears on any failed trace: it reads that trace's own spans and logs, its evidence links back to them, and the summary arrives as the model writes it — each run counts against your plan's monthly Explain runs, and out of runs, or with no model configured, the panel says so instead of guessing. Here the explanation is the demo's, prepared. Flip waterfall → replay to read the run as a transcript.",
    // The demo's trace: in any other workspace that address is a 404.
    live: null,
  },
  {
    // D60: this step annotates a LIVE-WIRED surface, so its words are a claim
    // about real data in live mode — capability only, true in both modes.
    // Nothing tails (D48) and no pod name is promised: the pod list is whatever
    // the workspace logged in the window.
    path: "/app/logs",
    target: "logs",
    title: "Logs — searched, filtered, joined",
    body: "Search log bodies, then narrow by severity, server, service, pod, time range or on-trace-only. Click a line for its attributes. The TRACE tag means the line belongs to a request; one click puts it back in context.",
  },
  {
    // D404, as above: live-wired in S6.2. The demo's 429 group is gone — and
    // so is any promise of triage state, because this build stores none (D361).
    path: "/app/issues",
    target: "issues",
    title: "Issues — errors, grouped",
    body: "Recurring errors grouped by fingerprint — one row per distinct error, with its trend and an example trace to open. Nothing here is acknowledged, assigned or muted: what a group says is what its errors are doing.",
  },
  {
    path: "/app/pipelines",
    target: "pipelines",
    title: "Pipelines — scheduled & event-driven flows",
    body: "Not built yet: this page is a design for crons, Kafka consumers and one-off backfills, each with its run history. In the sample data it is a backfill that triggers the incident — its 41 failures link straight to their traces.",
    live: null,
  },
  {
    path: "/app/incidents",
    target: "incident",
    title: "Incidents — the story, stitched",
    // S7.4 (D523): `/app/incidents` is live-wired — a LIST in live mode, the
    // frozen fixture in mock — so this body is written at the index's altitude
    // and is true in both: it names whose incidents they are and what opening
    // one shows, and names NO source list of its own. The sources are the
    // timeline's vocabulary (alert events, change events, error traces),
    // single-sourced on the incident page, not typed twice here. Cluster
    // events in particular are not named: `server/adapters.ts` does set
    // `k8sEvents` now (from the chart's events collector, Kubernetes
    // deployments only), but the S4.4 R3 copy fence keeps every removed
    // capability sentence removed until a copy ruling names the qualified
    // claim (`landing-fence.test.ts`'s RESOLVED box records the sites).
    body: "The incidents your workspace opened — by hand, or promoted from an alert — with when each started and whether it is still open. Open one for its timeline, stitched from the same rows the other screens show.",
  },
  {
    // D515 (S7.3): this surface is live-wired, so its words are a claim about
    // the workspace's own objectives — capability only, true in both modes
    // (the D404 treatment). The demo's burned afternoon is gone from the copy:
    // no live workspace has that afternoon to point at.
    path: "/app/slos",
    target: "slos",
    title: "SLOs — error budgets",
    body: "Objectives over your own traces — availability or latency against a target over a rolling window. Each card computes attainment and the error budget consumed, and says healthy, at risk or breached: a number your team can manage, not one somebody typed.",
  },
  {
    path: "/app/costs",
    target: "costs",
    title: "Costs — LLM unit economics",
    body: "Token spend by model, straight from your traces and priced at ingest from the model and token counts. A model with no price row is counted and named as unpriced — never shown as free.",
  },
  {
    // D404, as above: live-wired in S6.2. The demo customer and its failure
    // count are gone — the people on this screen are whoever the workspace's
    // own spans carried a user id for.
    path: "/app/users",
    target: "users",
    title: "Users — who felt it",
    body: "Failures grouped by the people who experienced them rather than by pod or service: requests, failures and slow requests per person, and the last failure links straight to the trace it happened in.",
  },
  {
    path: "/app/connections",
    target: "connections",
    title: "Connections — every source plugs in",
    body: "Plain OTLP, a Linux server, Kubernetes, Docker, Syslog, NGINX, Redis, PostgreSQL, MySQL, MongoDB, Kafka, GitHub Actions, Claude Code, OpenAI Codex and n8n connect today, each with copy-paste steps. Everything else on this page has a guide you can already follow, which nobody has tried with a live account yet. If it writes a log, it belongs here.",
  },
  {
    path: "/app/mcp",
    target: "mcp",
    title: "MCP — your agents read this workspace",
    body: "obstack serves a read-only MCP endpoint your coding agent connects to with a key from Settings → API keys — traces, logs, incidents, SLOs and the rest — plus a setup prompt that gets a new app sending. In the demo it shows the real tools; in your workspace it adds your address and keys.",
  },
  {
    path: "/app/agent",
    target: "agent",
    title: "The agent, and you're done",
    body: "Ask in plain words. The agent reads the traces, logs and metrics it needs, shows them beside its answer, and looks into new alerts by itself. It changes nothing without your click. In the demo its answers are written by hand. That's the tour: press ⌘K anytime to jump anywhere.",
  },
];

const liveSteps: TourStep[] = steps
  .filter((step) => step.live !== null)
  .map((step) => ({ ...step, body: step.live ?? step.body }));

const CARD_W = 400;
/** Until the card has been measured. Its height follows its words: 210 to 390 px. */
const CARD_H_EST = 210;
const PAD = 12;

interface Rect {
  top: number;
  left: number;
  width: number;
  height: number;
}

export function TourGuide({ live }: { live: boolean }) {
  const tour = live ? liveSteps : steps;
  const [idx, setIdx] = useState<number | null>(null);
  const [rect, setRect] = useState<Rect | null>(null);
  const card = useRef<HTMLDivElement>(null);
  const [cardH, setCardH] = useState(CARD_H_EST);
  const router = useRouter();
  const findTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  const measure = useCallback((stepIdx: number, scroll: boolean) => {
    setCardH(card.current?.offsetHeight ?? CARD_H_EST);
    const el = document.querySelector<HTMLElement>(`[data-tour="${tour[stepIdx].target}"]`);
    if (!el) {
      setRect(null);
      return false;
    }
    if (scroll) el.scrollIntoView({ behavior: "smooth", block: "center" });
    const r = el.getBoundingClientRect();
    setRect({ top: r.top, left: r.left, width: r.width, height: r.height });
    return true;
  }, [tour]);

  /** after navigation, poll until the target exists, then keep tracking it */
  const trackStep = useCallback(
    (stepIdx: number) => {
      if (findTimer.current) clearInterval(findTimer.current);
      setRect(null);
      let tries = 0;
      let found = false;
      findTimer.current = setInterval(() => {
        tries += 1;
        const ok = measure(stepIdx, !found);
        if (ok) found = true;
        if (tries > 40 && !found) {
          if (findTimer.current) clearInterval(findTimer.current);
        }
      }, 150);
    },
    [measure],
  );

  useEffect(() => {
    const start = () => {
      router.push(tour[0].path);
      setIdx(0);
      trackStep(0);
    };
    window.addEventListener(TOUR_EVENT, start);
    return () => window.removeEventListener(TOUR_EVENT, start);
  }, [router, tour, trackStep]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (idx !== null && e.key === "Escape") setIdx(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [idx]);

  useEffect(() => {
    if (idx === null && findTimer.current) clearInterval(findTimer.current);
  }, [idx]);

  // clear the tracker only on unmount
  useEffect(
    () => () => {
      if (findTimer.current) clearInterval(findTimer.current);
    },
    [],
  );

  if (idx === null) return null;
  const step = tour[idx];

  const go = (next: number) => {
    if (next < 0 || next >= tour.length) {
      setIdx(null);
      return;
    }
    router.push(tour[next].path);
    setIdx(next);
    trackStep(next);
  };

  /* card placement: below the target if it fits, else above, else bottom-center */
  let cardStyle: React.CSSProperties;
  if (rect) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const left = Math.min(Math.max(rect.left, 16), Math.max(16, vw - CARD_W - 16));
    const below = rect.top + rect.height + PAD;
    const fitsBelow = below + cardH < vh - 16;
    const above = rect.top - PAD - cardH;
    cardStyle = fitsBelow
      ? { top: below, left }
      : above > 16
        ? { top: above, left }
        : { bottom: 16, left };
  } else {
    cardStyle = { bottom: 16, left: "50%", transform: "translateX(-50%)" };
  }

  return (
    <>
      {/* spotlight ring with dimmed backdrop cutout */}
      {rect && (
        <div
          className="pointer-events-none fixed z-40 rounded-xl transition-all duration-300"
          style={{
            top: rect.top - 6,
            left: rect.left - 6,
            width: rect.width + 12,
            height: rect.height + 12,
            border: "2px solid color-mix(in srgb, var(--color-api) 80%, transparent)",
            boxShadow: "0 0 0 9999px rgba(0, 0, 0, 0.55), 0 0 24px color-mix(in srgb, var(--color-api) 35%, transparent)",
          }}
        />
      )}

      <div ref={card} className="fixed z-50 w-[400px] max-w-[calc(100vw-2rem)] transition-all duration-300" style={cardStyle}>
        <div
          className="glass glass-panel flex max-h-[calc(100dvh-2rem)] flex-col rounded-3xl border"
          style={{ borderColor: "color-mix(in srgb, var(--color-api) 45%, var(--color-line))" }}
        >
          <div className="flex items-center justify-between border-b border-line px-3.5 py-2.5">
            <span className="flex items-center gap-2 font-mono text-[10.5px] uppercase tracking-widest" style={{ color: "var(--color-api)" }}>
              <Compass className="h-3.5 w-3.5" />
              tour · {idx + 1} / {tour.length}
            </span>
            <button
              type="button"
              onClick={() => setIdx(null)}
              aria-label="End tour"
              className="rounded p-1 text-faint hover:bg-overlay hover:text-ink"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
          <div className="min-h-0 overflow-y-auto px-4 py-3">
            <h3 className="text-[14.5px] font-semibold text-ink">{step.title}</h3>
            <p className="mt-1.5 text-[12.5px] leading-relaxed text-mid">{step.body}</p>
          </div>
          <div className="flex items-center justify-between border-t border-line px-3.5 py-2.5">
            <div className="flex items-center gap-1" aria-hidden>
              {tour.map((_, i) => (
                <span
                  key={i}
                  className="h-1 rounded-full transition-all"
                  style={{
                    width: i === idx ? 14 : 5,
                    background: i <= idx ? "var(--color-api)" : "var(--color-line-strong)",
                  }}
                />
              ))}
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => go(idx - 1)}
                disabled={idx === 0}
                aria-label="Previous"
                className="rounded-md border border-line bg-raised p-1.5 text-mid hover:text-ink disabled:opacity-40"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => go(idx + 1)}
                className="flex items-center gap-1.5 rounded-md px-3 py-1.5 text-[12.5px] font-medium text-bg"
                style={{ background: "var(--color-ink)" }}
              >
                {idx === tour.length - 1 ? "Finish" : "Next"}
                {idx < tour.length - 1 && <ArrowRight className="h-3.5 w-3.5" />}
              </button>
            </div>
          </div>
        </div>
      </div>
    </>
  );
}

export function StartTourButton({ variant = "chip" }: { variant?: "chip" | "big" }) {
  const start = () => window.dispatchEvent(new Event(TOUR_EVENT));
  if (variant === "big") {
    return (
      <button
        type="button"
        onClick={start}
        className="flex items-center gap-2 rounded-md border px-3.5 py-2 text-[13px] font-medium transition-colors"
        style={{
          color: "var(--color-api)",
          borderColor: "color-mix(in srgb, var(--color-api) 45%, var(--color-line))",
          background: "color-mix(in srgb, var(--color-api) 7%, transparent)",
        }}
      >
        <Compass className="h-4 w-4" />
        Take the product tour
      </button>
    );
  }
  return (
    <button
      type="button"
      onClick={start}
      aria-label="Take the product tour"
      title="Take the product tour"
      className="rounded-md p-1.5 text-mid transition-colors hover:bg-raised hover:text-ink"
    >
      <Compass className="h-4 w-4" />
    </button>
  );
}
