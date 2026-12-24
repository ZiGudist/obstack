import { context, trace, type Tracer, type TracerProvider } from "@opentelemetry/api";
import { swallowed } from "../fail-open";
import { asRecord, isModelCall } from "./llm-span";

/**
 * Keeps Anthropic's SDK from recording a call that obstack records.
 *
 * That SDK creates OpenTelemetry spans of its own (since 0.134.0) as soon as the
 * application has a tracer provider. Beside obstack's span for the same call they
 * are a second model call, with the same tokens and the same cost.
 *
 * Turning them off altogether would fix that and lose others: what obstack does not
 * record and Anthropic does, such as the tools that the tool runner calls. So only the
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

/** Whether the environment turns Anthropic's spans on by name. They are on by default. */
export function anthropicsSpansAreChosen(): boolean {
  return process.env.ANTHROPIC_OPEN_TELEMETRY?.trim().toLowerCase() === "true";
}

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

/**
 * The arguments of a `create()` that obstack records, without a span in the options.
 *
 * `stream()`, and the tool runner in some versions, open Anthropic's span first and
 * hand it to `create()`. Without it `create()` asks for one itself, under obstack's.
 * Nobody ends the one they opened then, and a span that does not end goes nowhere.
 */
export function yieldToObstacksCall(args: unknown[]): unknown[] {
  const [body, options, ...rest] = args;
  return asRecord(options)?.__span ? [body, { ...asRecord(options), __span: undefined }, ...rest] : args;
}

function yielding(tracer: Tracer): Tracer {
  return {
    startSpan(name, options, parent = context.active()) {
      const current = trace.getSpan(parent);
      // Not the span itself: Anthropic sets attributes on what it gets and ends
      // it, and this one is still obstack's.
      if (current && isModelCall(current)) return trace.wrapSpanContext(current.spanContext());
      return tracer.startSpan(name, options, parent);
    },
    startActiveSpan(...args: unknown[]) {
      return Reflect.apply(tracer.startActiveSpan, tracer, args);
    },
  };
}
