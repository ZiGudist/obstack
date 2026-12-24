import Link from "next/link";
import { Lock } from "lucide-react";
import { DemoSignUp } from "@/components/demo/DemoSignUp";
import { McpSetupTabs, McpToolList } from "@/components/mcp/McpSections";
import {
  MCP_API_KEY_PLACEHOLDER,
  MCP_HOST_PLACEHOLDER_ENDPOINT,
  MCP_NO_CALL_LOG_SENTENCE,
  MCP_RATE_LIMIT,
  MCP_SETUP_COMMAND,
  MCP_TOOLS,
} from "@/lib/mcp-types";
import { oomTrace } from "@/mock/stories";
import { allTraces } from "@/mock/traces";

/**
 * The demo's MCP page. The endpoint is real (`app/mcp/route.ts`), and the demo
 * is the one deployment that does not serve it: it has no accounts, so it has no
 * keys to open it with, and `/mcp` answers 404 there (D651). The page says both.
 *
 * Everything about the server comes from THE registry (`lib/mcp-types.ts`), the
 * module the server registers from, so this page changes when the product does.
 * It used to carry a list of its own and said "not built yet" long after the
 * server shipped.
 *
 * The endpoint and the key are placeholders with no copy button on either: a
 * copy affordance beside a credential says the credential is yours to use.
 */

const failed = allTraces.filter((t) => t.status === "error");
const failedSpan = oomTrace.spans.find((s) => s.status === "error" && s.layer === "llm");
const kill = oomTrace.logs.find((l) => l.severity === "fatal");

/** The three calls that take an agent from "something failed" to the cause, answered by the demo's own data. */
const walkthrough = [
  {
    call: 'query_traces({ status: "error", rangeMs: 21600000 })',
    answer: `${failed.length} failed traces of ${allTraces.length} in the last 6 hours, one of them ${oomTrace.rootName}`,
  },
  {
    call: `get_trace({ id: "${oomTrace.id}" })`,
    answer: `${oomTrace.spans.length} spans. ${failedSpan?.name} failed: ${failedSpan?.statusMessage}`,
  },
  {
    call: `search_logs({ minSeverity: "fatal", pod: "${kill?.pod}" })`,
    answer: kill?.body,
  },
];

export function McpPage() {
  return (
    <div className="mx-auto max-w-3xl px-5 py-6">
      <div className="flex items-center gap-2.5">
        <h1 className="font-display text-[19px] font-semibold text-ink">MCP server</h1>
        <span
          className="flex items-center gap-1 rounded-[3px] px-1.5 py-px font-mono text-[9.5px] tracking-wide text-faint"
          style={{ background: "color-mix(in srgb, var(--color-line) 60%, transparent)" }}
        >
          <Lock className="h-3 w-3" /> READ-ONLY
        </span>
      </div>
      <p className="mt-1 text-[13.5px] leading-relaxed text-mid">
        obstack serves an MCP endpoint, so Claude Code, Cursor or any MCP client can read your
        workspace: traces, logs, incidents, SLOs and the rest. It never writes, with one exception: a{" "}
        <code className="font-mono text-[12.5px]">setup</code> key can mint an ingest key for the app
        you are connecting.{" "}
        <Link href="/app/docs/mcp" className="underline decoration-line underline-offset-2 hover:text-ink">
          How it works
        </Link>
      </p>
      <DemoSignUp className="mt-4">
        This demo has no accounts, so it has no keys and no endpoint of its own. In your workspace
        this page shows the real address and your keys.
      </DemoSignUp>

      {/* endpoint */}
      <section className="mt-4 rounded-lg border border-line bg-surface" data-tour="mcp">
        <div className="border-b border-line px-4 py-2.5">
          <h2 className="font-mono text-[11px] uppercase tracking-widest text-faint">endpoint</h2>
        </div>
        <div className="space-y-3 px-4 py-3.5">
          <code className="block overflow-x-auto rounded-md border border-line bg-bg px-3 py-2 font-mono text-[12px] text-ink">
            {MCP_HOST_PLACEHOLDER_ENDPOINT}
          </code>
          <code className="block overflow-x-auto rounded-md border border-line bg-bg px-3 py-2 font-mono text-[12px] text-mid">
            Authorization: Bearer {MCP_API_KEY_PLACEHOLDER}
          </code>
          <p className="font-mono text-[10.5px] leading-relaxed text-faint">
            {MCP_RATE_LIMIT.max} calls per {MCP_RATE_LIMIT.windowMs / 1000} s per key · {MCP_NO_CALL_LOG_SENTENCE}
          </p>
        </div>
      </section>

      <McpSetupTabs endpoint={MCP_HOST_PLACEHOLDER_ENDPOINT}>
        <p className="mt-2 font-mono text-[10.5px] leading-relaxed text-faint">
          then, inside a repository: <code className="text-ink">{MCP_SETUP_COMMAND}</code> — the agent picks
          the target, applies the recipe, asks you to put a key in your env file and confirms the first
          trace arrived.
        </p>
      </McpSetupTabs>

      {/* what a connected agent does with it */}
      <section className="mt-4 rounded-lg border border-line bg-surface">
        <div className="border-b border-line px-4 py-2.5">
          <h2 className="font-mono text-[11px] uppercase tracking-widest text-faint">
            example · three calls to a root cause
          </h2>
        </div>
        <ol>
          {walkthrough.map((step) => (
            <li key={step.call} className="border-b border-line/50 px-4 py-2.5 last:border-0">
              <code className="block overflow-x-auto font-mono text-[11.5px] text-ink">{step.call}</code>
              <p className="mt-1 text-[12px] leading-relaxed text-mid">{step.answer}</p>
            </li>
          ))}
        </ol>
        <p className="border-t border-line px-4 py-2 font-mono text-[10px] leading-relaxed text-faint">
          an illustration on this demo&apos;s sample data, shortened · see{" "}
          <Link
            href={`/app/traces/${oomTrace.id}`}
            className="underline decoration-line underline-offset-2 hover:text-mid"
          >
            the same trace
          </Link>{" "}
          yourself
        </p>
      </section>

      <McpToolList tools={MCP_TOOLS} />
    </div>
  );
}
