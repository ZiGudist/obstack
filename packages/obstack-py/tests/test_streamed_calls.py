"""A streamed chat completion or Anthropic message gives the span the plain call gives.

And the time until the answer began, which a plain call cannot tell.

That is as far as the stream goes. A provider can leave the token counts out, OpenAI
unless the application asks for them, and an application can stop reading before they
come. Then the span has what did arrive, and no count that did not.

As for the Responses API, the application gets what it would have got without obstack.
"""

from __future__ import annotations

import asyncio
import gc
import inspect
import json
from typing import Any, Callable

import anthropic
import fake_provider
import httpx
import openai
import pytest
from openai.resources.chat.completions import Completions
from opentelemetry import trace
from opentelemetry.trace import SpanKind, StatusCode

from obstack._span import Scope
from obstack.instrumentation import AnthropicInstrumentor, OpenAIInstrumentor

MESSAGES = [{"role": "user", "content": "Why did checkout p99 latency jump?"}]

WITH_COUNTS: dict[str, Any] = {"stream_options": {"include_usage": True}}
if "stream_options" not in inspect.signature(Completions.create).parameters:
    # How an application passes what its version of the client does not know.
    WITH_COUNTS = {"extra_body": WITH_COUNTS}

FINISH = "gen_ai.response.finish_reasons"
FIRST_CHUNK = "gen_ai.response.time_to_first_chunk"
HOUR = "anthropic.usage.cache_creation.ephemeral_1h_input_tokens"


# Every way to stream an answer, as a function from a client and the parameters to
# the events the application gets.


def chat(client, **asked):
    return _dumped(client.chat.completions.create(**asked, stream=True))


def chat_by_next(client, **asked):
    chunks, seen = client.chat.completions.create(**asked, stream=True), []
    while (chunk := next(chunks, None)) is not None:
        seen.append(chunk)
    return _dumped(seen)


def chat_raw(client, **asked):
    completions = client.chat.completions.with_raw_response
    return _dumped(completions.create(**asked, stream=True).parse())


def chat_helper(client, **asked):
    with _helper(client)(**asked) as events:
        return _dumped(events)


async def async_chat(client, **asked):
    chunks = await client.chat.completions.create(**asked, stream=True)
    return _dumped([chunk async for chunk in chunks])


async def async_chat_raw(client, **asked):
    completions = client.chat.completions.with_raw_response
    chunks = (await completions.create(**asked, stream=True)).parse()
    return _dumped([chunk async for chunk in chunks])


async def async_chat_helper(client, **asked):
    async with _helper(client)(**asked) as events:
        return _dumped([event async for event in events])


def message(client, **asked):
    with client.messages.create(**asked, stream=True) as events:
        return _dumped(events)


def message_raw(client, **asked):
    messages = client.messages.with_raw_response
    return _dumped(messages.create(**asked, stream=True).parse())


def message_helper(client, **asked):
    with client.messages.stream(**asked) as events:
        seen = _dumped(events)
        assert events.get_final_message().id == "msg_obstack_fake"
        return seen


def message_final(client, **asked):
    with client.messages.stream(**asked) as events:
        return _dumped([events.get_final_message()])


async def async_message(client, **asked):
    events = await client.messages.create(**asked, stream=True)
    return _dumped([event async for event in events])


async def async_message_raw(client, **asked):
    messages = client.messages.with_raw_response
    events = (await messages.create(**asked, stream=True)).parse()
    if inspect.iscoroutine(events):
        events = await events
    return _dumped([event async for event in events])


async def async_message_helper(client, **asked):
    async with client.messages.stream(**asked) as events:
        seen = _dumped([event async for event in events])
        assert (await events.get_final_message()).id == "msg_obstack_fake"
        return seen


def _dumped(events):
    return [event.model_dump(warnings=False) for event in events]


def _helper(client):
    for completions in (client.chat.completions, client.beta.chat.completions):
        if hasattr(completions, "stream"):
            return completions.stream


def _has_helper() -> bool:
    try:
        return _helper(openai.OpenAI(api_key=fake_provider.API_KEY)) is not None
    except AttributeError:
        return False


CHAT = [chat, chat_by_next, chat_raw, async_chat, async_chat_raw]
if _has_helper():
    CHAT += [chat_helper, async_chat_helper]
