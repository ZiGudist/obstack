import { SpanStatusCode, diag, type Span } from "@opentelemetry/api";

/**
 * The one rule this SDK will not bend (D83, PRD §9): observability is never
 * allowed to break the thing it observes. Every place obstack-js could throw
 * into application code routes through here instead — the caller then does the
 * un-instrumented thing (call the function directly, skip the attribute, return
 * the value it already has).
 *
 * `diag` rather than `console`: these are per-call sites, and a broken
 * dependency would turn a warning into a log flood the app cannot silence.
 * Apps that want to see them register a diag logger, which is the standard OTel
 * knob. `init()` is the exception and warns on the console directly — it fires
 * at most once per process, and a silently disabled SDK is worse than noise.
 */
export function swallowed(what: string, error: unknown): void {
  diag.warn(`obstack: ${what} failed and was ignored (telemetry only)`, error);
}

const REFUSED = '" is an invalid header value';

/** `fetch` quotes a header it refuses, and that can be a key that was saved with a line break in it. */
export function withoutHeader(text: string): string {
  const quoted = text.indexOf('"');
  const end = text.lastIndexOf(REFUSED);
  return quoted >= 0 && quoted < end ? `${text.slice(0, quoted)}"(hidden by obstack)${text.slice(end)}` : text;
}

/**
 * An application exception is evidence, not noise: it is recorded on the span
 * and sets the status to ERROR. It is never swallowed — the caller re-throws it
 * untouched. Only the recording itself can fail here, and that is ignored.
 */
export function recordFailure(span: Span, error: unknown): void {
  try {
    const message = error instanceof Error ? error.message : String(error);
    const shown = withoutHeader(message);
    if (!(error instanceof Error)) span.recordException(shown);
    else if (shown === message) span.recordException(error);
    else span.recordException({ name: error.name, message: shown, stack: error.stack && withoutHeader(error.stack) });
    span.setStatus({ code: SpanStatusCode.ERROR, message: shown });
  } catch (failure) {
    swallowed("recording an exception on a span", failure);
  }
}

/** Ends a span, now or at a time of `performance.now()`, or gives up on it. Either way
 *  the caller's value survives. */
export function endSpan(span: Span, at?: number): void {
  try {
    span.end(at);
  } catch (error) {
    swallowed("ending a span", error);
  }
}
