import { context, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
  type ReadableSpan,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { AddressInfo } from "node:net";

/**
 * Two things every unit suite in this package needs: somewhere for spans to
 * land, and a provider endpoint that answers deterministically.
 *
 * `node:test` runs each test FILE in its own process, so registering a global
 * tracer provider here is safe — the global state does not leak between files.
 */

/**
 * A real tracer provider exporting to memory, registered globally, with the
 * context manager a span needs to find its parent across an `await`. In an
 * application NodeSDK installs that context manager; a bare TracerProvider does
 * not, and without it every span comes out a root — which would quietly turn
 * the nesting assertions into assertions about nothing.
 */
export function captureSpans(...extraProcessors: SpanProcessor[]): {
  finishedSpans(): ReadableSpan[];
  shutdown(): Promise<void>;
} {
  const exporter = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [...extraProcessors, new SimpleSpanProcessor({ exporter })],
  });
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(provider);
  return {
    finishedSpans: () => exporter.getFinishedSpans(),
    shutdown: () => provider.shutdown(),
  };
}

/**
 * A deterministic stand-in for a model provider, served over real HTTP so the
 * REAL client library runs: it builds the request, serialises it, parses the
 * response and hands back its own response object. A hand-rolled stub in place
 * of the client would prove nothing about instrumenting the client (S2.0 L1).
 * No API key is involved anywhere — `baseURL` simply points here.
 *
 * `events` is the answer to a request that asks for a stream: server-sent
 * events, one per element, named after their `type` if they have one. Either of the two can be a
 * function that is given the request.
 */
export async function fakeProvider(
  body: unknown,
  events?: Events | ((asked: unknown) => Events),
): Promise<{
  baseURL: string;
  requests: unknown[];
  headers: IncomingMessage["headers"][];
  close(): Promise<void>;
}> {
  const requests: unknown[] = [];
  const headers: IncomingMessage["headers"][] = [];
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      try {
        requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        requests.push(undefined);
      }
      headers.push(request.headers);
      const asked = requests[requests.length - 1] as { stream?: unknown } | undefined;
      if (events && asked?.stream === true) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        const answer = typeof events === "function" ? events(asked) : events;
        response.end(answer.map((event) => `${event.type ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`).join(""));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(typeof body === "function" ? body(asked) : body));
    });
  });

  // Node's server hangs up on a connection that was idle for five seconds. Loading
  // a client blocks this process, server included, and on a slow machine for longer
  // than that, so the call after it would go out on a connection about to be closed.
  server.keepAliveTimeout = 0;
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    baseURL: `http://127.0.0.1:${port}`,
    requests,
    headers,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

type Events = ReadonlyArray<{ type?: string; [more: string]: unknown }>;

/**
 * The spans ingest counts as model calls, whichever library made them: anything
 * with a `gen_ai.*` attribute except the few that are stamped on other spans too,
 * and except a span that says it is an agent's run or a tool
 * (services/ingest/internal/mapping/mapping.go, "Layer classification"). A test
 * that looked at obstack's own spans only could not see a call counted twice.
 */
export function modelCalls(spans: readonly ReadableSpan[]): ReadableSpan[] {
  const elsewhere = /^gen_ai\.(provider\.name|conversation\.id|agent\..*|tool\..*)$/;
  const isNoCall = /^(invoke_agent|execute_tool)$/;
  return spans.filter(
    ({ attributes }) =>
      !isNoCall.test(String(attributes["gen_ai.operation.name"])) &&
      Object.keys(attributes).some((name) => name.startsWith("gen_ai.") && !elsewhere.test(name)),
  );
}
