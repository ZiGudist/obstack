"""OpenAI instrumentation: chat completions and the Responses API.

Patches the methods the openai client funnels every call through,
`Completions.create` and `AsyncCompletions.create` for the one and `create` and
`parse` of `Responses` and `AsyncResponses` for the other, so an application that
keeps writing plain `client.chat.completions.create(...)` gets the D8 LLM span
without a line of telemetry code.

The span is the same for both. The Responses API reads differently, not less:
`instructions` is the system message, a string `input` is one user message, and
`status` stands where the finish reason was. obstack-js decides these the same way.
Streamed calls differ: a Responses stream always ends with an event that has the
token counts. A chat stream has them only when the application asks, with
`stream_options={"include_usage": True}`, and the span has none when it does not.
obstack does not ask on its behalf: that would add a chunk to what the application
reads, and not every provider behind this client accepts the option.

Written here rather than taken from otel-contrib on purpose (D77): the upstream
GenAI instrumentations put prompt and completion in span *events*, a wire form
obstack's ingest deliberately does not read, so their spans would land in
ClickHouse with the content columns empty.
"""

from __future__ import annotations

import importlib.util
from dataclasses import replace
from types import ModuleType
from typing import Any, Callable, Collection

from opentelemetry.instrumentation.instrumentor import BaseInstrumentor
from opentelemetry.instrumentation.utils import unwrap
from opentelemetry.trace import Tracer, get_tracer
from wrapt import wrap_function_wrapper

from .. import __version__
from .._span import TRACER_NAME
from ..attributes import SYSTEM_OPENAI
from . import _genai

# Both classes are re-exported from the package, and both are the same objects
# the client instantiates, so patching them covers every openai client in the
# process regardless of how it was constructed.
_MODULE = "openai.resources.chat.completions"

# Where `parse` was from openai 1.40 until 1.92 moved it to the module above.
_BETA_MODULE = "openai.resources.beta.chat.completions"

# Absent before openai 1.66. `create` is what `responses.stream()` calls as well;
# `parse` sends its own request.
_RESPONSES_MODULE = "openai.resources.responses"

# The events that end a stream with an answer. Each carries all of it.
_LAST_EVENTS = ("response.completed", "response.incomplete", "response.failed")

# The floor is openai-python's v1 rewrite, which is where
# `client.chat.completions.create` and the typed response objects read below
# first appear. Tests run against the version pinned in requirements-dev.txt.
_DEPENDENCY = "openai >= 1.0.0"


class OpenAIInstrumentor(BaseInstrumentor):
    """D8-conformant spans around the openai client's model calls."""

    def instrumentation_dependencies(self) -> Collection[str]:
        return (_DEPENDENCY,)

    def _instrument(self, **kwargs: Any) -> None:
        tracer = get_tracer(
            TRACER_NAME, __version__, tracer_provider=kwargs.get("tracer_provider")
        )
        wrap_function_wrapper(_MODULE, "Completions.create", _wrapper(tracer))
        wrap_function_wrapper(_MODULE, "AsyncCompletions.create", _awrapper(tracer))
        parse = _module_with_parse()
        if parse is not None:
            wrap_function_wrapper(parse, "Completions.parse", _wrapper(tracer))
            wrap_function_wrapper(parse, "AsyncCompletions.parse", _awrapper(tracer))
        if _has_responses():
            for name in ("create", "parse"):
                wrap_function_wrapper(
                    _RESPONSES_MODULE, f"Responses.{name}", _responses_wrapper(tracer)
                )
                wrap_function_wrapper(
                    _RESPONSES_MODULE,
                    f"AsyncResponses.{name}",
                    _responses_awrapper(tracer),
                )

    def _uninstrument(self, **kwargs: Any) -> None:
        from openai.resources.chat.completions import AsyncCompletions, Completions

        unwrap(Completions, "create")
        unwrap(AsyncCompletions, "create")
        parse = _module_with_parse()
        if parse is not None:
            unwrap(parse.Completions, "parse")
            unwrap(parse.AsyncCompletions, "parse")
        if _has_responses():
            from openai.resources.responses import AsyncResponses, Responses

            for name in ("create", "parse"):
                unwrap(Responses, name)
                unwrap(AsyncResponses, name)


