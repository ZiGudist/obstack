"use client";

import { useEffect, useState, useTransition, type ReactNode } from "react";
import Link from "next/link";
import { ArrowRight, Check, Copy } from "lucide-react";
import { StartTourButton } from "@/components/shell/TourGuide";
import { DemoSignUp } from "@/components/demo/DemoSignUp";
import { API_KEY_PLACEHOLDER } from "@/components/connections/connectors";
import { OTLP_GRPC_ENDPOINT, OTLP_HTTP_ENDPOINT } from "@/lib/ingest-endpoint";
import { AgentPrompt } from "./AgentPrompt";
import { snippetsFor, type ResolvedEndpoints } from "./snippets";
import type { OnboardingStatus } from "@/server/onboarding";

/** The poll cadence: the counters behind the status flush every 5s (D203). */
const POLL_MS = 5_000;

/** The GET handler beside the page (D203) — a read is a read (D189). */
const STATUS_PATH = "/app/onboarding/status";

/**
 * What the server hands this component in live mode (D209, amended by D277 —
 * the `endpoint` prop is back, reshaped: D215 deleted it because the address
 * was one hardcoded constant with nothing to configure; M4 gives operators a
 * real override, and an override is per-request server state, not a constant
 * this file can import. `endpoints` is `resolveIngestEndpoints()`'s result
 * (`@/server/ingest-endpoint`, D266) passed down as props — this file is
 * `"use client"` and that resolver's module carries `import "server-only"`,
 * which a client component cannot import.
 *
 * The three live fields travel TOGETHER or not at all, which is what the union
 * below says in the type system: a live render has all three, the demo
 * deployment passes its own arrival panel instead, and there is no third shape
 * — a status with no way to issue a key would render a waiting panel above
 * snippets nobody can fill. Which arm arrived is therefore the live/mock
 * signal in this file, and it is the same signal the page branches `dataMode`
 * on one level up. The demo arm carries no `endpoints` of its own: the demo
 * deployment has no configurable ingest to override, so its snippets fall back
 * to the loopback defaults below (D266: "mock/demo copy byte-identical").
 *
 * The demo arm is a NODE rather than an import (D217): `DemoArrival` reaches the
 * demo's trace rows, so this file must not name that module — the mock-mode
 * caller does, and the live path keeps no edge to it at all.
 */
export type QuickstartLive = {
  initialStatus: OnboardingStatus;
  issueKey: (formData: FormData) => Promise<{ token: string }>;
  demoArrival?: never;
  endpoints: ResolvedEndpoints;
};

export type QuickstartProps = (
  | QuickstartLive
  | { demoArrival: ReactNode; initialStatus?: never; issueKey?: never; endpoints?: never }
) & {
  /** Where the agent's guide is: `appHref(INTEGRATE_PATH)`, which only the server can resolve. */
  guideUrl: string;
};

