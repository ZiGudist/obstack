"""Keeps Anthropic's SDK from recording a call that obstack records.

That SDK creates OpenTelemetry spans of its own (since 1.14.0) as soon as the
application has a tracer provider. Beside obstack's span for the same call they
are a second model call, with the same tokens and the same cost.

Turning them off altogether would fix that and lose others: what obstack does not
record and Anthropic does, such as an answer the application reads itself, or the
tools that the tool runner calls. So only the duplicate goes.
While obstack's span for a call is open, Anthropic's tracer is handed that same
span instead of a new one. Trace headers still go out and anything started inside
the call still nests, both under the one span there is.

This works on the tracer provider, not on the client or the environment, so it
also covers a client that was built earlier or was given options of its own.
"""

from __future__ import annotations

from typing import Any

from opentelemetry import trace
from opentelemetry.instrumentation.utils import unwrap
from opentelemetry.trace import NonRecordingSpan, Span, SpanKind
from wrapt import ObjectProxy, wrap_function_wrapper

from .._span import TRACER_NAME

# The scope Anthropic documents for its spans, "com.anthropic.sdk.<language>",
# with the platform after it on the clients for other clouds.
_SCOPE = "com.anthropic.sdk."


def yield_to_obstack(tracer_provider: Any) -> None:
    """Make Anthropic's tracers from this provider step aside where they repeat."""
    wrap_function_wrapper(tracer_provider, "get_tracer", _get_tracer)


def restore(tracer_provider: Any) -> None:
    unwrap(tracer_provider, "get_tracer")


def _get_tracer(wrapped, instance, args, kwargs):  # noqa: ANN001 — wrapt's shape
    tracer = wrapped(*args, **kwargs)
    scope = args[0] if args else kwargs.get("instrumenting_module_name")
    if isinstance(scope, str) and scope.startswith(_SCOPE):
        return _YieldingTracer(tracer)
    return tracer


class _YieldingTracer(ObjectProxy):
    """The tracer itself, except directly under an obstack model call.

    A proxy and not a subclass, so that whatever else OpenTelemetry gives a tracer,
    now or later, is there too.
    """

    def start_span(self, name: Any, context: Any = None, *args: Any, **kwargs: Any) -> Span:
        current = trace.get_current_span(context)
        if _is_model_call(current):
            # Not the span itself: Anthropic sets attributes on what it gets and
            # ends it, and this one is still obstack's.
            return NonRecordingSpan(current.get_span_context())
        return self.__wrapped__.start_span(name, context, *args, **kwargs)


def _is_model_call(span: Span) -> bool:
    """Whether `span` is one obstack opened around a provider call.

    Those are its only CLIENT spans; the decorators' are INTERNAL, and a call made
    inside an agent step has to keep its span.
    """
    scope = getattr(span, "instrumentation_scope", None)
    return (
        getattr(scope, "name", None) == TRACER_NAME
        and getattr(span, "kind", None) is SpanKind.CLIENT
    )
