"use client";

import { useEffect, useState, useTransition, type ReactNode } from "react";
import Link from "next/link";
import { ArrowRight, Check, Copy } from "lucide-react";
import { useDrawnWorkspace } from "@/components/shell/DrawnWorkspace";
import { StartTourButton } from "@/components/shell/TourGuide";
import { DemoSignUp } from "@/components/demo/DemoSignUp";
import { API_KEY_PLACEHOLDER } from "@/components/connections/connectors";
import { OTLP_GRPC_ENDPOINT, OTLP_HTTP_ENDPOINT } from "@/lib/ingest-endpoint";
import { AgentPrompt } from "./AgentPrompt";
import { n8nTab } from "./n8n-tab";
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
 * on one level up. The demo arm carries `endpoints` on our own website alone,
 * where they are the hosted ones (`demoIngestEndpoints`); any other demo falls
 * back to the loopback defaults below (D266).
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
  | { demoArrival: ReactNode; initialStatus?: never; issueKey?: never; endpoints?: ResolvedEndpoints }
) & {
  /** Where the agent's guide is: `appHref(INTEGRATE_PATH)`, which only the server can resolve. */
  guideUrl: string;
  /**
   * For a person who chose n8n on the first page (`NothingYet`): its tab is open, and the
   * part for a coding agent is left out, because there is no code to change.
   */
  startsWithN8n?: boolean;
};

