"""Anthropic messages instrumentation.

The same shape as the OpenAI module, over `create`, `parse` and `stream` of `Messages`
and `AsyncMessages`, of the beta API as well. Each of the three sends a request of its
own. The rest gets its messages through them: the tool runner, and the threads of
newer versions. Two differences are Anthropic's, not obstack's: the
response body is a list of typed content blocks rather than a single string, and
the stop reason is called `stop_reason` — passed through verbatim into the
`gen_ai.response.finish_reasons` array, because normalising provider vocabularies
into a common one would be inventing a fact the provider never stated.

A streamed message is recorded either way. `create(stream=True)` returns the stream;
`messages.stream(...)` returns a manager, which makes the call when the
application enters it, so that is where the span begins.

Anthropic's SDK traces itself since 1.14.0, so on those versions a call obstack
passes through still has a span, Anthropic's own; `_self_tracing` keeps it from
adding one to the calls recorded here.
"""

from __future__ import annotations

import importlib
import logging
import os
from types import SimpleNamespace
from typing import Any, Callable, Collection

from opentelemetry.instrumentation.instrumentor import BaseInstrumentor
from opentelemetry.instrumentation.utils import unwrap
from opentelemetry.trace import Tracer, get_tracer, get_tracer_provider
from wrapt import wrap_function_wrapper

from .. import __version__
from .._span import TRACER_NAME
from ..attributes import SYSTEM_ANTHROPIC
from . import _genai, _self_tracing

_log = logging.getLogger(__name__)

# Where there is a `Messages` and an `AsyncMessages`. The beta API is there since 0.36,
# its `stream` since 0.43, its `parse` since 0.73 and the other `parse` since 0.77.
# Bedrock and Vertex have a class of their own for the beta API, with the methods of
# the first one copied into it, so that patching that one does not reach them.
_MODULES = (
    "anthropic.resources.messages",
    "anthropic.resources.beta.messages",
    "anthropic.lib.bedrock._beta_messages",
    "anthropic.lib.vertex._beta_messages",
)

# What `stream()` returns, for a client and for an async one.
_STREAMING_MODULE = "anthropic.lib.streaming"
_MANAGERS = (
    ("MessageStreamManager", "AsyncMessageStreamManager"),
    ("BetaMessageStreamManager", "BetaAsyncMessageStreamManager"),
)

# Where a manager keeps what the application passed to `stream()`.
_ASKED = "_obstack_asked"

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
        for messages, async_messages, names in _messages():
            for name in names:
                sync = _remember if name == "stream" else _wrapper(tracer)
                wrap_function_wrapper(messages, name, sync)
                asynchronous = _remember if name == "stream" else _awrapper(tracer)
                wrap_function_wrapper(async_messages, name, asynchronous)
        for manager, async_manager in _managers():
            wrap_function_wrapper(manager, "__enter__", _enter_wrapper(tracer))
            wrap_function_wrapper(async_manager, "__aenter__", _aenter_wrapper(tracer))

    def _uninstrument(self, **kwargs: Any) -> None:
        for messages, async_messages, names in _messages():
            for name in names:
                unwrap(messages, name)
                unwrap(async_messages, name)
        for manager, async_manager in _managers():
            unwrap(manager, "__enter__")
            unwrap(async_manager, "__aenter__")
        _self_tracing.restore(self._provider)


def _messages() -> list[tuple[type, type, list[str]]]:
    """The classes that make a call in this version, each with its methods that do.

    A list, so that every copy is made before the first original is patched.
    """
    found = []
    for module in _MODULES:
        try:
            of = importlib.import_module(module)
            messages, async_messages = of.Messages, of.AsyncMessages
        except (ImportError, AttributeError):
            continue
        names = [n for n in ("create", "parse", "stream") if hasattr(messages, n)]
        found.append((messages, async_messages, names))
    return found


def _managers() -> list[tuple[type, type]]:
    streaming = importlib.import_module(_STREAMING_MODULE)
    return [
        (getattr(streaming, name), getattr(streaming, async_name))
        for name, async_name in _MANAGERS
        if hasattr(streaming, name)
    ]


def _wrapper(tracer: Tracer) -> Callable[..., Any]:
    def wrapper(wrapped, instance, args, kwargs):  # noqa: ANN001 — wrapt's shape
        if _asked_for_own_spans(instance):
            return wrapped(*args, **kwargs)
        if kwargs.get("stream"):
            return _genai.call_streamed(
                tracer, SYSTEM_ANTHROPIC, _Events(), wrapped, args, kwargs
            )
        if _genai.is_unread(kwargs):
            return wrapped(*args, **kwargs)
        return _genai.call(tracer, SYSTEM_ANTHROPIC, _read, wrapped, args, kwargs)

    return wrapper


def _awrapper(tracer: Tracer) -> Callable[..., Any]:
    async def wrapper(wrapped, instance, args, kwargs):  # noqa: ANN001
        if _asked_for_own_spans(instance):
            return await wrapped(*args, **kwargs)
        if kwargs.get("stream"):
            return await _genai.acall_streamed(
                tracer, SYSTEM_ANTHROPIC, _Events(), wrapped, args, kwargs
            )
        if _genai.is_unread(kwargs):
            return await wrapped(*args, **kwargs)
        return await _genai.acall(
            tracer, SYSTEM_ANTHROPIC, _read, wrapped, args, kwargs
        )

    return wrapper


