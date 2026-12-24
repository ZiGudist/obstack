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

import functools
import inspect
import json
import logging
import os
import time
import weakref
from dataclasses import dataclass, replace
from typing import Any, AsyncIterator, Callable, Iterator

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
    GEN_AI_TIME_TO_FIRST_CHUNK,
)

_log = logging.getLogger(__name__)


@dataclass(frozen=True)
class Completion:
    """What a provider response contributes to the span, provider-independently."""

    model: str | None
    text: str
    # All of the input, cached or not. Not every provider's own count is that. None
    # when the answer has no counts: a zero would be priced.
    input_tokens: int | None
    output_tokens: int | None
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

# Finds the messages in the parameters of a call. Called under the same protection.
Messages = Callable[[dict[str, Any]], Any]


def _messages(kwargs: dict[str, Any]) -> Any:
    return kwargs.get("messages")


@dataclass(frozen=True)
class Event:
    """What one event of a stream adds to the answer, provider-independently."""

    text: str = ""
    # Whether it has something else that the model said: a refusal, its reasoning, the
    # name or the arguments of a tool call.
    output: bool = False
    # What the answer is as far as the provider has said. The last one stands. An empty
    # text in it stands for what the events added up to.
    answer: Completion | None = None
    # Why there will be no answer, when the provider says so in an event.
    error: str | None = None


# Turns one event of a provider's stream into an Event. It is asked for each event of
# one stream in turn, so it may remember what the earlier ones said.
EventReader = Callable[[Any], Event]

# What both clients send with `with_raw_response` and `with_streaming_response`,
# and the value that means the second: the body is still unread when they return.
_RAW_RESPONSE_HEADER = "x-stainless-raw-response"
_UNREAD_BODY = "stream"

# What the semantic conventions call the finish reason of an answer that the
# application stopped reading before the provider gave one.
_INTERRUPTED = "interrupted"


def field(of: Any, name: str) -> Any:
    """What the provider says under `name`, or None.

    An older client hands a field it does not know over as plain JSON, so `of` can be
    a dictionary as well as an object.
    """
    return of.get(name) if isinstance(of, dict) else getattr(of, name, None)


def count(usage: Any, name: str) -> int | None:
    """A token count the provider may or may not report, or None."""
    value = field(usage, name)
    return value if type(value) is int else None


def is_unread(kwargs: dict[str, Any]) -> bool:
    """Whether the application reads the body of the answer itself.

    Such a call passes through, unless it is streamed: a span closed when it returns
    would say nothing about the answer. A stream is followed, for `parse()`.
    """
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
    messages: Messages = _messages,
) -> Any:
    """Run a synchronous provider call inside one LLM span."""
    # Describing the call is the last thing that happens before the provider is
    # reached, and it touches values the application supplied: `model` is
    # whatever was passed, and putting it in the span name runs its __format__.
    # The guard belongs here, structurally, rather than in an audit of whichever
    # callee happens to touch a customer object today — nothing obstack does
    # ahead of wrapped() may surface in the application as an exception.
    try:
        scope = _span(tracer, system, kwargs, messages)
    except Exception:  # noqa: BLE001
        _log.warning(
            "obstack could not describe the call; it runs untraced", exc_info=True
        )
        return wrapped(*args, **kwargs)
    with scope:
        try:
            response = wrapped(*args, **kwargs)
        except Exception as error:
            _record_refused(scope, kwargs.get("model"), read, error)
            raise
        _record(scope, kwargs.get("model"), read, response)
        return response


def call_streamed(
    tracer: Tracer,
    system: str,
    read_event: EventReader,
    wrapped: Callable[..., Any],
    args: tuple[Any, ...],
    kwargs: dict[str, Any],
    messages: Messages = _messages,
) -> Any:
    """Run a synchronous call whose LLM span ends when its stream does."""
    # Same guard, same reason as `call` above.
    try:
        scope = _span(tracer, system, kwargs, messages, outlives_block=True)
    except Exception:  # noqa: BLE001
        _log.warning(
            "obstack could not describe the call; it runs untraced", exc_info=True
        )
        return wrapped(*args, **kwargs)
    asked = time.perf_counter()
    with scope:
        response = wrapped(*args, **kwargs)
    answer = _StreamedAnswer(
        scope, kwargs.get("model"), read_event, is_unread(kwargs), asked
    )
    _follow(answer, response)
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
    messages: Messages = _messages,
) -> Any:
    """Run an asynchronous provider call inside one LLM span."""
    # Same guard, same reason as `call` above.
    try:
        scope = _span(tracer, system, kwargs, messages)
    except Exception:  # noqa: BLE001
        _log.warning(
            "obstack could not describe the call; it runs untraced", exc_info=True
        )
        return await wrapped(*args, **kwargs)
    with scope:
        try:
            response = await wrapped(*args, **kwargs)
        except Exception as error:
            _record_refused(scope, kwargs.get("model"), read, error)
            raise
        _record(scope, kwargs.get("model"), read, await _aparsed(response))
        return response