def _module_with_parse() -> ModuleType | None:
    """The module whose `parse` sends its own request, if this version has one.

    Before openai 1.50 it called `create`, which has the span already. Then it got a
    raw response, and with that a request of its own.
    """
    for name in (_MODULE, _BETA_MODULE):
        try:
            module = importlib.import_module(name)
        except ImportError:
            continue
        if hasattr(module.Completions, "parse"):
            own = hasattr(module.Completions, "with_raw_response")
            return module if own else None
    return None


def _has_responses() -> bool:
    return importlib.util.find_spec(_RESPONSES_MODULE) is not None


def _wrapper(tracer: Tracer) -> Callable[..., Any]:
    def wrapper(wrapped, instance, args, kwargs):  # noqa: ANN001 — wrapt's shape
        if kwargs.get("stream"):
            return _genai.call_streamed(
                tracer, SYSTEM_OPENAI, _Chunks(), wrapped, args, kwargs
            )
        if _genai.is_unread(kwargs):
            return wrapped(*args, **kwargs)
        return _genai.call(tracer, SYSTEM_OPENAI, _read, wrapped, args, kwargs)

    return wrapper


def _awrapper(tracer: Tracer) -> Callable[..., Any]:
    async def wrapper(wrapped, instance, args, kwargs):  # noqa: ANN001
        if kwargs.get("stream"):
            return await _genai.acall_streamed(
                tracer, SYSTEM_OPENAI, _Chunks(), wrapped, args, kwargs
            )
        if _genai.is_unread(kwargs):
            return await wrapped(*args, **kwargs)
        return await _genai.acall(tracer, SYSTEM_OPENAI, _read, wrapped, args, kwargs)

    return wrapper


def _read(response: Any) -> _genai.Completion:
    choice = response.choices[0]
    usage = response.usage
    details = getattr(usage, "prompt_tokens_details", None)
    return _genai.Completion(
        model=response.model,
        text=choice.message.content or "",
        input_tokens=usage.prompt_tokens,
        output_tokens=usage.completion_tokens,
        finish_reason=choice.finish_reason,
        # OpenAI's prompt_tokens holds both already.
        cache_read_tokens=_genai.count(details, "cached_tokens"),
        cache_creation_tokens=_genai.count(details, "cache_write_tokens"),
    )


class _Chunks:
    """Reads one streamed chat completion, to the same end as `_read` a whole one."""

    def __init__(self) -> None:
        self._answer = _genai.Completion(None, "", None, None, None)

    def __call__(self, chunk: Any) -> _genai.Event:
        text, output, finish_reason = "", False, self._answer.finish_reason
        for choice in chunk.choices:
            output = output or _is_output(choice.delta)
            if choice.index == 0:
                text += getattr(choice.delta, "content", None) or ""
                finish_reason = choice.finish_reason or finish_reason
        self._answer = replace(
            self._answer,
            model=chunk.model or self._answer.model,
            finish_reason=finish_reason,
        )
        # The counts come after the answer, in a chunk without choices. Some providers
        # send the count so far with every chunk, which is not the answer's.
        usage = getattr(chunk, "usage", None)
        if usage is not None and (finish_reason is not None or not chunk.choices):
            details = _genai.field(usage, "prompt_tokens_details")
            self._answer = replace(
                self._answer,
                input_tokens=_genai.count(usage, "prompt_tokens"),
                output_tokens=_genai.count(usage, "completion_tokens"),
                cache_read_tokens=_genai.count(details, "cached_tokens"),
                cache_creation_tokens=_genai.count(details, "cache_write_tokens"),
            )
        return _genai.Event(text=text, output=output, answer=self._answer)


