import type { AgentEvent, AgentPanel, AgentProposal, AgentStep, AgentThread, AgentThreadSummary, AgentTurn } from "@/lib/agent-types";
import { tracePanel } from "@/lib/agent-panels";
import type { Trace } from "@/lib/types";
import { timeseries } from "./metrics";
import { pods } from "./infra";
import { modelCosts } from "./economics";
import { oomTrace, rateTrace, slowTrace } from "./stories";

/**
 * The demo's agent. Every answer is written by hand against the demo company's
 * own traces, and the page says so: no model runs here, and a question outside
 * this list is told that rather than given somebody else's answer.
 */

interface Script {
  question: string;
  /** Words that pick this script for a question typed freely. */
  match: RegExp;
  steps: Omit<AgentStep, "id" | "state">[];
  panels: AgentPanel[];
  answer: string;
  proposal?: AgentProposal;
  /** About Linear, which only an obstack with Horus has. */
  tickets?: true;
}

const logsPanel = (trace: Trace, title: string): AgentPanel => ({
  key: `logs:${trace.id}`,
  title,
  href: `/app/traces/${trace.id}`,
  kind: "logs",
  total: trace.logs.length,
  rows: trace.logs.map((log) => ({
    ts: Date.parse(trace.startedAt) + log.atMs,
    severity: log.severity,
    body: log.body,
    pod: log.pod,
    ...(log.traceId ? { traceId: log.traceId } : {}),
  })),
});

const errorRate = (): AgentPanel => ({
  key: "metric:error-rate",
  title: "Failed requests, percent",
  href: "/app",
  kind: "metric",
  series: [
    {
      name: "failed requests",
      points: timeseries().map((point) => ({ t: point.t, v: Math.round((point.errors / point.requests) * 1000) / 10 })),
    },
  ],
});

const restarted = pods.filter((pod) => (pod.restarts ?? 0) > 0);
const mib = (bytes: number | null) => Math.round((bytes ?? 0) / 1024 ** 2);

