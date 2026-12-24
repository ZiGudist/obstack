"""The Responses API gives the LLM span that chat completions give, however it is called.

One call is one span: plain or streamed, sync or async, also when the client tries
again. And the application gets what it would have got without obstack, which is why
the streamed tests compare with a client nobody instrumented.
"""

from __future__ import annotations

import asyncio
import gc
import inspect
import json
from typing import Any, Callable

import fake_provider
import openai
import pytest
from opentelemetry import trace
from opentelemetry.trace import SpanKind, StatusCode

from obstack.instrumentation import OpenAIInstrumentor

pytest.importorskip("openai.resources.responses", reason="new in openai 1.66")

INSTRUCTIONS = "You are the obstack test agent."
QUESTION = "Why did checkout p99 latency jump?"
ASKED = {"instructions": INSTRUCTIONS, "input": QUESTION}
# One array of messages, whatever the parameters are called: what obstack-js sends.
PROMPT = json.dumps(
    [
        {"role": "system", "content": INSTRUCTIONS},
        {"role": "user", "content": QUESTION},
    ]
)

EXPECTED_ATTRIBUTES = {
    "gen_ai.system": "openai",
    "gen_ai.request.model": fake_provider.OPENAI_MODEL,
    "gen_ai.response.model": fake_provider.OPENAI_MODEL,
    "gen_ai.prompt": PROMPT,
    "gen_ai.completion": fake_provider.OPENAI_ANSWER,
    "gen_ai.usage.input_tokens": fake_provider.OPENAI_INPUT_TOKENS,
    "gen_ai.usage.output_tokens": fake_provider.OPENAI_OUTPUT_TOKENS,
    # The Responses API has no finish reason. Its status is what says how it ended.
    "gen_ai.response.finish_reasons": ("completed",),
}
FIRST_CHUNK = "gen_ai.response.time_to_first_chunk"
TOKENS = {name for name in EXPECTED_ATTRIBUTES if name.startswith("gen_ai.usage.")}


@pytest.fixture
def client(provider_url: str) -> openai.OpenAI:
    OpenAIInstrumentor().instrument()
    return _client(openai.OpenAI, provider_url)


@pytest.fixture
def async_client(provider_url: str) -> openai.AsyncOpenAI:
    OpenAIInstrumentor().instrument()
    return _client(openai.AsyncOpenAI, provider_url)


def _client(cls: Any, provider_url: str, **options: Any) -> Any:
    options = {"max_retries": 0, **options}
    return cls(
        api_key=fake_provider.API_KEY, base_url=f"{provider_url}/v1", **options
    )


# Every way to make a call, as a function from a client and the parameters to what
# the application ends up with: the text, or the events of a stream.


def create(client, **asked):
    return client.responses.create(**asked).output_text


def raw(client, **asked):
    return client.responses.with_raw_response.create(**asked).parse().output_text


def parse(client, **asked):
    return client.responses.parse(**asked).output_text


def stream(client, **asked):
    with client.responses.create(**asked, stream=True) as events:
        return [event.to_dict(warnings=False) for event in events]


def stream_by_next(client, **asked):
    events, seen = client.responses.create(**asked, stream=True), []
    while (event := next(events, None)) is not None:
        seen.append(event.to_dict(warnings=False))
    return seen


def raw_stream(client, **asked):
    response = client.responses.with_raw_response.create(**asked, stream=True)
    return [event.to_dict(warnings=False) for event in response.parse()]


def unread_stream(client, **asked):
    responses = client.responses.with_streaming_response
    with responses.create(**asked, stream=True) as response:
        return [event.to_dict(warnings=False) for event in response.parse()]


def helper(client, **asked):
    with client.responses.stream(**asked) as events:
        seen = [event.to_dict(warnings=False) for event in events]
        assert events.get_final_response().id == "resp_obstack_fake"
        return seen


async def async_create(client, **asked):
    return (await client.responses.create(**asked)).output_text


async def async_raw(client, **asked):
    response = await client.responses.with_raw_response.create(**asked)
    return response.parse().output_text


async def async_parse(client, **asked):
    return (await client.responses.parse(**asked)).output_text


async def async_stream(client, **asked):
    async with await client.responses.create(**asked, stream=True) as events:
        return [event.to_dict(warnings=False) async for event in events]