def _is_output(delta: Any) -> bool:
    """Whether the model says something in this delta, and not only its role.

    `reasoning` and `reasoning_content` are what other providers behind this client
    send.
    """
    if any(
        getattr(delta, name, None)
        for name in ("content", "refusal", "reasoning", "reasoning_content")
    ):
        return True
    calls = [getattr(delta, "function_call", None)]
    for call in getattr(delta, "tool_calls", None) or ():
        calls += [_genai.field(call, "function"), _genai.field(call, "custom")]
    return any(
        _genai.field(call, part)
        for call in calls
        for part in ("name", "arguments", "input")
    )


def _responses_wrapper(tracer: Tracer) -> Callable[..., Any]:
    def wrapper(wrapped, instance, args, kwargs):  # noqa: ANN001
        if kwargs.get("stream"):
            return _genai.call_streamed(
                tracer, SYSTEM_OPENAI, _read_event, wrapped, args, kwargs, _asked
            )
        if _genai.is_unread(kwargs):
            return wrapped(*args, **kwargs)
        return _genai.call(
            tracer, SYSTEM_OPENAI, _read_response, wrapped, args, kwargs, _asked
        )

    return wrapper


def _responses_awrapper(tracer: Tracer) -> Callable[..., Any]:
    async def wrapper(wrapped, instance, args, kwargs):  # noqa: ANN001
        if kwargs.get("stream"):
            return await _genai.acall_streamed(
                tracer, SYSTEM_OPENAI, _read_event, wrapped, args, kwargs, _asked
            )
        if _genai.is_unread(kwargs):
            return await wrapped(*args, **kwargs)
        return await _genai.acall(
            tracer, SYSTEM_OPENAI, _read_response, wrapped, args, kwargs, _asked
        )

    return wrapper


def _asked(kwargs: dict[str, Any]) -> list[Any]:
    """The request as the array of messages it would be for a chat completion.

    Only what is really there: the client's helpers hand every parameter on, and the
    ones the application left out are placeholder objects.
    """
    messages: list[Any] = []
    instructions, asked = kwargs.get("instructions"), kwargs.get("input")
    if isinstance(instructions, str) and instructions:
        messages.append({"role": "system", "content": instructions})
    if isinstance(asked, str):
        messages.append({"role": "user", "content": asked})
    elif isinstance(asked, (list, tuple)):
        messages.extend(_plain(item) for item in asked)
    return messages


def _plain(item: Any) -> Any:
    """An item of the last answer, sent back as the object the client made of it."""
    to_dict = getattr(item, "to_dict", None)
    return to_dict(mode="json", warnings=False) if callable(to_dict) else item


def _read_response(response: Any) -> _genai.Completion:
    # None until a background response is done, and on some that failed.
    usage = response.usage
    details = getattr(usage, "input_tokens_details", None)
    return _genai.Completion(
        model=response.model,
        text=response.output_text,
        input_tokens=_genai.count(usage, "input_tokens"),
        output_tokens=_genai.count(usage, "output_tokens"),
        finish_reason=response.status,
        # Part of input_tokens already, as in chat completions.
        cache_read_tokens=_genai.count(details, "cached_tokens"),
        cache_creation_tokens=_genai.count(details, "cache_write_tokens"),
    )


def _read_event(event: Any) -> _genai.Event:
    if event.type == "response.output_text.delta":
        return _genai.Event(text=event.delta)
    if event.type in _LAST_EVENTS:
        return _genai.Event(answer=_read_response(event.response))
    if event.type == "error":
        return _genai.Event(error=event.message or "the stream ended with an error")
    if event.type == "response.created":
        # Its status is "in_progress", which is not how the answer ended.
        return _genai.Event(
            answer=_genai.Completion(event.response.model, "", None, None, None)
        )
    # A refusal, reasoning and the arguments of a tool call come in deltas too. The
    # name of the tool is in the event that opens the call.
    said = getattr(event, "delta", None) or getattr(
        getattr(event, "item", None), "name", None
    )
    return _genai.Event(output=bool(said))