export function Quickstart(props: QuickstartProps) {
  const live: QuickstartLive | null = props.initialStatus === undefined ? null : props;
  const isLive = live !== null;

  // No `endpoints` prop (the demo arm) falls back to the same two client-safe
  // constants the rest of this module always imported — byte-identical to
  // every checkout before D266/D277 (the mirror test on `resolveIngestEndpoints`
  // asserts the live arm's no-override case matches these too).
  const endpoints: ResolvedEndpoints = live?.endpoints ?? {
    http: OTLP_HTTP_ENDPOINT,
    grpc: OTLP_GRPC_ENDPOINT,
  };

  const [tab, setTab] = useState("python");
  const [copied, setCopied] = useState(false);

  /**
   * The issued token, D201: client state and nothing else. It is never written
   * to storage, never put in a URL and never sent back to the server — it exists
   * in this component's state until the page unmounts, which is the whole
   * lifetime a shown-once key (D98) honestly has.
   */
  const [token, setToken] = useState<string | null>(null);
  const [issuing, startIssuing] = useTransition();

  const [status, setStatus] = useState<OnboardingStatus | null>(live?.initialStatus ?? null);
  const linked = Boolean(status?.arrived && status.firstTrace);

  // Live arrival: poll the GET handler at the counters' own cadence until the
  // workspace's first trace is linkable, then stop asking (D203). Any non-200
  // stops it too (D216) — a 401 means the session is gone and a 404 means this
  // deployment has no such route, and neither improves by being asked again in
  // five seconds. A thrown fetch is a transient network blip and is left alone.
  useEffect(() => {
    if (!isLive || linked) return;
    let stopped = false;
    const id = setInterval(async () => {
      const response = await fetch(STATUS_PATH, { cache: "no-store" }).catch(() => null);
      if (!response || stopped) return;
      if (!response.ok) {
        stopped = true;
        clearInterval(id);
        return;
      }
      setStatus((await response.json()) as OnboardingStatus);
    }, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(id);
    };
  }, [isLive, linked]);

  const tabs = snippetsFor(token ?? API_KEY_PLACEHOLDER, endpoints);
  const active = tabs.find((t) => t.id === tab)!;
  const copy = () => {
    if (active.code === null) return;
    navigator.clipboard.writeText(active.code).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  const issue = (formData: FormData) =>
    startIssuing(async () => {
      // `?.` because a REFUSED issue never returns a value: the action redirects
      // (settings' `issueKey` note explains the same shape).
      const result = await live?.issueKey(formData);
      setToken(result?.token ?? null);
    });

  return (
    <div className="mx-auto max-w-2xl px-5 py-8">
      <h1 className="font-display text-[22px] font-semibold text-ink">
        Get your first trace
      </h1>
      <p className="mt-1 text-[13.5px] text-mid">
        Median time from here to a correlated trace: under 15 minutes.{" "}
        {live
          ? `Issue a key below and every snippet on this page carries it in place of ${API_KEY_PLACEHOLDER}.`
          : `The snippets carry the ${API_KEY_PLACEHOLDER} slot — a real deployment issues the key on this page.`}
      </p>
      <div className="mt-4">
        <StartTourButton variant="big" />
        <p className="mt-1.5 font-mono text-[10.5px] text-faint">
          new here? the tour walks every screen with the demo incident as the thread — ~3 minutes
        </p>
      </div>
      {!live && (
        <DemoSignUp className="mt-4">
          The demo has no accounts, so it cannot issue a key. In your own workspace this page does,
          and tells you when your first trace arrives.
        </DemoSignUp>
      )}

      <section className="mt-5 rounded-lg border border-line bg-surface p-4">
        <h2 className="text-[14px] font-semibold text-ink">Let your coding agent do it</h2>
        <p className="mt-1 text-[12.5px] leading-relaxed text-mid">
          Paste this into Claude Code, Codex, Cursor or another agent, inside your project. It shows you a plan
          first and asks you to put the key in your env file yourself.{" "}
          <Link href="/app/docs/coding-agents" className="underline decoration-line underline-offset-2 hover:text-ink">
            Read what it does
          </Link>
        </p>
        <AgentPrompt
          guideUrl={props.guideUrl}
          preClassName="mt-3 whitespace-pre-wrap rounded-md border border-line bg-raised p-3 font-mono text-[12px] leading-relaxed text-mid [overflow-wrap:anywhere]"
          buttonClassName="mt-2.5 rounded-md border border-line bg-raised px-3 py-1.5 text-[13px] text-ink hover:border-line-strong"
        />
      </section>

      <h2 className="mt-6 text-[14px] font-semibold text-ink">Or set it up by hand</h2>

      {/* tabs */}
      <div className="mt-2 flex gap-1 border-b border-line">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setTab(t.id)}
            className={`-mb-px rounded-t-md border-b-2 px-3.5 py-2 text-[13px] transition-colors ${
              tab === t.id
                ? "border-current text-ink"
                : "border-transparent text-faint hover:text-mid"
            }`}
            style={tab === t.id ? { borderBottomColor: "var(--color-api)" } : undefined}
          >
            {t.label}
          </button>
        ))}
      </div>

      <div className="group relative rounded-b-lg border border-t-0 border-line bg-surface">
        {/* D282: an unpublished protocol renders its honest absence — a plain
            sentence naming the remedy, with nothing to copy — never a snippet
            with an empty export. */}
        {active.absence !== null ? (
          <p className="p-4 text-[12.5px] leading-relaxed text-mid">{active.absence}</p>
        ) : (
        <pre className="overflow-x-auto p-4 pt-12 font-mono text-[12px] leading-relaxed text-mid md:pt-4">
          {active.code}
        </pre>
        )}
        {active.absence === null && (
        <button
          type="button"
          onClick={copy}
          aria-label="Copy snippet"
          className="absolute top-3 right-3 rounded border border-line bg-raised p-1.5 text-faint hover:text-ink"
        >
          {copied ? (
            <Check className="h-3.5 w-3.5" style={{ color: "var(--color-ok)" }} />
          ) : (
            <Copy className="h-3.5 w-3.5" />
          )}
        </button>
        )}
      </div>

      {/* What the two language tabs cover. They use plain OpenTelemetry until our
          own packages are published: `snippets.ts` says what to change back. */}
      <p className="mt-2.5 text-[12.5px] leading-relaxed text-faint">
        This is standard OpenTelemetry. The Python tab is for FastAPI and the OpenAI client, the
        TypeScript tab for a Node server and the AI SDK 7. For other libraries, use the prompt above
        or read{" "}
        <Link
          href="/app/docs/sdks/bring-your-own-otel"
          className="text-mid underline decoration-line underline-offset-2 hover:text-ink"
        >
          Bring your own OpenTelemetry
        </Link>
        .
      </p>

      {/* D201: the key the snippets carry, issued here because a stored token is
          unrecoverable by design (D98) — a prefix is not something anyone pastes. */}
      {live && (
        <div className="mt-3 rounded-lg border border-line bg-surface p-3.5">
          {token ? (
            <p className="flex items-center gap-2 text-[12.5px] text-mid">
              <Check className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--color-ok)" }} />
              Key issued and pasted into the snippets above. It is shown once — copy a snippet now;
              reloading this page cannot bring it back.
            </p>
          ) : (
            <form action={issue} className="flex flex-wrap items-center gap-3">
              <button
                type="submit"
                disabled={issuing}
                className="rounded-md border border-line bg-raised px-3 py-1.5 text-[13px] text-ink hover:border-line-strong disabled:opacity-60"
              >
                {issuing ? "issuing…" : "Issue a key"}
              </button>
              <span className="text-[12.5px] text-faint">
                shown once, in the snippets above — it is stored hashed and cannot be read back
              </span>
            </form>
          )}
        </div>
      )}

      <p className="mt-3 text-[12.5px] text-faint">
        Shipping on Docker or Kubernetes? Add the{" "}
        <Link href="/app/connections" className="text-mid underline decoration-line underline-offset-2 hover:text-ink">
          collector
        </Link>{" "}
        too — that&apos;s what joins container logs to these traces.
      </p>

      {/* waiting → first trace */}
      <div className="mt-6 rounded-lg border border-line bg-surface p-4">
        {live ? <LiveArrival status={status} endpoints={endpoints} /> : props.demoArrival}
      </div>
    </div>
  );
}

