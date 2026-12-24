"""The D8 LLM span, shared by every provider instrumentation.

Both providers describe the same call — some messages go out, some text and a
token count come back — in their own object model. Each instrumentation module
reduces its response to `Completion` below; everything about the span itself,
including which attribute names are used and how a failure is handled, is
decided once, here.

Content capture is on and complete: the whole prompt, the whole completion, no
truncation and no opt-out. That is the product — a trace of an agent whose LLM
calls are redacted answers no question anyone opens obstack to ask.
"""

from __future__ import annotations

import inspect
import json
import logging
from dataclasses import dataclass
from typing import Any, Callable

from opentelemetry.trace import SpanKind, Tracer

from .._span import Scope
from ..attributes import (
    ANTHROPIC_CACHE_WRITE_1H_TOKENS,
    GEN_AI_CACHE_CREATION_TOKENS,
    GEN_AI_CACHE_READ_TOKENS,
    GEN_AI_COMPLETION,
    GEN_AI_FINISH_REASONS,
    GEN_AI_INPUT_TOKENS,
    GEN_AI_OUTPUT_TOKENS,
    GEN_AI_PROMPT,
    GEN_AI_REQUEST_MODEL,
    GEN_AI_RESPONSE_MODEL,
    GEN_AI_SYSTEM,
)

_log = logging.getLogger(__name__)


@dataclass(frozen=True)
class Completion:
    """What a provider response contributes to the span, provider-independently."""

    model: str | None
    text: str
    # All of the input, cached or not. Not every provider's own count is that.
    input_tokens: int
    output_tokens: int
    finish_reason: str | None
    # The part of it that came from the provider's cache and the part that was
    # written to it. None when the provider does not say.
    cache_read_tokens: int | None = None
    cache_creation_tokens: int | None = None
    # The part of the write that is kept for an hour. Only Anthropic says.
    cache_creation_1h_tokens: int | None = None


# Turns one provider's response object into a Completion. Called inside the
# span's own error handling, so it may index and attribute-access freely.
Reader = Callable[[Any], Completion]

# What both clients send with `with_raw_response` and `with_streaming_response`,
# and the value that means the second: the body is still unread when they return.
_RAW_RESPONSE_HEADER = "x-stainless-raw-response"
_UNREAD_BODY = "stream"


def count(usage: Any, name: str) -> int | None:
    """A token count the provider may or may not report, or None.

    An older client hands a field it does not know over as plain JSON, so `usage`
    can be a dictionary as well as an object.
    """
    value = usage.get(name) if isinstance(usage, dict) else getattr(usage, name, None)
    return value if type(value) is int else None


def is_streamed(kwargs: dict[str, Any]) -> bool:
    """Whether the call returns before its answer has been read.

    Such a call passes through: a span closed when it returns would carry no token
    counts, and ingest would price it at zero. A gap is better than a wrong number.
    """
    if kwargs.get("stream"):
        return True
    try:
        headers = kwargs.get("extra_headers") or {}
        return any(
            key.lower() == _RAW_RESPONSE_HEADER and value == _UNREAD_BODY
            for key, value in headers.items()
        )
    except Exception:  # noqa: BLE001 — whatever was passed is the client's to judge
        return False


def call(
    tracer: Tracer,
    system: str,
    read: Reader,
    wrapped: Callable[..., Any],
    args: tuple[Any, ...],
    kwargs: dict[str, Any],
) -> Any:
    """Run a synchronous provider call inside one LLM span."""
    # Describing the call is the last thing that happens before the provider is
    # reached, and it touches values the application supplied: `model` is
    # whatever was passed, and putting it in the span name runs its __format__.
    # The guard belongs here, structurally, rather than in an audit of whichever
    # callee happens to touch a customer object today — nothing obstack does
    # ahead of wrapped() may surface in the application as an exception.
    try:
        scope = _span(tracer, system, kwargs)
    except Exception:  # noqa: BLE001
        _log.warning(
            "obstack could not describe the call; it runs untraced", exc_info=True
        )
        return wrapped(*args, **kwargs)
    with scope:
        response = wrapped(*args, **kwargs)
        _record(scope, kwargs, read, response)
        return response