def _remember(wrapped, instance, args, kwargs):  # noqa: ANN001
    """Leave what was asked on the manager, for when the application enters it."""
    manager = wrapped(*args, **kwargs)
    if not _asked_for_own_spans(instance):
        try:
            setattr(manager, _ASKED, kwargs)
        except Exception:  # noqa: BLE001 — the call runs untraced
            _log.debug("obstack could not follow the stream", exc_info=True)
    return manager


def _enter_wrapper(tracer: Tracer) -> Callable[..., Any]:
    def wrapper(wrapped, instance, args, kwargs):  # noqa: ANN001
        asked = getattr(instance, _ASKED, None)
        if asked is None:
            return wrapped(*args, **kwargs)
        return _genai.call_streamed(
            tracer, SYSTEM_ANTHROPIC, _Events(), lambda **_: wrapped(), (), asked
        )

    return wrapper


def _aenter_wrapper(tracer: Tracer) -> Callable[..., Any]:
    async def wrapper(wrapped, instance, args, kwargs):  # noqa: ANN001
        asked = getattr(instance, _ASKED, None)
        if asked is None:
            return await wrapped(*args, **kwargs)
        return await _genai.acall_streamed(
            tracer, SYSTEM_ANTHROPIC, _Events(), lambda **_: wrapped(), (), asked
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
    parts = _parts(response.usage)
    cache_read = _total(parts, "cache_read_input_tokens")
    cache_creation = _total(parts, "cache_creation_input_tokens")
    return _genai.Completion(
        model=response.model,
        text="".join(
            block.text
            for block in response.content
            if getattr(block, "type", None) == "text"
        ),
        # Anthropic counts the cached tokens beside input_tokens, not in it.
        input_tokens=_total(parts, "input_tokens")
        + (cache_read or 0)
        + (cache_creation or 0),
        output_tokens=_total(parts, "output_tokens"),
        finish_reason=response.stop_reason,
        cache_read_tokens=cache_read,
        cache_creation_tokens=cache_creation,
        cache_creation_1h_tokens=_total(
            [_genai.field(part, "cache_creation") for part in parts],
            "ephemeral_1h_input_tokens",
        ),
    )


def _parts(usage: Any) -> list[Any]:
    """Where the counts of a call are: the message's, and those of a compaction.

    When the provider sums up a long conversation within a call, it bills that to the
    call and leaves it out of the message's counts. It leaves out what an advisor took
    as well, but that is another model, with another price.
    """
    iterations = _genai.field(usage, "iterations")
    if not isinstance(iterations, list):
        return [usage]
    return [usage, *(i for i in iterations if _genai.field(i, "type") == "compaction")]


def _total(parts: list[Any], name: str) -> int | None:
    counts = [count for p in parts if (count := _genai.count(p, name)) is not None]
    return sum(counts) if counts else None


# In both the first event of a stream and the one that ends the message.
_INPUT_COUNTS = (
    "input_tokens",
    "cache_read_input_tokens",
    "cache_creation_input_tokens",
)

# Where a block or a delta has what the model said, when that is not text.
_OUTPUT = ("name", "partial_json", "thinking", "data")


class _Events:
    """Reads one streamed message: puts together what `_read` reads in a whole one.

    The first event counts the input. The one that ends the message counts the output,
    and the input again when that has grown, by what a web search found for example.
    Each count is the total so far, so a later one replaces an earlier one.
    """

    def __init__(self) -> None:
        self._model: str | None = None
        self._usage: dict[str, Any] = {}

    def __call__(self, event: Any) -> _genai.Event:
        if event.type == "content_block_start":
            block = event.content_block
            if block.type == "fallback":
                # The model that was asked declined, and this one answers.
                to = _genai.field(_genai.field(block, "to"), "model")
                self._model = to or self._model
            # The name of a tool, or reasoning, which can be unreadable `data`.
            output = any(getattr(block, name, None) for name in _OUTPUT)
            text = block.text if block.type == "text" else ""
            return _genai.Event(text=text, output=output)
        if event.type == "content_block_delta":
            delta = event.delta
            output = any(getattr(delta, name, None) for name in _OUTPUT)
            text = delta.text if delta.type == "text_delta" else ""
            return _genai.Event(text=text, output=output)
        if event.type == "message_start":
            self._model = event.message.model
            usage = event.message.usage
            # Not the output count: this early it is a placeholder.
            self._usage = {name: _genai.count(usage, name) for name in _INPUT_COUNTS}
            self._usage["output_tokens"] = None
            self._usage["cache_creation"] = _genai.field(usage, "cache_creation")
            return self._answer(None)
        if event.type == "message_delta":
            written = self._usage.get("cache_creation_input_tokens")
            for name in (*_INPUT_COUNTS, "output_tokens"):
                counted = _genai.count(event.usage, name)
                if counted is not None:
                    self._usage[name] = counted
            self._usage["iterations"] = _genai.field(event.usage, "iterations")
            if self._usage.get("cache_creation_input_tokens") != written:
                # More was written, and nothing says for how long.
                self._usage["cache_creation"] = None
            return self._answer(event.delta.stop_reason)
        return _genai.Event()

    def _answer(self, stop_reason: str | None) -> _genai.Event:
        message = SimpleNamespace(
            model=self._model,
            content=[],
            usage=SimpleNamespace(**self._usage),
            stop_reason=stop_reason,
        )
        return _genai.Event(answer=_read(message))
