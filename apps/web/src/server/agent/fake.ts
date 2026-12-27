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

const say = (...parts: string[]): ModelBlock[] => [{ type: "text", text: [SCRIPTED_NOTICE, ...parts].join("\n\n") }];

/**
 * "Is there a ticket for ...?", "make a ticket for ..." and "what does ENG-12 say?". Null for every
 * other question. It looks before it suggests, as the real one is told to.
 */
function aboutTickets(question: string, results: string[], n: number): ModelBlock[] | null {
  const number = /\b[A-Z]{2,6}-\d+\b/.exec(question)?.[0];
  const about = /\bticket\b(?: (?:for|about))?:?\s*([^?]*)/i.exec(question)?.[1].trim();
  if (about === undefined && !number) return null;
  const isWanted = !number && /\b(?:make|create|suggest)\b/i.test(question);
  const subject = about || "failed runs";
  if (results.length === 0) {
    if (number) return [call(n, "get_linear_ticket", { ticket: number })];
    return [call(n, "search_linear_tickets", { query: subject }), ...(isWanted ? [call(n, "query_traces", { status: "error", rangeMs: DAY })] : [])];
  }

  const [answer] = results[0].split("\n");
  // Not connected, no team, not found: the sentence says what to do.
  if (!answer.startsWith("{")) return say(answer);
  const found = JSON.parse(answer) as { team: string; description?: string; tickets?: ScriptTicket[] } & Partial<ScriptTicket>;
  const line = ({ ticket, title, status, url }: ScriptTicket) => `[${ticket}](${url}): ${title}. Its status is **${status}**.`;
  if (number) return say(line(found as ScriptTicket), found.description ?? "");
  const tickets = found.tickets ?? [];
  const same = tickets.find(({ title }) => title.toLowerCase() === subject.toLowerCase());
  if (!isWanted || same) {
    return tickets.length === 0
      ? say(`No ticket of the team ${found.team} is about that. Ask me to make one and I will suggest it.`)
      : say(`${same ? "There is one already." : "These tickets are about it:"}`, (same ? [same] : tickets).map((one) => `- ${line(one)}`).join("\n"));
  }
  if (results.length > 1) return say(results[1].startsWith("Proposed.") ? "I suggested a ticket. Read the card and press the button if it is right." : results[1]);

  const run = /"id":"([0-9a-f]{32})"/.exec(results[0])?.[1];
  const description = [
    `**What is wrong:** ${subject}.`,
    run ? `**Evidence:** the newest failed run in the last 24 hours is [this one](/app/traces/${run}). All of them are on [Traces](/app/traces?status=error).` : "**Evidence:** no failed run was found in the last 24 hours.",
    "**Not known yet:**\n- whether it began with a release\n- how many people it touches",
    "**To check after the fix:**\n- the same request ends without an error\n- the errors of this service stop on [Issues](/app/issues)",
    "```\nSELECT count(*) FROM orders WHERE state = 'stuck'\n```",
    "This text was written by a script to show the card. No AI model wrote it.",
  ].join("\n\n");
  return [call(n, "propose_linear_ticket", { title: subject[0].toUpperCase() + subject.slice(1, 200), description })];
}
interface ScriptTicket {
  ticket: string;
  title: string;
  status: string;
  url: string;
}

function script(messages: ModelMessage[]): ModelBlock[] {
  // This turn starts at the last thing a person wrote, which is the last user message with no tool result in it.
  const start = messages.findLastIndex((m) => m.role === "user" && !m.content.some((b) => b.type === "tool_result"));
  const question = text(messages[start]);
  const results = messages.slice(start + 1).filter((m) => m.role === "user").map(text);
  const n = messages.length;
  const named = /\b[0-9a-f]{32}\b/.exec(question)?.[0];
  // The first line of a question is the time.
  const tickets = aboutTickets(question.replace(/^The time is .*\s*/, ""), results, n);
  if (tickets) return tickets;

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