const scripts: Script[] = [
  {
    question: "Why did the error rate spike at 13:05?",
    match: /spike|13:05|error rate|429|rate.?limit|bulk|fail/i,
    steps: [
      { label: "Charted a metric", detail: "failed requests, last 6 hours", layer: "api" },
      { label: "Searched traces", detail: "failed, POST /v1/tickets/bulk", layer: "api" },
      { label: "Opened a trace", detail: rateTrace.id, layer: "agent" },
      { label: "Searched logs", detail: "agent-worker, 13:04 to 13:06", layer: "infra" },
    ],
    panels: [errorRate(), tracePanel(rateTrace), logsPanel(rateTrace, "Logs around 13:05")],
    answer: [
      `**Bulk ticket imports are failing** because retries pile onto a rate limit. In [this run](/app/traces/${rateTrace.id}) \`classify_intent\` was refused with a 429 five times in a row, and the backoff between tries used up the gateway's whole 10 seconds.`,
      "What the evidence shows:\n- The batch import started 8 seconds earlier with 1,800 tickets from `zendesk-migration`.\n- The queue went from under 10 to 214, and 84% of requests in flight were retries.\n- The provider answered with `Retry-After: 21s`, and the worker ignored it.",
      "Fix it in this order:\n- Honour `Retry-After` on a 429 and stop after two tries.\n- Give batch imports their own, lower rate so they cannot crowd out live tickets.",
    ].join("\n\n"),
    proposal: {
      id: "demo-proposal",
      status: "pending",
      resultId: null,
      kind: "incident",
      input: {
        title: "Bulk ticket imports fail on provider rate limits",
        severity: "critical",
        summary: "classify_intent is refused with a 429 on every try, and the retries use up the 10 second gateway deadline.",
        impact: "",
        startedAt: "2026-08-09T13:05:17.000Z",
      },
    },
  },
  {
    question: "Which pod keeps restarting?",
    match: /pod|restart|oom|memory|crash|kill/i,
    steps: [
      { label: "Read the infrastructure", detail: "pods, last 24 hours", layer: "infra" },
      { label: "Opened a trace", detail: oomTrace.id, layer: "agent" },
      { label: "Searched logs", detail: "agent-worker-7d9fb-kx2rq", layer: "infra" },
    ],
    panels: [
      {
        key: "table:pods",
        title: "Pods that restarted",
        href: "/app/infra",
        kind: "table",
        total: restarted.length,
        columns: ["Pod", "Restarts", "Memory"],
        rows: restarted.map((pod) => {
          const [used, limit] = [mib(pod.memWorkingSetBytes), mib(pod.memLimitBytes)];
          return { cells: [pod.name, String(pod.restarts), `${used} of ${limit} MiB`], bad: used / limit > 0.9 };
        }),
      },
      tracePanel(oomTrace),
      logsPanel(oomTrace, "Logs from the pod"),
    ],
    answer: [
      `\`agent-worker-7d9fb-kx2rq\` has restarted **3 times today**. It runs out of memory while streaming a reply: it was at 498 of 512 MiB when Kubernetes killed it, and [this customer's reply](/app/traces/${oomTrace.id}) was cut off with a 502.`,
      "The other two workers sit near 350 MiB, so one long stream is enough to tip this one over.",
      "Raise the limit to stop the restarts today, then stop holding the whole completion in memory:\n```yaml\nresources:\n  limits:\n    memory: 768Mi\n```",
    ].join("\n\n"),
  },
  {
    question: "Why are some replies low quality since 12:55?",
    match: /quality|reply|replies|context|kb|knowledge|slow/i,
    steps: [
      { label: "Searched traces", detail: "slower than 5 seconds, since 12:55", layer: "api" },
      { label: "Opened a trace", detail: slowTrace.id, layer: "agent" },
      { label: "Searched logs", detail: "kb-service", layer: "tool" },
    ],
    panels: [tracePanel(slowTrace), logsPanel(slowTrace, "Logs from the knowledge base")],
    answer: [
      `**These replies were written without the knowledge base.** In [this run](/app/traces/${slowTrace.id}) \`search_kb\` timed out three times, 5 seconds each, and the agent carried on without any articles. Its own review scored the reply 0.41, under the 0.70 it needs.`,
      "The knowledge base had just started reindexing 48,211 documents, and searches queued behind it. The request still returned 200, so nothing alerted.",
      "Two changes would catch this:\n- Let `search_kb` fail at once while a reindex is running, instead of waiting 15 seconds.\n- Add an alert on low review confidence.",
    ].join("\n\n"),
  },
  {
    question: "Do our newest errors have a ticket in Linear?",
    // Not "ticket": the sample company answers support tickets, and a question about those is another one.
    match: /\blinear\b/i,
    tickets: true,
    steps: [
      { label: "Read recurring errors", detail: "last 24 hours", layer: "tool" },
      { label: "Searched tickets in Linear", detail: 'matching "search_kb timeout"', layer: "tool" },
      { label: "Searched tickets in Linear", detail: 'matching "OOMKilled agent-worker"', layer: "tool" },
      { label: "Opened a trace", detail: oomTrace.id, layer: "agent" },
    ],
    panels: [
      {
        key: "tickets:search_kb timeout",
        title: "Tickets in Linear, Engineering",
        href: null,
        kind: "table",
        total: 1,
        columns: ["Ticket", "Title", "Status", "Updated, UTC"],
        rows: [{ cells: ["ENG-118", "search_kb: timeout after 5000ms", "In Progress", "2026-08-09 13:36"] }],
      },
      tracePanel(oomTrace),
    ],
    answer: [
      "**One does and one does not.** The `search_kb` timeouts have ENG-118, which is in progress. Nobody has written one for `agent-worker` running out of memory.",
      `It was killed 3 times since 12:31, and each time a customer's reply was cut off, as in [this run](/app/traces/${oomTrace.id}). I wrote a ticket for it. You can read it below, and it is made when you press the button.`,
    ].join("\n\n"),
    proposal: {
      id: "demo-ticket",
      status: "pending",
      resultId: null,
      kind: "linear_ticket",
      input: {
        title: "agent-worker runs out of memory while it streams a reply",
        description: [
          "`agent-worker` was killed 3 times between 12:31 and 13:22 UTC for going over its limit of 512 MiB. Each time the reply to a customer was cut off and the request ended in a 502.",
          `Evidence: [the run at 13:22](/app/traces/${oomTrace.id}). The pod was at 498 MiB just before it was killed.`,
          "After the fix, check that the pod does not restart for a day and that long replies arrive whole.",
        ].join("\n\n"),
      },
      team: { id: "team-engineering", key: "ENG", name: "Engineering" },
      app: null,
    },
  },
  {
    question: "What is driving our LLM cost?",
    match: /cost|spend|token|expensive|money|bill/i,
    steps: [{ label: "Read LLM costs", detail: "by model, last 30 days", layer: "llm" }],
    panels: [
      {
        key: "table:costs",
        title: "LLM cost by model, 30 days",
        href: "/app/costs",
        kind: "table",
        total: modelCosts.length,
        columns: ["Model", "Cost", "Share"],
        rows: modelCosts.map((row) => ({ cells: [row.model, `$${row.costMo.toLocaleString("en-US")}`, `${row.sharePct}%`] })),
      },
    ],
    answer: [
      "`claude-sonnet-5` is **61% of the bill**, $1,362 in the last 30 days, and most of that is `draft_reply`.",
      "The easiest saving is `classify_intent`: 8.1% of its calls still reach the bigger model through the bulk path, and moving them saves about $96 a month. See [costs](/app/costs) for the split by model and service.",
    ].join("\n\n"),
  },
];

