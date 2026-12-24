"""Anthropic messages instrumentation.

The same shape as the OpenAI module, over `Messages.create` and
`AsyncMessages.create`. Two differences are Anthropic's, not obstack's: the
response body is a list of typed content blocks rather than a single string, and
the stop reason is called `stop_reason` — passed through verbatim into the
`gen_ai.response.finish_reasons` array, because normalising provider vocabularies
into a common one would be inventing a fact the provider never stated.

`client.messages.stream(...)` is a different method and is not patched, so it
passes through along with `create(stream=True)`. Anthropic's SDK traces itself
since 1.14.0, so on those versions a call obstack passes through still has a span,
Anthropic's own; `_self_tracing` keeps it from adding one to the calls recorded here.
"""

from __future__ import annotations

import os
from typing import Any, Callable, Collection

from opentelemetry.instrumentation.instrumentor import BaseInstrumentor
from opentelemetry.instrumentation.utils import unwrap
from opentelemetry.trace import Tracer, get_tracer, get_tracer_provider
from wrapt import wrap_function_wrapper

from .. import __version__
from .._span import TRACER_NAME
from ..attributes import SYSTEM_ANTHROPIC
from . import _genai, _self_tracing

_MODULE = "anthropic.resources.messages"

# The floor is where the Messages API and the `usage.input_tokens` /
# `usage.output_tokens` fields read below settled. Tests run against the version
# pinned in requirements-dev.txt.
_DEPENDENCY = "anthropic >= 0.30.0"


class AnthropicInstrumentor(BaseInstrumentor):
    """D8-conformant spans around the anthropic client's messages calls."""

    def instrumentation_dependencies(self) -> Collection[str]:
        return (_DEPENDENCY,)

    def _instrument(self, **kwargs: Any) -> None:
        self._provider = kwargs.get("tracer_provider") or get_tracer_provider()
        _self_tracing.yield_to_obstack(self._provider)
        tracer = get_tracer(TRACER_NAME, __version__, tracer_provider=self._provider)
        wrap_function_wrapper(_MODULE, "Messages.create", _wrapper(tracer))
        wrap_function_wrapper(_MODULE, "AsyncMessages.create", _awrapper(tracer))

    def _uninstrument(self, **kwargs: Any) -> None:
        from anthropic.resources.messages import AsyncMessages, Messages

        unwrap(Messages, "create")
        unwrap(AsyncMessages, "create")
        _self_tracing.restore(self._provider)


def _wrapper(tracer: Tracer) -> Callable[..., Any]:
    def wrapper(wrapped, instance, args, kwargs):  # noqa: ANN001 — wrapt's shape
        if _genai.is_streamed(kwargs) or _asked_for_own_spans(instance):
            return wrapped(*args, **kwargs)
        return _genai.call(tracer, SYSTEM_ANTHROPIC, _read, wrapped, args, kwargs)

    return wrapper


def _awrapper(tracer: Tracer) -> Callable[..., Any]:
    async def wrapper(wrapped, instance, args, kwargs):  # noqa: ANN001
        if _genai.is_streamed(kwargs) or _asked_for_own_spans(instance):
            return await wrapped(*args, **kwargs)
        return await _genai.acall(
            tracer, SYSTEM_ANTHROPIC, _read, wrapped, args, kwargs
        )

    return wrapper


def _asked_for_own_spans(messages: Any) -> bool:
    """Whether the application turned Anthropic's own spans on by name.

    They are on by default, so `ANTHROPIC_OPEN_TELEMETRY=true` is a choice, and
    obstack leaves those calls to them. Read from the client as well, because the
    variable means nothing to a version without spans of its own, or to a client
    that was given other options, and then somebody still has to record the call.
    """
    if os.environ.get("ANTHROPIC_OPEN_TELEMETRY", "").strip().lower() != "true":
        return False
    try:
        return bool(messages._client.open_telemetry["traces"]["enabled"])
    except Exception:  # noqa: BLE001 — no such option: a version before 1.14.0
        return False


def _read(response: Any) -> _genai.Completion:
    usage = response.usage
    cache_read = _genai.count(usage, "cache_read_input_tokens")
    cache_creation = _genai.count(usage, "cache_creation_input_tokens")
    return _genai.Completion(
        model=response.model,
        text="".join(
            block.text
            for block in response.content
            if getattr(block, "type", None) == "text"
        ),
        # Anthropic counts the cached tokens beside input_tokens, not in it.
        input_tokens=usage.input_tokens + (cache_read or 0) + (cache_creation or 0),
        output_tokens=usage.output_tokens,
        finish_reason=response.stop_reason,
        cache_read_tokens=cache_read,
        cache_creation_tokens=cache_creation,
        cache_creation_1h_tokens=_genai.count(
            getattr(usage, "cache_creation", None), "ephemeral_1h_input_tokens"
        ),
    )