async def async_unread_stream(client, **asked):
    responses = client.responses.with_streaming_response
    async with responses.create(**asked, stream=True) as response:
        return [event.to_dict(warnings=False) async for event in await response.parse()]


async def async_helper(client, **asked):
    async with client.responses.stream(**asked) as events:
        seen = [event.to_dict(warnings=False) async for event in events]
        assert (await events.get_final_response()).id == "resp_obstack_fake"
        return seen


PLAIN = [create, raw, parse, async_create, async_raw, async_parse]
STREAMED = [
    *(stream, stream_by_next, raw_stream, unread_stream, helper),
    *(async_stream, async_unread_stream, async_helper),
]


@pytest.fixture
def ask(provider_url: str) -> Callable[..., Any]:
    """Make one call with a new client of the kind it needs."""

    def ask(call: Callable[..., Any], *, max_retries: int = 0, **asked: Any) -> Any:
        asked = {"model": fake_provider.OPENAI_MODEL, **ASKED, **asked}
        if not inspect.iscoroutinefunction(call):
            return call(
                _client(openai.OpenAI, provider_url, max_retries=max_retries), **asked
            )

        async def in_a_loop() -> Any:
            async with _client(
                openai.AsyncOpenAI, provider_url, max_retries=max_retries
            ) as client:
                return await call(client, **asked)

        return asyncio.run(in_a_loop())

    return ask


@pytest.mark.parametrize("call", PLAIN)
def test_a_call_is_one_span_with_the_d8_attributes(call, ask, spans) -> None:
    OpenAIInstrumentor().instrument()

    assert ask(call) == fake_provider.OPENAI_ANSWER

    span = _one_span(spans)
    assert span.name == f"chat {fake_provider.OPENAI_MODEL}"
    assert span.kind is SpanKind.CLIENT
    assert dict(span.attributes) == EXPECTED_ATTRIBUTES
    assert span.events == ()


@pytest.mark.parametrize("call", STREAMED)
def test_a_streamed_call_is_the_same_span(call, ask, spans, caplog) -> None:
    expected = ask(call)
    assert spans.get_finished_spans() == ()
    OpenAIInstrumentor().instrument()

    assert ask(call) == expected

    assert expected[-1]["type"] == "response.completed"
    span = _one_span(spans)
    assert span.name == f"chat {fake_provider.OPENAI_MODEL}"
    assert span.kind is SpanKind.CLIENT
    attributes = dict(span.attributes)
    assert attributes.pop(FIRST_CHUNK) > 0
    assert attributes == EXPECTED_ATTRIBUTES
    assert span.events == ()
    assert caplog.records == []


def test_a_stream_is_the_client_s_own_object(client, spans) -> None:
    events = client.responses.create(
        model=fake_provider.OPENAI_MODEL, input=QUESTION, stream=True
    )

    assert type(events) is openai.Stream
    # Reading can stop and go on, as it can without obstack.
    for event in events:
        assert event.type == "response.created"
        break
    assert spans.get_finished_spans() == ()
    assert [event.type for event in events][-1] == "response.completed"
    _one_span(spans)


@pytest.mark.parametrize("call", [create, stream, async_create, async_stream])
def test_a_call_the_client_tries_again_is_one_span(call, ask, spans) -> None:
    OpenAIInstrumentor().instrument()

    assert ask(call, model=fake_provider.FLAKY_MODEL, max_retries=2)

    span = _one_span(spans)
    assert span.status.status_code is StatusCode.UNSET
    assert TOKENS <= set(span.attributes)


@pytest.mark.parametrize("call", [create, parse, stream, helper])
def test_the_input_count_holds_the_cached_tokens(call, ask, spans) -> None:
    OpenAIInstrumentor().instrument()
    ask(call, model=fake_provider.CACHED_MODEL)

    attributes = _one_span(spans).attributes
    assert {name: value for name, value in attributes.items() if ".usage." in name} == {
        "gen_ai.usage.input_tokens": fake_provider.OPENAI_INPUT_TOKENS
        + fake_provider.CACHE_READ_TOKENS
        + fake_provider.CACHE_WRITE_TOKENS,
        "gen_ai.usage.output_tokens": fake_provider.OPENAI_OUTPUT_TOKENS,
        "gen_ai.usage.cache_read.input_tokens": fake_provider.CACHE_READ_TOKENS,
        "gen_ai.usage.cache_creation.input_tokens": fake_provider.CACHE_WRITE_TOKENS,
    }