MESSAGE = [
    *(message, message_raw, message_helper, message_final),
    *(async_message, async_message_raw, async_message_helper),
]


def plain(client, **asked):
    if isinstance(client, openai.OpenAI):
        return client.chat.completions.create(**asked)
    return client.messages.create(**asked)


@pytest.fixture
def ask(provider_url: str) -> Callable[..., Any]:
    """Make one call with a new client of the kind it needs."""

    def ask(
        call: Callable[..., Any], *, of: str = "", max_retries: int = 0, **asked: Any
    ) -> Any:
        options = {"api_key": fake_provider.API_KEY, "max_retries": max_retries}
        is_async = inspect.iscoroutinefunction(call)
        if "chat" in (of or call.__name__):
            cls = openai.AsyncOpenAI if is_async else openai.OpenAI
            options["base_url"] = f"{provider_url}/v1"
            asked = {"model": fake_provider.OPENAI_MODEL, **WITH_COUNTS, **asked}
        else:
            cls = anthropic.AsyncAnthropic if is_async else anthropic.Anthropic
            options["base_url"] = provider_url
            asked = {"model": fake_provider.ANTHROPIC_MODEL, "max_tokens": 64, **asked}
        asked = {"messages": MESSAGES, **asked}
        if not is_async:
            return call(cls(**options), **asked)

        async def in_a_loop() -> Any:
            async with cls(**options) as client:
                return await call(client, **asked)

        return asyncio.run(in_a_loop())

    return ask


def _instrument() -> None:
    OpenAIInstrumentor().instrument()
    AnthropicInstrumentor().instrument()


def _attributes_of_the_plain_call(ask, spans, call, **asked) -> dict[str, Any]:
    of = "chat" if call in CHAT else "message"
    # The option belongs to a stream: OpenAI refuses it on a plain call.
    if of == "chat":
        asked = {**dict.fromkeys(WITH_COUNTS), **asked}
    ask(plain, of=of, **asked)
    (span,) = spans.get_finished_spans()
    spans.clear()
    return dict(span.attributes)


@pytest.mark.parametrize("model", ["plain", fake_provider.CACHED_MODEL, "tool"])
@pytest.mark.parametrize("call", CHAT + MESSAGE)
def test_a_streamed_call_is_the_span_of_the_plain_call(
    call, model, ask, spans, caplog
) -> None:
    expected = ask(call, model=model)
    spans.clear()  # what a newer Anthropic client says about the call itself
    _instrument()

    assert ask(call, model=model) == expected

    span = _one_span(spans)
    assert span.name == f"chat {model}"
    assert span.kind is SpanKind.CLIENT
    assert span.status.status_code is StatusCode.UNSET
    assert span.events == ()
    assert caplog.records == []
    spans.clear()
    attributes = dict(span.attributes)
    took = (span.end_time - span.start_time) / 1e9
    assert 0 < attributes.pop(FIRST_CHUNK) < took + 0.1
    assert attributes == _attributes_of_the_plain_call(ask, spans, call, model=model)


def test_the_count_so_far_is_not_the_count(ask, spans) -> None:
    _instrument()
    running = {"model": fake_provider.RUNNING_MODEL}
    ask(leave_chat, **running)
    assert _counts(_one_span(spans)) == {}
    spans.clear()

    ask(chat, **running)

    attributes = _attributes(spans)
    spans.clear()
    assert attributes == _attributes_of_the_plain_call(ask, spans, chat, **running)


def test_a_count_of_nothing_is_not_a_count(ask, spans) -> None:
    """Some servers answer like OpenAI and fill in zeros."""
    _instrument()

    ask(chat, model=fake_provider.UNCOUNTED_MODEL)

    span = _one_span(spans)
    assert span.attributes["gen_ai.completion"] == fake_provider.OPENAI_ANSWER
    assert _counts(span) == {}