/**
 * The real panel: the workspace's own counters said data arrived and the scoped
 * search resolved the trace to link (D203). "arrived but no link yet" is the
 * flush window, and it keeps waiting — a link to a trace that 404s would be
 * worse than the spinner.
 */
function LiveArrival({
  status,
  endpoints,
}: {
  status: OnboardingStatus | null;
  endpoints: ResolvedEndpoints;
}) {
  // D282: the waiting line names the endpoint(s) this deployment actually
  // publishes — never a bare "listening on " stub. `http ?? grpc` is total:
  // the resolver never returns both null.
  const listening = endpoints.http ?? `${endpoints.grpc} (grpc)`;
  const trace = status?.arrived ? status.firstTrace : null;
  if (!trace) {
    return (
      <div className="flex items-center gap-3 py-3">
        <span className="pulse-dot h-2 w-2 rounded-full" style={{ background: "var(--color-warn)" }} />
        <span className="font-mono text-[12.5px] text-mid">
          waiting for data<span className="pulse-dot">…</span>
        </span>
        <span className="ml-auto font-mono text-[11px] text-faint">
          listening on {listening}
          {status?.asOf ? ` · as of ${status.asOf}` : ""}
        </span>
      </div>
    );
  }
  return (
    <div className="fade-up">
      <p className="mb-2 flex items-center gap-2 font-mono text-[11px] uppercase tracking-widest" style={{ color: "var(--color-ok)" }}>
        <Check className="h-3.5 w-3.5" /> first trace received
      </p>
      <Link
        href={`/app/traces/${trace.id}`}
        className="flex items-center justify-between rounded-md border border-line bg-raised px-3 py-2.5 transition-colors hover:border-line-strong"
      >
        <span className="truncate font-mono text-[12.5px] text-ink">{trace.id}</span>
        <ArrowRight className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--color-api)" }} />
      </Link>
    </div>
  );
}
