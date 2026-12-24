import { context, INVALID_SPAN_CONTEXT, trace, type Tracer, type TracerProvider } from "@opentelemetry/api";
import { swallowed } from "../fail-open";
import { isModelCall } from "./llm-span";

/**
 * Keeps Anthropic's SDK from recording a call that obstack records.
 *
 * That SDK creates OpenTelemetry spans of its own (since 0.134.0) as soon as the
 * application has a tracer provider. Beside obstack's span for the same call they
 * are a second model call, with the same tokens and the same cost.
 *
 * Turning them off altogether would fix that and lose others: the calls that obstack
 * does not record and Anthropic does, such as those of the beta API. So only the
 * duplicate goes.
 * While obstack's span for a call is open, Anthropic's tracer hands out that same
 * span instead of a new one. Trace headers still go out and the HTTP span still
 * nests, both under the one span there is.
 *
 * This works on the tracer provider, not on the client or the environment, so it
 * also covers a client that was given options of its own.
 */

/** The scope Anthropic documents for its spans, "com.anthropic.sdk.<language>",
 *  with the platform after it on the clients for other clouds. */
const SCOPE = "com.anthropic.sdk.";

const patched = new WeakSet<TracerProvider>();

export function yieldToObstack(provider: TracerProvider): void {
  try {
    if (patched.has(provider)) return;
    patched.add(provider);
    const getTracer = provider.getTracer;
    provider.getTracer = function (this: TracerProvider, ...args) {
      const tracer = getTracer.apply(this, args);
      return typeof args[0] === "string" && args[0].startsWith(SCOPE) ? yielding(tracer) : tracer;
    };
  } catch (error) {
    swallowed("keeping Anthropic's own spans apart", error);
  }
}

let helperStarts = false;

/**
 * Starts `messages.stream()`. It opens Anthropic's span first and calls `create()`
 * then, where obstack's begins, all before it returns. Without the first one,
 * `create()` asks for a span itself, under obstack's.
 */
export function withoutSpanOfHelper<T>(start: () => T): T {
  helperStarts = true;
  try {
    return start();
  } finally {
    helperStarts = false;
  }
}

function yielding(tracer: Tracer): Tracer {
  return {
    startSpan(name, options, parent = context.active()) {
      const current = trace.getSpan(parent);
      // Not the span itself: Anthropic sets attributes on what it gets and ends
      // it, and this one is still obstack's.
      if (current && isModelCall(current)) return trace.wrapSpanContext(current.spanContext());
      if (helperStarts) return trace.wrapSpanContext(INVALID_SPAN_CONTEXT);
      return tracer.startSpan(name, options, parent);
    },
    startActiveSpan(...args: unknown[]) {
      return Reflect.apply(tracer.startActiveSpan, tracer, args);
    },
  };
}