@pytest.mark.parametrize("call", [message, message_helper, async_message])
def test_the_last_counts_are_the_totals(call, ask, spans) -> None:
    """Input counts grow while a message searches the web. They do not add up."""
    _instrument()
    ask(call, model=fake_provider.SEARCH_MODEL)

    attributes = _attributes(spans)
    spans.clear()
    assert attributes["gen_ai.usage.input_tokens"] == (
        fake_provider.ANTHROPIC_INPUT_TOKENS
        + fake_provider.FOUND_TOKENS
        + fake_provider.CACHE_READ_TOKENS
        + fake_provider.CACHE_WRITE_TOKENS
        + fake_provider.FOUND_CACHED_TOKENS
    )
    # Nothing in the stream says how long the rest of the write is kept.
    expected = _attributes_of_the_plain_call(
        ask, spans, call, model=fake_provider.SEARCH_MODEL
    )
    assert expected.pop(HOUR) == fake_provider.CACHE_WRITE_1H_TOKENS
    assert attributes == expected


@pytest.mark.parametrize("call", CHAT)
def test_a_chat_stream_that_was_not_asked_for_counts_has_none(
    call, ask, spans, caplog
) -> None:
    unasked = dict.fromkeys(WITH_COUNTS)
    expected = ask(call, **unasked)
    _instrument()

    assert ask(call, **unasked) == expected

    # Nor did the application get anything it had not asked for.
    assert not any(event.get("usage") for event in expected)
    attributes = _attributes(spans)
    assert caplog.records == []
    spans.clear()
    of_the_plain_call = _attributes_of_the_plain_call(ask, spans, call)
    assert attributes == {
        k: v for k, v in of_the_plain_call.items() if ".usage." not in k
    }


def test_a_stream_is_the_client_s_own_object(provider_url, spans) -> None:
    _instrument()
    options = {"api_key": fake_provider.API_KEY, "base_url": provider_url}
    events = anthropic.Anthropic(**options).messages.create(
        model=fake_provider.ANTHROPIC_MODEL,
        max_tokens=64,
        messages=MESSAGES,
        stream=True,
    )

    assert type(events) is anthropic.Stream
    # Reading can stop and go on, as it can without obstack.
    for event in events:
        assert event.type == "message_start"
        break
    assert spans.get_finished_spans() == ()
    assert [event.type for event in events][-1] == "message_stop"
    _one_span(spans)


@pytest.mark.parametrize(
    "call", [chat, async_chat, message, message_helper, async_message_helper]
)
def test_a_call_the_client_tries_again_is_one_span(call, ask, spans) -> None:
    _instrument()

    assert ask(call, model=fake_provider.FLAKY_MODEL, max_retries=2)

    span = _one_span(spans)
    assert span.status.status_code is StatusCode.UNSET
    assert span.attributes["gen_ai.usage.output_tokens"] > 0


@pytest.mark.parametrize("call", CHAT + MESSAGE)
def test_a_refused_call_is_the_error_of_the_plain_call(call, ask, spans) -> None:
    _instrument()
    with pytest.raises((openai.InternalServerError, anthropic.InternalServerError)):
        ask(call, model=fake_provider.FAILING_MODEL)

    span = _one_span(spans)
    assert span.status.status_code is StatusCode.ERROR
    assert [event.name for event in span.events] == ["exception"]
    assert span.attributes["gen_ai.prompt"] == json.dumps(MESSAGES)
    assert "gen_ai.completion" not in span.attributes


@pytest.mark.parametrize(
    "model", [fake_provider.CUT_MODEL, fake_provider.ERROR_EVENT_MODEL]
)
@pytest.mark.parametrize("call", CHAT + MESSAGE)
def test_a_stream_that_breaks_off_raises_what_it_raised_before(
    call, model, ask, spans
) -> None:
    with pytest.raises(Exception) as before:
        ask(call, model=model)
    spans.clear()
    _instrument()
    with pytest.raises(Exception) as after:
        ask(call, model=model)
    assert type(after.value) is type(before.value)
    assert str(after.value) == str(before.value)

    span = _one_span(spans)
    assert span.status.status_code is StatusCode.ERROR
    assert [event.name for event in span.events] == ["exception"]
    _says_what_was_heard(span, call, "".join(_texts(call)))
    # The status says so. No finish reason came, and none is made up.
    assert FINISH not in span.attributes


# Applications stop reading: the user closed the page, or enough has been said.


def leave_chat(client, **asked):
    chunks = client.chat.completions.create(**asked, stream=True)
    text = next(text for chunk in chunks if (text := _text(chunk)))
    chunks.response.close()
    return text, chunks


def drop_chat(client, **asked):
    chunks = client.chat.completions.create(**asked, stream=True)
    return next(text for chunk in chunks if (text := _text(chunk))), None


