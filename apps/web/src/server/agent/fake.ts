import "server-only";
import type { AgentModel, ModelBlock, ModelMessage, ModelReply } from "./model";

/**
 * A scripted stand-in, for tests and for running the product without a key. It
 * walks the real loop and the real tools, so what it shows is this workspace's
 * own data, and every answer opens by saying that no AI model wrote it.
 */
export const SCRIPTED_NOTICE = "This is a scripted test answer. No AI model read your data.";

const text = (message: ModelMessage | undefined): string =>
  (message?.content ?? []).map((block) => (block.type === "text" ? block.text : block.type === "tool_result" ? block.content : "")).join("\n");

const call = (n: number, name: string, input: Record<string, unknown>): ModelBlock => ({ type: "tool_use", id: `fake_${n}_${name}`, name, input });

const DAY = 24 * 60 * 60 * 1000;

function script(messages: ModelMessage[]): ModelBlock[] {
  // This turn starts at the last thing a person wrote, which is the last user message with no tool result in it.
  const start = messages.findLastIndex((m) => m.role === "user" && !m.content.some((b) => b.type === "tool_result"));
  const question = text(messages[start]);
  const results = messages.slice(start + 1).filter((m) => m.role === "user").map(text);
  const n = messages.length;
  const named = /\b[0-9a-f]{32}\b/.exec(question)?.[0];

  if (results.length === 0) {
    const reads = named ? [call(n, "get_trace", { id: named })] : [call(n, "query_traces", { status: "error", rangeMs: DAY })];
    if (/chart|metric|graph/i.test(question)) reads.push(call(n, "list_metrics", {}));
    if (/alert just fired/i.test(question)) reads.push(call(n, "list_changes", { limit: 20 }));
    return reads;
  }
  if (results.length === 1) {
    const reads: ModelBlock[] = [];
    const failed = /"id":"([0-9a-f]{32})"/.exec(results[0])?.[1];
    if (failed) reads.push(call(n, "get_trace", { id: failed }));
    const metric = /"name":"([^"]+)","type":"(gauge|sum|histogram)"/.exec(results[0]);
    if (metric) reads.push(call(n, "get_metric_series", { metric: metric[1], type: metric[2], range: "24h", agg: metric[2] === "histogram" ? "p95" : metric[2] === "sum" ? "sum" : "avg" }));
    if (reads.length > 0) return reads;
  }

  const all = results.join("\n");
  const trace = /^trace ([0-9a-f]+): (.+) on (\S+)$/m.exec(all);
  const broke = /^ {2,}\S+ \[(\w+)\] (\S+) .* error(?: \([^)]*\))* "([^"]*)"/m.exec(all);
  const proposed = /^Proposed\./m.test(all);
  if (trace && !proposed && /alert just fired|open an incident/i.test(question)) {
    const startedAt = /started (\S+Z)/.exec(all)?.[1] ?? "";
    return [call(n, "propose_incident", { title: `Failed runs on ${trace[3]}`, severity: "warning", summary: `The newest failed run is ${trace[1]}.`, impact: "", startedAt })];
  }
  if (!trace) return [{ type: "text", text: `${SCRIPTED_NOTICE}\n\nNo failed run was found in the last 24 hours.` }];
  return [
    {
      type: "text",
      text: [
        SCRIPTED_NOTICE,
        `The newest failed run is [${trace[2]}](/app/traces/${trace[1]}) on \`${trace[3]}\`.`,
        broke ? `- It broke in the **${broke[1]}** layer, at \`${broke[2]}\`.\n- The error it recorded: \`${broke[3].replaceAll("`", "'")}\`` : "No span on it recorded an error message.",
        "A link to a run that was never read, like [this one](/app/traces/00000000000000000000000000000000), is removed before you see it.",
      ].join("\n\n"),
    },
  ];
}

export const fakeAgent: AgentModel = {
  mode: "fake",
  available: () => true,
  async *respond({ messages, signal }): AsyncGenerator<string, ModelReply> {
    const content = script(messages);
    for (const block of content) {
      if (block.type !== "text") continue;
      for (const word of String(block.text).split(/(?<=\s)/)) {
        signal.throwIfAborted();
        yield word;
        await new Promise((resolve) => setTimeout(resolve, 12));
      }
    }
    return { stopReason: content.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn", content };
  },
};