async def acall_streamed(
    tracer: Tracer,
    system: str,
    read_event: EventReader,
    wrapped: Callable[..., Any],
    args: tuple[Any, ...],
    kwargs: dict[str, Any],
    messages: Messages = _messages,
) -> Any:
    """Run an asynchronous call whose LLM span ends when its stream does."""
    # Same guard, same reason as `call` above.
    try:
        scope = _span(tracer, system, kwargs, messages, outlives_block=True)
    except Exception:  # noqa: BLE001
        _log.warning(
            "obstack could not describe the call; it runs untraced", exc_info=True
        )
        return await wrapped(*args, **kwargs)
    asked = time.perf_counter()
    with scope:
        response = await wrapped(*args, **kwargs)
    answer = _StreamedAnswer(
        scope, kwargs.get("model"), read_event, is_unread(kwargs), asked
    )
    _follow(answer, await _aparsed(response))
    return response


class _StreamedAnswer:
    """What a stream has said so far, and the span that waits for the rest."""

    def __init__(
        self,
        scope: Scope,
        model: Any,
        read_event: EventReader,
        unread: bool,
        asked: float,
    ) -> None:
        self._scope = scope
        self._model = model
        self._read_event = read_event
        # Then the events may all have been read without passing here.
        self._unread = unread
        # All that is kept of the events: the text, whole, as for a plain call.
        self._text: list[str] = []
        self._answer: Completion | None = None
        self._failed = False
        # A child process has a copy of this, and the span is not its own.
        self._process = os.getpid()
        # When the call began, on a clock that nobody sets.
        self._asked = asked
        self._first_heard = False
        # The call is over when its last event arrives. The application can take
        # its time with an event, or keep a stream it has stopped reading.
        self._last_heard = time.time_ns()
        self._ended = False
        self.on_end: Callable[[], None] | None = None

    def hear(self, event: Any) -> None:
        if self._ended:
            return
        self._last_heard = time.time_ns()
        try:
            said = self._read_event(event)
        except Exception:  # noqa: BLE001 — the event is the application's all the same
            _log.debug("obstack could not read a stream event", exc_info=True)
            return
        if (said.text or said.output) and not self._first_heard:
            self._first_heard = True
            took = time.perf_counter() - self._asked
            self._scope.set(GEN_AI_TIME_TO_FIRST_CHUNK, took)
        if said.text:
            self._text.append(said.text)
        if said.answer is not None:
            self._answer = said.answer
        if said.error is not None:
            self._failed = True
            self._scope.fail(said.error)

    def fail(self, error: Exception) -> None:
        if self._ended:
            return
        self._last_heard = time.time_ns()
        self._failed = True
        self._scope.fail(f"{type(error).__name__}: {error}", error)

    def end(self, interrupted: bool = False) -> None:
        """Write down what there is and end the span. Only the first call counts.

        `interrupted` is for a stream the application stopped reading, or never read.
        """
        if self._ended or self._process != os.getpid():
            return
        self._ended = True
        text, answer = "".join(self._text), self._answer
        if answer is not None:
            answer = replace(answer, text=answer.text or text)
            if not (answer.input_tokens or answer.output_tokens):
                # No call takes no tokens. Some servers that do not count say zero.
                answer = Completion(
                    answer.model, answer.text, None, None, answer.finish_reason
                )
            _describe(self._scope, self._model, answer)
        elif text:
            self._scope.set(GEN_AI_COMPLETION, text)
        if interrupted and not self._failed and not self._unread:
            if answer is None or not answer.finish_reason:
                self._scope.set(GEN_AI_FINISH_REASONS, [_INTERRUPTED])
        self._scope.end(self._last_heard)
        _open.discard(self)
        self._text = []
        if self.on_end is not None:
            self.on_end()


# Those that wait for more. A stream that the application has let go of can be one: in
# many versions of the clients it stays until Python next collects its garbage.
_open: set[_StreamedAnswer] = set()


def end_open_streams() -> None:
    """End the spans that wait for a stream, which can't be sent after a shutdown."""
    for answer in tuple(_open):
        answer.end(interrupted=True)