async def async_leave_chat(client, **asked):
    chunks = await client.chat.completions.create(**asked, stream=True)
    async for chunk in chunks:
        if text := _text(chunk):
            await chunks.response.aclose()
            return text, chunks


def leave_message(client, **asked):
    with client.messages.create(**asked, stream=True) as events:
        return next(text for event in events if (text := _text(event))), events


def leave_message_helper(client, **asked):
    with client.messages.stream(**asked) as events:
        return next(text for text in events.text_stream if text), events


def drop_message(client, **asked):
    events = client.messages.create(**asked, stream=True)
    return next(text for event in events if (text := _text(event))), None


async def async_leave_message(client, **asked):
    async with await client.messages.create(**asked, stream=True) as events:
        async for event in events:
            if text := _text(event):
                return text, events


async def async_leave_message_helper(client, **asked):
    async with client.messages.stream(**asked) as events:
        async for text in events.text_stream:
            return text, events


def _text(event: Any) -> str | None:
    if hasattr(event, "choices"):
        return event.choices[0].delta.content if event.choices else None
    return getattr(getattr(event, "delta", None), "text", None)


def _texts(call: Callable[..., Any]) -> tuple[str, str]:
    if "chat" in call.__name__:
        return fake_provider.STREAMED_TEXT
    answer = fake_provider.ANTHROPIC_ANSWER
    return answer[:20], answer[20:]


@pytest.mark.parametrize(
    "call",
    [
        *(leave_chat, drop_chat, async_leave_chat),
        *(leave_message, leave_message_helper, drop_message),
        *(async_leave_message, async_leave_message_helper),
    ],
)
def test_a_stream_nobody_finished_is_one_span(call, ask, spans, caplog) -> None:
    _instrument()

    text, held = ask(call)

    assert text == _texts(call)[0]
    if held is None:
        gc.collect()
    # Already there while the application still holds the stream.
    span = _one_span(spans)
    assert span.status.status_code is StatusCode.UNSET
    assert span.attributes[FINISH] == ("interrupted",)
    _says_what_was_heard(span, call, text)
    del held
    gc.collect()
    _one_span(spans)
    assert caplog.records == []


@pytest.mark.parametrize("call", [chat, message])
def test_a_stream_nobody_read_is_one_span(call, ask, spans, monkeypatch) -> None:
    _instrument()
    monkeypatch.setitem(globals(), "_dumped", lambda events: None)

    ask(call)
    gc.collect()

    span = _one_span(spans)
    assert span.status.status_code is StatusCode.UNSET
    assert span.attributes[FINISH] == ("interrupted",)
    assert not {"gen_ai.completion", FIRST_CHUNK} & set(span.attributes)
    assert _counts(span) == {}
    # It took as long as the provider needed to begin.
    assert span.end_time > span.start_time


@pytest.mark.parametrize("model", ["plain", "tool"])
def test_the_first_chunk_is_the_first_that_says_something(model, ask, spans) -> None:
    """Not the event that opens the message, nor the one that opens an empty block."""
    _instrument()
    seen = []

    def one_by_one(client, **asked):
        for event in client.messages.create(**asked, stream=True):
            (span,) = opened
            seen.append((event.type, FIRST_CHUNK in span.attributes))

    opened: list[Any] = []
    started = Scope.__enter__
    with pytest.MonkeyPatch.context() as patch:
        patch.setattr(
            Scope,
            "__enter__",
            lambda scope: (started(scope), opened.append(scope.span))[0],
        )
        ask(one_by_one, of="message", model=model)

    # A tool call begins with its name.
    first = "content_block_start" if model == "tool" else "content_block_delta"
    assert next(event for event, there in seen if there) == first
    assert seen[0] == ("message_start", False)