export const demoSuggestions = (tickets: boolean): string[] => scripts.filter((script) => tickets || !script.tickets).map((script) => script.question);

const NOT_SCRIPTED = "This is the demo, so the agent only has written answers to the questions it suggests. In your own workspace it reads your data and answers anything you ask about it.";

const steps = (script: Script): AgentStep[] => script.steps.map((step, i) => ({ ...step, id: `${script.question}:${i}`, state: "done" }));

const finished = (script: Script, question: string, createdAt: string): AgentTurn => ({
  id: `demo:${script.question}`,
  question,
  outcome: "answered",
  answer: script.answer,
  steps: steps(script),
  panels: script.panels,
  proposals: script.proposal ? [script.proposal] : [],
  createdAt,
});

const threads: AgentThread[] = [
  {
    /** The demo bell links here (`mock/inbox.ts`). */
    id: "demo-error-rate",
    title: "Error rate 14.2% on POST /v1/tickets/bulk",
    fromAlert: true,
    severity: "critical",
    outcome: "answered",
    updatedAt: "2026-08-09T13:07:00.000Z",
    turns: [
      finished(
        scripts[0],
        "Alert: Error rate 14.2% on POST /v1/tickets/bulk\nDetail: 41 failed requests in 20 minutes, over the 5% limit\nSeverity: critical\nFired at: 2026-08-09T13:06:00.000Z",
        "2026-08-09T13:06:00.000Z",
      ),
    ],
  },
  {
    id: "demo-low-quality",
    title: scripts[2].question,
    fromAlert: false,
    severity: null,
    outcome: "answered",
    updatedAt: "2026-08-09T13:20:00.000Z",
    turns: [finished(scripts[2], scripts[2].question, "2026-08-09T13:19:00.000Z")],
  },
];

export const demoThreads: AgentThreadSummary[] = threads;
export const demoThread = (id: string): AgentThread | null => threads.find((thread) => thread.id === id) ?? null;

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });

/** Plays a script back through the same events a real answer arrives in. */
export async function* askDemo(question: string, signal: AbortSignal): AsyncGenerator<AgentEvent> {
  const script = scripts.find((s) => s.question === question) ?? scripts.find((s) => s.match.test(question));
  const quick = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!script) {
    await pause(400, signal);
    yield { type: "done", outcome: "answered", answer: NOT_SCRIPTED, runsLeft: null };
    return;
  }
  const reads = steps(script);
  for (const [i, step] of reads.entries()) {
    yield { type: "step", step: { ...step, state: "running" } };
    await pause(quick ? 150 : 750, signal);
    if (signal.aborted) return;
    yield { type: "step", step };
    // The panels arrive with the last reads, one each, as they do for a real answer.
    const panel = script.panels[i - (reads.length - script.panels.length)];
    if (panel) yield { type: "panel", panel };
  }
  await pause(quick ? 0 : 350, signal);
  if (!quick)
    for (let at = 0; at < script.answer.length && !signal.aborted; at += 9) {
      yield { type: "delta", text: script.answer.slice(at, at + 9) };
      await pause(16, signal);
    }
  if (signal.aborted) return;
  if (script.proposal) yield { type: "proposal", proposal: script.proposal };
  yield { type: "done", outcome: "answered", answer: script.answer, runsLeft: null };
}