def _follow(answer: _StreamedAnswer, response: Any) -> None:
    """Listen in on the stream a call returned, without taking its place.

    The application keeps the client's own object. What changes is the iterator
    inside, which every way of reading a stream goes through, on both clients and
    in the helpers built on them.
    """
    try:
        stream = response.parse() if _is_raw(response) else response
        # Anthropic's helper reads the client's stream, which is in here.
        stream = getattr(stream, "_raw_stream", stream)
        events = stream._iterator
        listening = (_alisten if hasattr(events, "__anext__") else _listen)(
            events, answer
        )
        stream._iterator = listening
        _end_when_closed(answer, stream.response, listening)
        # And when nobody reads it, closes it or keeps it.
        weakref.finalize(stream, answer.end, interrupted=True)
        _open.add(answer)
    except Exception:  # noqa: BLE001 — not a stream this module knows
        _log.debug("obstack could not follow the stream", exc_info=True)
        answer.end()


def _listen(events: Iterator[Any], answer: _StreamedAnswer) -> Iterator[Any]:
    try:
        for event in events:
            answer.hear(event)
            yield event
            # Not kept while waiting for the next one, which can take long.
            del event
        answer.end()
    except Exception as error:
        answer.fail(error)
        raise
    finally:
        answer.end(interrupted=True)


async def _alisten(
    events: AsyncIterator[Any], answer: _StreamedAnswer
) -> AsyncIterator[Any]:
    try:
        async for event in events:
            answer.hear(event)
            yield event
            del event
        answer.end()
    except Exception as error:
        answer.fail(error)
        raise
    finally:
        answer.end(interrupted=True)
        # Closing this generator has to close the client's, which nothing else
        # refers to any more.
        close = getattr(events, "aclose", None)
        if close is not None:
            await close()


def _end_when_closed(answer: _StreamedAnswer, response: Any, listening: Any) -> None:
    """End the span when the application closes a stream before its last event.

    Every way to do that closes the HTTP response, and only some of them close the
    iterator. The client closes the response as well, on its way to the last events;
    then the iterator is running, and will end the span itself.
    """
    name = "aclose" if hasattr(listening, "__anext__") else "close"
    running = "ag_running" if name == "aclose" else "gi_running"
    close = getattr(response, name)
    # Weak, because the iterator can lead back to the stream, and the finalizer that
    # waits for the stream to go leads here.
    iterator = weakref.ref(listening)

    @functools.wraps(close)
    def closing(*args: Any, **kwargs: Any) -> Any:
        if not getattr(iterator(), running, False):
            answer.end(interrupted=True)
        return close(*args, **kwargs)

    setattr(response, name, closing)
    # The response would otherwise hold on to itself, and to the request in it.
    answer.on_end = functools.partial(vars(response).pop, name, None)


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


def _span(
    tracer: Tracer,
    system: str,
    kwargs: dict[str, Any],
    messages: Messages,
    outlives_block: bool = False,
) -> Scope:
    model = kwargs.get("model")
    attributes: dict[str, Any] = {GEN_AI_SYSTEM: system}
    if model:
        attributes[GEN_AI_REQUEST_MODEL] = model
    prompt = _prompt(messages(kwargs))
    if prompt is not None:
        attributes[GEN_AI_PROMPT] = prompt
    # CLIENT because the span covers a call leaving this process for a model
    # provider; `chat <model>` is the span name the GenAI conventions specify and
    # the one demo/agent-app already produces, so an obstack trace reads the same
    # whichever produced it.
    return Scope(
        _name(model),
        SpanKind.CLIENT,
        attributes,
        tracer=tracer,
        outlives_block=outlives_block,
    )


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


def _record(scope: Scope, model: Any, read: Reader, response: Any) -> None:
    if _is_raw(response):
        try:
            response = response.parse()
        except Exception as error:  # noqa: BLE001 — the application's own will raise it
            scope.fail(f"{type(error).__name__}: {error}", error)
            _record_refused(scope, model, read, error)
            return
    try:
        completion = read(response)
    except Exception:  # noqa: BLE001
        # A provider that changed its response shape costs the response half of
        # the attributes. It does not cost the caller their answer.
        _log.warning("obstack could not read the provider response", exc_info=True)
        return
    _describe(scope, model, completion)


def _record_refused(scope: Scope, model: Any, read: Reader, error: Exception) -> None:
    """The answer in an error, which OpenAI's `parse` raises when it was cut short.

    The provider counted it like any other.
    """
    answer = getattr(error, "completion", None)
    if answer is not None:
        _record(scope, model, read, answer)


def _describe(scope: Scope, model: Any, completion: Completion) -> None:
    scope.set(GEN_AI_RESPONSE_MODEL, completion.model or model)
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