@pytest.mark.parametrize(
    ("delta", "is_output"),
    [
        ({"role": "assistant", "content": ""}, False),
        ({"content": "p99"}, True),
        ({"refusal": "No."}, True),
        ({"reasoning_content": "Hm."}, True),
        ({"tool_calls": [{"index": 0, "id": "call_1"}]}, False),
        ({"tool_calls": [{"index": 0, "function": {"name": "look_up"}}]}, True),
    ],
)
def test_what_says_something_in_a_chat_chunk(delta, is_output, spans) -> None:
    chunk = {"id": "1", "model": "m", "choices": [{"index": 0, "delta": delta}]}
    with httpx.Client(
        transport=httpx.MockTransport(
            lambda _: httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                text=f"data: {json.dumps(chunk)}\n\ndata: [DONE]\n\n",
            )
        )
    ) as http_client:
        _instrument()
        list(
            openai.OpenAI(
                api_key=fake_provider.API_KEY, http_client=http_client
            ).chat.completions.create(model="m", messages=MESSAGES, stream=True)
        )

    attributes = _one_span(spans).attributes
    assert (FIRST_CHUNK in attributes) is is_output
    # Read to its end, so it was not interrupted, whatever the provider left out.
    assert FINISH not in attributes


def test_a_finish_reason_that_came_stays(ask, spans) -> None:
    """Many applications stop at it, just before the chunk with the counts."""
    _instrument()

    def until_finished(client, **asked):
        for chunk in client.chat.completions.create(**asked, stream=True):
            if chunk.choices[0].finish_reason:
                break

    ask(until_finished, of="chat")
    gc.collect()

    span = _one_span(spans)
    assert span.attributes[FINISH] == ("stop",)
    assert span.attributes["gen_ai.completion"] == fake_provider.OPENAI_ANSWER
    assert _counts(span) == {}


@pytest.mark.parametrize("of", ["chat", "message"])
def test_a_body_the_application_reads_itself_is_one_span(of, ask, spans) -> None:
    _instrument()

    def unread(read):
        def call(client, **asked):
            resource = client.chat.completions if of == "chat" else client.messages
            if not hasattr(resource, "with_streaming_response"):
                pytest.skip("this version of the client cannot leave a body unread")
            create = resource.with_streaming_response.create
            with create(**asked, stream=True) as response:
                return list(read(response))

        return call

    assert ask(unread(lambda response: response.parse()), of=of)
    attributes = _attributes(spans)
    spans.clear()
    call = chat if of == "chat" else message
    assert attributes == _attributes_of_the_plain_call(ask, spans, call)

    # Nobody but the application knows what the lines said, or that they were all read.
    assert ask(unread(lambda response: response.iter_lines()), of=of)
    span = _one_span(spans)
    assert span.status.status_code is StatusCode.UNSET
    assert not {FINISH, FIRST_CHUNK, "gen_ai.completion"} & set(span.attributes)
    assert _counts(span) == {}


@pytest.mark.parametrize("of", ["chat", "message"])
def test_what_runs_between_the_events_is_not_part_of_the_call(of, ask, spans) -> None:
    _instrument()

    def streamed(client, **asked):
        resource = client.chat.completions if of == "chat" else client.messages
        for _ in resource.create(**asked, stream=True):
            assert not trace.get_current_span().get_span_context().is_valid

    ask(streamed, of=of)
    _one_span(spans)


@pytest.mark.parametrize("call", [chat, message, message_helper, async_message_helper])
def test_uninstrument_removes_the_span(call, ask, spans) -> None:
    _instrument()
    OpenAIInstrumentor().uninstrument()
    AnthropicInstrumentor().uninstrument()

    assert ask(call)

    # Anthropic's own span is back where that version has one; obstack's is gone.
    scopes = {span.instrumentation_scope.name for span in spans.get_finished_spans()}
    assert "obstack" not in scopes


def _says_what_was_heard(span, call, text: str) -> None:
    """The text so far, and of the counts those that have been sent."""
    assert span.attributes["gen_ai.completion"] == text
    if "chat" in call.__name__:
        assert _counts(span) == {}
    else:
        # Not the output count of the first event, which is a placeholder.
        assert _counts(span) == {
            "gen_ai.usage.input_tokens": fake_provider.ANTHROPIC_INPUT_TOKENS
        }


def _attributes(spans) -> dict[str, Any]:
    """Of the one span there is, without the attribute only a stream has."""
    attributes = dict(_one_span(spans).attributes)
    assert attributes.pop(FIRST_CHUNK) > 0
    return attributes


def _counts(span) -> dict[str, Any]:
    return {k: v for k, v in span.attributes.items() if ".usage." in k}


def _one_span(spans):
    finished = spans.get_finished_spans()
    assert len(finished) == 1, f"expected one LLM span, got {len(finished)}"
    assert finished[0].instrumentation_scope.name == "obstack"
    return finished[0]