@pytest.mark.parametrize("call", [create, stream])
def test_a_turn_that_is_only_a_tool_call_has_no_text(call, ask, spans) -> None:
    """As for chat completions: the completion is what the assistant said."""
    OpenAIInstrumentor().instrument()
    ask(call, model=fake_provider.TOOL_MODEL)

    attributes = _one_span(spans).attributes
    assert attributes["gen_ai.completion"] == ""
    assert TOKENS <= set(attributes)
    # Its name and arguments are an answer all the same.
    assert (FIRST_CHUNK in attributes) is (call is stream)


def test_the_prompt_holds_what_the_application_sent(client, spans) -> None:
    """The next turn of a conversation, built the way OpenAI documents it."""
    asked = {"role": "user", "content": QUESTION}
    turn = client.responses.create(model=fake_provider.TOOL_MODEL, input=[asked])
    spans.clear()
    output = {
        "type": "function_call_output",
        "call_id": turn.output[0].call_id,
        "output": "p99 is 2.1 s",
    }
    client.responses.create(
        model=fake_provider.OPENAI_MODEL, input=[asked, *turn.output, output]
    )

    assert json.loads(_one_span(spans).attributes["gen_ai.prompt"]) == [
        asked,
        {
            "id": "fc_obstack_fake",
            "type": "function_call",
            "call_id": "call_obstack_fake",
            "name": "look_up",
            "arguments": '{"what":"p99"}',
            "status": "completed",
        },
        output,
    ]


def test_a_call_without_instructions_has_only_the_question(client, spans) -> None:
    # The helper hands every parameter on, those the application left out as well.
    with client.responses.stream(
        model=fake_provider.OPENAI_MODEL, input=QUESTION
    ) as events:
        events.until_done()

    assert _one_span(spans).attributes["gen_ai.prompt"] == json.dumps(
        [{"role": "user", "content": QUESTION}]
    )


def test_a_background_call_has_no_tokens_yet(client, spans, caplog) -> None:
    client.responses.create(model=fake_provider.BACKGROUND_MODEL, **ASKED)

    attributes = _one_span(spans).attributes
    assert attributes["gen_ai.response.finish_reasons"] == ("queued",)
    # Not zero of them, which would be a count.
    assert not TOKENS & set(attributes)
    assert caplog.records == []


def test_nobody_knows_whether_all_the_lines_were_read(client, spans) -> None:
    responses = client.responses.with_streaming_response
    with responses.create(
        model=fake_provider.OPENAI_MODEL, input=QUESTION, stream=True
    ) as response:
        assert list(response.iter_lines())

    assert "gen_ai.response.finish_reasons" not in _one_span(spans).attributes


def test_an_answer_left_unread_is_not_recorded(client, spans) -> None:
    """The gap chat completions have: the body is the application's to read."""
    responses = client.responses.with_streaming_response
    with responses.create(model=fake_provider.OPENAI_MODEL, **ASKED) as response:
        assert response.parse().output_text == fake_provider.OPENAI_ANSWER

    assert spans.get_finished_spans() == ()


@pytest.mark.parametrize(
    "call", [create, parse, stream, helper, async_create, async_stream, async_helper]
)
def test_a_refused_call_reaches_the_caller_and_the_span(call, ask, spans) -> None:
    OpenAIInstrumentor().instrument()
    with pytest.raises(openai.InternalServerError):
        ask(call, model=fake_provider.FAILING_MODEL)

    span = _one_span(spans)
    assert span.status.status_code is StatusCode.ERROR
    assert [event.name for event in span.events] == ["exception"]
    assert span.attributes["gen_ai.prompt"] == PROMPT
    assert "gen_ai.completion" not in span.attributes


@pytest.mark.parametrize("call", [stream, async_stream])
def test_a_stream_that_breaks_off_raises_what_it_raised_before(
    call, ask, spans
) -> None:
    with pytest.raises(Exception) as before:
        ask(call, model=fake_provider.CUT_MODEL)
    OpenAIInstrumentor().instrument()
    with pytest.raises(Exception) as after:
        ask(call, model=fake_provider.CUT_MODEL)
    assert type(after.value) is type(before.value)

    span = _one_span(spans)
    assert span.status.status_code is StatusCode.ERROR
    assert [event.name for event in span.events] == ["exception"]
    # What the application got before it broke, and no invented count.
    assert span.attributes["gen_ai.completion"] == fake_provider.OPENAI_ANSWER
    assert "gen_ai.response.finish_reasons" not in span.attributes
    assert not TOKENS & set(span.attributes)


