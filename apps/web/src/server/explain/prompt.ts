import "server-only";
import { shownRows, spanTree, type ShownRow } from "@/lib/span-tree";
import type { Trace } from "@/lib/types";
import type { ExplainPrompt } from "./types";
import { EVIDENCE_SEPARATOR, LABELS, NO_REFERENCE } from "./validate";

/**
 * What the model is given: this trace's spans and its correlated logs, and
 * nothing else. The trace arrives from `queryTrace` through the scoped
 * ClickHouse facade (D113), so the tenancy question is already answered before
 * this file sees anything.
 *
 * TWO things are deliberately withheld from the provider:
 *
 *  - `llm.prompt` and `llm.completion` — the customer's own model traffic. The
 *    shape of an LLM span (model, tokens, cost, finish reason) is what a root
 *    cause is read from; the contents are the customer's data and sending them
 *    to a third party is not something an Explain click consented to.
 *  - anything that is not on the trace. No workspace name, no account, no
 *    other trace — a summary is about the thing the user opened.
 *
 * The caps below exist because a 4,000-span trace is a bill, not an input. They
 * are stated in the prompt when they bite, so the model's answer can say it saw
 * a slice rather than quietly summarising one. A failed span and the spans above
 * it are the last to go (`shownRows`): they are what the question is about.
 */

const MAX_SPANS = 200;
const MAX_LOGS = 60;
const MAX_LOG_BODY = 300;

const SYSTEM = [
  "You are reading one distributed trace from an observability tool and explaining why it failed, for the engineer who owns the service.",
  "Ground every claim in the spans and logs below. If the trace does not show why something failed, say that it does not — a stated gap is useful, an invented cause is not.",
  "Cite evidence only by the exact span or log id given to you. Never invent an id; write '-' when a line has no id behind it.",
  "",
  "Answer as labelled lines, one line each, no markdown, no preamble:",
  `${LABELS.headline}: one sentence naming what failed`,
  `${LABELS.where}: the layer and service the failure happened in`,
  `${LABELS.cause}: what actually went wrong, in a few sentences`,
  `${LABELS.evidence}: <span or log id, or ${NO_REFERENCE}> ${EVIDENCE_SEPARATOR} short label ${EVIDENCE_SEPARATOR} what it shows`,
  `${LABELS.suggestion}: what to do next`,
  "",
  `Two to five ${LABELS.evidence} lines. Every other label appears exactly once.`,
].join("\n");

export function buildExplainPrompt(trace: Trace): ExplainPrompt {
  return { system: SYSTEM, user: describeTrace(trace) };
}

/** Microseconds are as fine as anyone reads; the store keeps nanoseconds. */
const ms = (value: number): string => `${Math.round(value * 1000) / 1000}ms`;

/** The words of a span are a sender's. On one line, they cannot pass for another span. */
const oneLine = (text: string): string => text.replace(/\s*[\r\n]+\s*/g, " ");

/** What the reader knows as this request: its method, unless the name says it, and its name. */
const requestName = ({ method, rootName }: Trace): string =>
  method === "—" || rootName.toUpperCase().split(/\s+/).includes(method.toUpperCase()) ? rootName : `${method} ${rootName}`;

/** Deeper than this a span says how deep it is: a long chain would be mostly spaces. */
const MAX_INDENT = 20;

/** Said about a span that names a parent and still is at the top. Not that parent's id: it is nothing to cite. */
const TOP = { orphan: " (parent not received)", loop: " (its parents form a loop)" };

/** One span as a line, as deep as it is in the trace. `cut` shortens each of the sender's texts. */
function describeSpan({ span, depth, top, hidden }: ShownRow, cut: (text: string) => string): string {
  const attrs = Object.entries(span.attrs)
    .map(([key, value]) => `${key}=${cut(String(value))}`)
    .join(" ");
  const llm = span.llm
    ? ` llm=${span.llm.model} in=${span.llm.inputTokens ?? "not reported"} out=${span.llm.outputTokens ?? "not reported"}` +
      (span.llm.finishReason ? ` finish=${span.llm.finishReason}` : "")
    : "";
  return (
    "  ".repeat(Math.min(depth, MAX_INDENT) + 1) +
    oneLine(
      `${span.id} [${span.layer}] ${span.service}/${span.name} +${ms(span.startMs)} ${ms(span.durationMs)} ${span.status}` +
        `${depth > MAX_INDENT ? ` (depth ${depth})` : ""}${top ? TOP[top] : ""}${hidden ? ` (${hidden} under it not shown)` : ""}` +
        `${span.statusMessage ? ` "${cut(span.statusMessage)}"` : ""}${span.pod ? ` pod=${span.pod}` : ""}` +
        `${llm}${attrs ? ` ${attrs}` : ""}`,
    )
  );
}

/**
 * One trace as text, under the caps and the two withholdings above. Exported
 * because the agent reads traces too, and "what a provider may be told about a
 * trace" must have one answer.
 *
 * `maxChars` is for a reader with a limit of its own. Cutting the end off the
 * text would lose failed spans and logs without a word, so long values are cut
 * first and then spans are left out, which the text says.
 */
export function describeTrace(trace: Trace, maxChars = Infinity): string {
  let text = describe(trace, MAX_SPANS, (value) => value);
  for (let spans = MAX_SPANS; text.length > maxChars && spans > 0; spans = Math.floor(spans * 0.75)) {
    text = describe(trace, spans, (value) => (value.length > MAX_LOG_BODY ? `${value.slice(0, MAX_LOG_BODY)}…` : value));
  }
  return text;
}

function describe(trace: Trace, maxSpans: number, cut: (text: string) => string): string {
  const spans = shownRows(spanTree(trace.spans), maxSpans);
  const logs = trace.logs.slice(0, MAX_LOGS);
  const failed = (of: readonly { span: { status: string } }[]) => of.filter(({ span }) => span.status === "error").length;
  const failedLeftOut = trace.spans.filter((span) => span.status === "error").length - failed(spans);
  const lines = [
    `trace ${trace.id}: ${requestName(trace)} on ${trace.service}`,
    `status ${trace.status}, ${ms(trace.durationMs)}, ${trace.spanCount} spans, started ${trace.startedAt}`,
    "",
    `spans (${spans.length}${spans.length < trace.spans.length ? ` of ${trace.spans.length}, truncated, ${failedLeftOut || "no"} failed left out` : ""})` +
      ", each indented under its parent, +start and duration:",
    ...spans.map((row) => describeSpan(row, cut)),
  ];
  lines.push("", `logs (${logs.length}${logs.length < trace.logs.length ? ` of ${trace.logs.length}, truncated` : ""}):`);
  for (const log of logs) {
    lines.push(
      `  ${log.id} +${ms(log.atMs)} ${log.severity} ${log.pod}/${log.container}: ${log.body.slice(0, MAX_LOG_BODY)}`,
    );
  }
  if (trace.k8sEvents?.length) {
    lines.push("", "cluster events:");
    for (const event of trace.k8sEvents) {
      lines.push(`  +${ms(event.atMs)} ${event.severity} ${event.kind} ${event.pod}: ${event.label}`);
    }
  }
  return lines.join("\n");
}
