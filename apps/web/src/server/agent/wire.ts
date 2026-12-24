import "server-only";
import { AGENT_CONTENT_TYPE, encodeAgentEvent, type AgentEvent } from "@/lib/agent-types";

/**
 * Events as the response body. It runs to the end by itself instead of waiting
 * to be read, because a reader who leaves must still find the turn stored.
 */
export function agentResponse(events: AsyncGenerator<AgentEvent>, onLeave: () => void = () => {}): Response {
  const encoder = new TextEncoder();
  let gone = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        for await (const event of events) if (!gone) controller.enqueue(encoder.encode(encodeAgentEvent(event)));
      } catch (error) {
        // No terminal event: the page reports a run that was cut off.
        console.error("[agent] run failed mid-stream:", error);
      }
      if (!gone) controller.close();
    },
    cancel() {
      gone = true;
      onLeave();
    },
  });
  return new Response(stream, { headers: { "content-type": AGENT_CONTENT_TYPE, "cache-control": "no-store" } });
}

export async function* oneAgentEvent(event: AgentEvent): AsyncGenerator<AgentEvent> {
  yield event;
}