export function Quickstart(props: QuickstartProps) {
  const live: QuickstartLive | null = props.initialStatus === undefined ? null : props;
  const isLive = live !== null;

  // No `endpoints` prop (a demo that is not ours) falls back to the same two client-safe
  // constants the rest of this module always imported — byte-identical to
  // every checkout before D266/D277 (the mirror test on `resolveIngestEndpoints`
  // asserts the live arm's no-override case matches these too).
  const endpoints: ResolvedEndpoints = props.endpoints ?? {
    http: OTLP_HTTP_ENDPOINT,
    grpc: OTLP_GRPC_ENDPOINT,
  };

  const { startsWithN8n = false } = props;
  const [tab, setTab] = useState(startsWithN8n ? "n8n" : "python");

  /**
   * The issued token, D201: client state and nothing else. It is never written
   * to storage, never put in a URL and never sent back to the server — it exists
   * in this component's state until the page unmounts, which is the whole
   * lifetime a shown-once key (D98) honestly has.
   */
  const [token, setToken] = useState<string | null>(null);
  const drawnFor = useDrawnWorkspace();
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

  const [python, typescript, ...others] = snippetsFor(token ?? API_KEY_PLACEHOLDER, endpoints);
  const tabs = [python, typescript, n8nTab(token ?? API_KEY_PLACEHOLDER, endpoints), ...others];
  const active = tabs.find((t) => t.id === tab)!;

  const issue = (formData: FormData) =>
    startIssuing(async () => {
      // `?.` because a REFUSED issue never returns a value: the action redirects
      // (settings' `issueKey` note explains the same shape).
      formData.set("workspaceId", drawnFor ?? "");
      const result = await live?.issueKey(formData);
      setToken(result?.token ?? null);
    });

  return (
    <div className="mx-auto max-w-2xl px-5 py-8">
      <h1 className="font-display text-[22px] font-semibold text-ink">
        {startsWithN8n ? "Connect n8n" : "Get your first trace"}
      </h1>
      <p className="mt-1 text-[14px] text-mid">
        {live
          ? startsWithN8n
            ? "Issue a key, enter it in n8n, and your first run shows up at the end of this page."
            : "Issue a key, connect your app, and your first trace shows up at the end of this page."
          : `The snippets carry the ${API_KEY_PLACEHOLDER} slot — a real deployment issues the key on this page.`}
      </p>
      {/* The demo only: the tour follows its incident, and a workspace of one's own has none. */}
      {!live && (
        <div className="mt-4">
          <StartTourButton variant="big" />
          <p className="mt-1.5 tabular-nums text-[12px] text-faint">
            new here? the tour walks every screen with the demo incident as the thread — ~3 minutes
          </p>
        </div>
      )}
      {!live && (
        <DemoSignUp className="mt-4">
          The demo has no accounts, so it cannot issue a key. In your own workspace this page does,
          and tells you when your first trace arrives.
        </DemoSignUp>
      )}

      {/* D201: the key the snippets carry, issued here because a stored token is
          unrecoverable by design (D98) — a prefix is not something anyone pastes.
          Before the snippets, so nobody copies one with the placeholder in it, and
          shown by itself, because the agent and the collector guides need it alone. */}
      {live && (
        <section className="mt-5 rounded-lg border border-line bg-surface p-4">
          <h2 className="text-[14px] font-semibold text-ink">Your API key{token && " and address"}</h2>
          {token ? (
            <>
              <ValueRow name="Key" value={token} />
              <ValueRow name="Address" value={endpoints.http ?? `${endpoints.grpc} (gRPC only)`} />
              <p className="mt-2 flex gap-2 text-[14px] leading-relaxed text-mid">
                <Check className="mt-[3px] h-3.5 w-3.5 shrink-0" style={{ color: "var(--color-ok)" }} />
                Both are in the snippets below too. The key is shown once: copy it now, because
                reloading this page cannot bring it back.
              </p>
            </>
          ) : (
            <form action={issue} className="mt-2.5 flex flex-wrap items-center gap-3">
              <button
                type="submit"
                disabled={issuing}
                className="rounded-md border border-line-strong bg-raised px-3 py-1.5 text-[14px] text-ink hover:bg-overlay disabled:opacity-60"
              >
                {issuing ? "issuing…" : "Issue a key"}
              </button>
              <span className="min-w-0 flex-1 basis-56 text-[13px] text-faint">
                Shown once, here and in every snippet below. It is stored hashed and cannot be read back.
              </span>
            </form>
          )}
        </section>
      )}

      {!startsWithN8n && (
        <section className="mt-3 rounded-lg border border-line bg-surface p-4">
          <h2 className="text-[14px] font-semibold text-ink">Let your coding agent do it</h2>
          <p className="mt-1 text-[14px] leading-relaxed text-mid">
            Paste this into Claude Code, Codex, Cursor or another agent, inside your project. It shows you a plan
            first and asks you to put the key in your env file yourself.{" "}
            <Link href="/app/docs/coding-agents" className="underline decoration-line underline-offset-2 hover:text-ink">
              Read what it does
            </Link>
          </p>
          <AgentPrompt
            guideUrl={props.guideUrl}
            preClassName="mt-3 whitespace-pre-wrap rounded-md border border-line bg-raised p-3 tabular-nums text-[13px] leading-relaxed text-mid [overflow-wrap:anywhere]"
            buttonClassName="mt-2.5 rounded-md border border-line bg-raised px-3 py-1.5 text-[14px] text-ink hover:border-line-strong"
          />
        </section>
      )}

      <h2 className="mt-6 text-[14px] font-semibold text-ink">
        {startsWithN8n ? "Turn it on in n8n" : "Or set it up by hand"}
      </h2>

      {/* tabs: in two rows on a phone, so that none of them is out of sight */}
      <div className="mt-2 flex flex-wrap gap-x-1 border-b border-line">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setTab(t.id)}
            className={`shrink-0 rounded-t-md border-b-2 px-3.5 py-2 text-[14px] transition-colors ${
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
          <p className="p-4 text-[14px] leading-relaxed text-mid">{active.absence}</p>
        ) : (
        <pre className="overflow-x-auto p-4 pt-12 font-mono text-[13px] leading-relaxed text-mid md:pt-4">
          {active.code}
        </pre>
        )}
        {active.code !== null && (
          <CopyButton key={active.id} text={active.code} label="Copy snippet" className="absolute top-3 right-3" />
        )}
      </div>

      {tab === "n8n" ? (
        <p className="mt-2.5 text-[13px] leading-relaxed text-faint">
          For an n8n that you host yourself. It sends the runs of published workflows, but not those that you
          start in the editor. <span className="text-mid">Send test trace</span>, in the same settings, shows
          whether the address and the key are right.{" "}
          <Link
            href="/app/docs/guides/n8n"
            className="text-mid underline decoration-line underline-offset-2 hover:text-ink"
          >
            Read the n8n guide
          </Link>
          , also for the alert when an agent&apos;s tool fails.
        </p>
      ) : (
      /* What the two SDKs cover: `Quickstart.test.ts` holds the versions to the packages. */
      <p className="mt-2.5 text-[13px] leading-relaxed text-faint">
        The{" "}
        <Link
          href="/app/docs/sdks/python"
          className="text-mid underline decoration-line underline-offset-2 hover:text-ink"
        >
          Python SDK
        </Link>{" "}
        records FastAPI requests, and calls to openai 1.0 or newer and anthropic 0.30 or newer. The{" "}
        <Link
          href="/app/docs/sdks/typescript"
          className="text-mid underline decoration-line underline-offset-2 hover:text-ink"
        >
          TypeScript SDK
        </Link>{" "}
        records Node&apos;s HTTP requests, and calls to {"openai >=4.85 <8"},{" "}
        {"@anthropic-ai/sdk >=0.50 <2"} and the AI SDK, {"ai >=5 <8"}. The curl tab needs no app at all.
        For other libraries, or to keep prompts and answers out, use the prompt above or read{" "}
        <Link
          href="/app/docs/sdks/bring-your-own-otel"
          className="text-mid underline decoration-line underline-offset-2 hover:text-ink"
        >
          Bring your own OpenTelemetry
        </Link>
        .
      </p>
      )}

      <p className="mt-3 text-[13px] text-faint">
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

/** One value by itself, as the guides of the collectors ask for it. */
function ValueRow({ name, value }: { name: string; value: string }) {
  return (
    <div className="mt-2 flex items-center gap-2 rounded-md border border-line bg-raised py-1.5 pr-1.5 pl-3">
      <span className="w-14 shrink-0 text-[13px] text-faint">{name}</span>
      <code className="min-w-0 flex-1 select-all font-mono text-[13px] text-ink [overflow-wrap:anywhere]">{value}</code>
      <CopyButton text={value} label={`Copy ${name.toLowerCase()}`} />
    </div>
  );
}

function CopyButton({ text, label, className = "" }: { text: string; label: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // No clipboard on plain http, which is how many self-hosted installs are opened.
      // The text beside the button can be selected; a check mark would be a lie.
      return;
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <button
      type="button"
      onClick={copy}
      aria-label={label}
      className={`shrink-0 rounded border border-line bg-raised p-1.5 text-faint hover:text-ink ${className}`}
    >
      {copied ? (
        <Check className="h-3.5 w-3.5" style={{ color: "var(--color-ok)" }} />
      ) : (
        <Copy className="h-3.5 w-3.5" />
      )}
    </button>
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
      <>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="pulse-dot h-2 w-2 rounded-full" style={{ background: "var(--color-warn)" }} />
          <span className="tabular-nums text-[14px] text-mid">
            waiting for data<span className="pulse-dot">…</span>
          </span>
          <span className="tabular-nums text-[13px] text-faint sm:ml-auto">
            listening on {listening}
            {status?.asOf ? ` · as of ${status.asOf}` : ""}
          </span>
        </div>
        <p className="mt-2.5 text-[13px] leading-relaxed text-faint">
          A trace takes a few seconds to get here. If nothing comes,{" "}
          <Link
            href="/app/docs/quickstart#if-nothing-arrives"
            className="text-mid underline decoration-line underline-offset-2 hover:text-ink"
          >
            check these things
          </Link>
          , or send one with the curl tab above.
        </p>
      </>
    );
  }
  return (
    <div className="fade-up">
      <p className="mb-2 flex items-center gap-2 text-[13px] first-letter:uppercase" style={{ color: "var(--color-ok)" }}>
        <Check className="h-3.5 w-3.5" /> First trace received
      </p>
      <Link
        href={`/app/traces/${trace.id}`}
        className="flex items-center justify-between rounded-md border border-line bg-raised px-3 py-2.5 transition-colors hover:border-line-strong"
      >
        <span className="truncate font-mono text-[13px] text-ink">{trace.id}</span>
        <ArrowRight className="h-3.5 w-3.5 shrink-0" style={{ color: "var(--color-api)" }} />
      </Link>
    </div>
  );
}