def test_an_error_in_the_stream_is_an_error_on_the_span(ask, spans) -> None:
    OpenAIInstrumentor().instrument()

    if ask(stream, model=fake_provider.ERROR_EVENT_MODEL)[-1].get("type") != "error":
        pytest.skip("this openai version does not know the event")

    span = _one_span(spans)
    assert span.status.status_code is StatusCode.ERROR
    assert fake_provider.STREAM_ERROR in span.status.description


# Applications stop reading: the user closed the page, or enough has been said.


def leave_stream(client, **asked):
    with client.responses.create(**asked, stream=True) as events:
        return _until_text(events), events


def leave_helper(client, **asked):
    with client.responses.stream(**asked) as events:
        return _until_text(events), events


def drop_stream(client, **asked):
    return _until_text(client.responses.create(**asked, stream=True)), None


def _until_text(events):
    for event in events:
        if event.type == "response.output_text.delta":
            return event.delta


async def async_leave_stream(client, **asked):
    async with await client.responses.create(**asked, stream=True) as events:
        return await _async_until_text(events), events


async def async_leave_helper(client, **asked):
    async with client.responses.stream(**asked) as events:
        return await _async_until_text(events), events


async def _async_until_text(events):
    async for event in events:
        if event.type == "response.output_text.delta":
            return event.delta


@pytest.mark.parametrize(
    "call",
    [
        *(leave_stream, leave_helper, drop_stream),
        *(async_leave_stream, async_leave_helper),
    ],
)
def test_a_stream_nobody_finished_is_one_span_without_counts(call, ask, spans) -> None:
    OpenAIInstrumentor().instrument()

    text, held = ask(call)

    assert text == fake_provider.STREAMED_TEXT[0]
    if held is None:
        gc.collect()
    # Already there while the application still holds the stream.
    span = _one_span(spans)
    assert span.status.status_code is StatusCode.UNSET
    assert span.attributes["gen_ai.completion"] == text
    assert span.attributes["gen_ai.response.finish_reasons"] == ("interrupted",)
    assert span.attributes["gen_ai.response.model"] == fake_provider.OPENAI_MODEL
    assert not TOKENS & set(span.attributes)
    del held
    gc.collect()
    _one_span(spans)


def test_reading_a_closed_stream_is_the_application_s_error_only(
    client, spans, caplog
) -> None:
    events = client.responses.create(
        model=fake_provider.OPENAI_MODEL, input=QUESTION, stream=True
    )
    next(events)
    events.close()
    try:
        list(events)
    except Exception:  # what it raises, if anything, is up to the client's version
        pass

    span = _one_span(spans)
    assert span.status.status_code is StatusCode.UNSET
    # The first event only says that the response was created.
    assert FIRST_CHUNK not in span.attributes
    assert caplog.records == []


def test_a_stream_nobody_read_is_one_span(client, spans) -> None:
    client.responses.create(
        model=fake_provider.OPENAI_MODEL, input=QUESTION, stream=True
    )
    gc.collect()

    attributes = _one_span(spans).attributes
    assert attributes["gen_ai.response.finish_reasons"] == ("interrupted",)
    assert not TOKENS & set(attributes)


def test_what_runs_between_the_events_is_not_part_of_the_call(client, spans) -> None:
    for _ in client.responses.create(
        model=fake_provider.OPENAI_MODEL, input=QUESTION, stream=True
    ):
        assert not trace.get_current_span().get_span_context().is_valid


def test_uninstrument_removes_the_span(client, spans) -> None:
    OpenAIInstrumentor().uninstrument()
    for call in (create, parse, stream):
        call(client, model=fake_provider.OPENAI_MODEL, input=QUESTION)

    assert spans.get_finished_spans() == ()


def _one_span(spans):
    finished = spans.get_finished_spans()
    assert len(finished) == 1, f"expected one LLM span, got {len(finished)}"
    return finished[0]