def _is_raw(response: Any) -> bool:
    """Whether this is the raw-response wrapper around the answer, not the answer."""
    return hasattr(response, "http_response") and callable(
        getattr(response, "parse", None)
    )


async def acall(
    tracer: Tracer,
    system: str,
    read: Reader,
    wrapped: Callable[..., Any],
    args: tuple[Any, ...],
    kwargs: dict[str, Any],
) -> Any:
    """Run an asynchronous provider call inside one LLM span."""
    # Same guard, same reason as `call` above.
    try:
        scope = _span(tracer, system, kwargs)
    except Exception:  # noqa: BLE001
        _log.warning(
            "obstack could not describe the call; it runs untraced", exc_info=True
        )
        return await wrapped(*args, **kwargs)
    with scope:
        response = await wrapped(*args, **kwargs)
        _record(scope, kwargs, read, await _aparsed(response))
        return response


async def _aparsed(response: Any) -> Any:
    """`response`, or the answer inside it when parsing it has to be awaited.

    Some releases of the async clients parse a raw response in a coroutine. Parsing
    is remembered by the wrapper, so the application's own `parse()` still works.
    """
    try:
        if _is_raw(response) and inspect.iscoroutinefunction(response.parse):
            return await response.parse()
    except Exception:  # noqa: BLE001
        _log.warning("obstack could not read the provider response", exc_info=True)
    return response


def _span(tracer: Tracer, system: str, kwargs: dict[str, Any]) -> Scope:
    model = kwargs.get("model")
    attributes: dict[str, Any] = {GEN_AI_SYSTEM: system}
    if model:
        attributes[GEN_AI_REQUEST_MODEL] = model
    prompt = _prompt(kwargs.get("messages"))
    if prompt is not None:
        attributes[GEN_AI_PROMPT] = prompt
    # CLIENT because the span covers a call leaving this process for a model
    # provider; `chat <model>` is the span name the GenAI conventions specify and
    # the one demo/agent-app already produces, so an obstack trace reads the same
    # whichever produced it.
    return Scope(_name(model), SpanKind.CLIENT, attributes, tracer=tracer)


def _name(model: Any) -> str:
    return f"chat {model}" if model else "chat"


def _prompt(messages: Any) -> str | None:
    """The request's messages array as a JSON string, in the order sent."""
    if messages is None:
        return None
    try:
        # default=str so a provider's typed message object cannot turn a
        # serialisation edge case into a lost span; the fallback is the repr,
        # which is still the content a reader wants to see.
        return json.dumps(messages, default=str)
    except Exception:  # noqa: BLE001
        _log.warning("obstack could not serialise the request messages", exc_info=True)
        return None


def _record(scope: Scope, kwargs: dict[str, Any], read: Reader, response: Any) -> None:
    try:
        completion = read(response.parse() if _is_raw(response) else response)
    except Exception:  # noqa: BLE001
        # A provider that changed its response shape costs the response half of
        # the attributes. It does not cost the caller their answer.
        _log.warning("obstack could not read the provider response", exc_info=True)
        return

    scope.set(GEN_AI_RESPONSE_MODEL, completion.model or kwargs.get("model"))
    scope.set(GEN_AI_COMPLETION, completion.text)
    scope.set(GEN_AI_INPUT_TOKENS, completion.input_tokens)
    scope.set(GEN_AI_OUTPUT_TOKENS, completion.output_tokens)
    if completion.cache_read_tokens is not None:
        scope.set(GEN_AI_CACHE_READ_TOKENS, completion.cache_read_tokens)
    if completion.cache_creation_tokens is not None:
        scope.set(GEN_AI_CACHE_CREATION_TOKENS, completion.cache_creation_tokens)
    if completion.cache_creation_1h_tokens is not None:
        scope.set(ANTHROPIC_CACHE_WRITE_1H_TOKENS, completion.cache_creation_1h_tokens)
    if completion.finish_reason:
        # The semantic conventions' array form, single element. D8's amendment
        # accepts it or the scalar; ingest takes element [0] either way.
        scope.set(GEN_AI_FINISH_REASONS, [completion.finish_reason])
