"""The beta Messages API and `parse` give the span that `api.create` gives.

One for each request, however the application gets there: the tool runner and the
threads of newer clients make several calls, and make them through the methods that
are recorded here.
"""

from __future__ import annotations

import asyncio
import importlib
import inspect
import json
from typing import Any, Callable

import anthropic
import fake_provider
import pydantic
import pytest
from opentelemetry.trace import SpanKind, StatusCode

from obstack.instrumentation import AnthropicInstrumentor

FINISH = "gen_ai.response.finish_reasons"
FIRST_CHUNK = "gen_ai.response.time_to_first_chunk"

MESSAGES = [{"role": "user", "content": "Did the last deploy change the error rate?"}]


class Cause(pydantic.BaseModel):
    cause: str


# Every way to make one call, as a function from the client's `messages` or
# `beta.messages`, here `api`, and the parameters to what the application gets.


def create(api, **asked):
    return api.create(**asked).to_dict()


def raw(api, **asked):
    return api.with_raw_response.create(**asked).parse().to_dict()


async def async_create(api, **asked):
    return (await api.create(**asked)).to_dict()


async def async_raw(api, **asked):
    answer = (await api.with_raw_response.create(**asked)).parse()
    return (await answer if inspect.iscoroutine(answer) else answer).to_dict()


def stream(api, **asked):
    return _dumped(api.create(**asked, stream=True))


def raw_stream(api, **asked):
    return _dumped(api.with_raw_response.create(**asked, stream=True).parse())


async def async_stream(api, **asked):
    return _dumped([e async for e in await api.create(**asked, stream=True)])


def helper(api, **asked):
    with api.stream(**asked) as events:
        return [*_dumped(events), events.get_final_message().id]


async def async_helper(api, **asked):
    async with api.stream(**asked) as events:
        seen = _dumped([event async for event in events])
        return [*seen, (await events.get_final_message()).id]


def parse(api, **asked):
    return api.parse(**asked, output_format=Cause).parsed_output


async def async_parse(api, **asked):
    return (await api.parse(**asked, output_format=Cause)).parsed_output


def _dumped(events):
    return [event.model_dump(warnings=False) for event in events]


PLAIN = [create, raw, async_create, async_raw]
STREAMED = [stream, raw_stream, async_stream, helper, async_helper]


@pytest.fixture
def ask(provider_url: str) -> Callable[..., Any]:
    """Make one call with a new client, on one of its ways to the Messages API."""

    def ask(call: Callable[..., Any], on: str = "beta.messages", **asked: Any) -> Any:
        is_async = inspect.iscoroutinefunction(call)
        cls = anthropic.AsyncAnthropic if is_async else anthropic.Anthropic
        client = cls(
            api_key=fake_provider.API_KEY, base_url=provider_url, max_retries=0
        )
        api: Any = client
        for name in on.split("."):
            api = getattr(api, name, None)
        _needs(api, call)
        asked = {"max_tokens": 64, "messages": MESSAGES, **asked}
        asked.setdefault("model", fake_provider.ANTHROPIC_MODEL)
        if not is_async:
            return call(api, **asked)

        async def in_a_loop() -> Any:
            async with client:
                return await call(api, **asked)

        return asyncio.run(in_a_loop())

    return ask


def _needs(api: Any, call: Callable[..., Any]) -> None:
    name = call.__name__.removeprefix("async_")
    method = {"helper": "stream", "parse": "parse", "tool_runner": "tool_runner"}
    if not hasattr(api, method.get(name, "create")):
        pytest.skip(f"anthropic {anthropic.__version__} does not have it")


def _attributes_of_create(ask, spans, **asked) -> dict[str, Any]:
    ask(create, on="messages", **asked)
    attributes = dict(_one_span(spans).attributes)
    spans.clear()
    return attributes


@pytest.mark.parametrize(
    "model",
    [
        "plain",
        fake_provider.CACHED_MODEL,
        fake_provider.TOOL_MODEL,
        fake_provider.FALLBACK_MODEL,
    ],
)
@pytest.mark.parametrize("call", PLAIN + STREAMED)
def test_a_beta_call_is_the_span_of_messages_create(
    call, model, ask, spans, caplog
) -> None:
    expected = ask(call, model=model)
    spans.clear()  # what a newer client says about the call itself
    AnthropicInstrumentor().instrument()

    assert ask(call, model=model) == expected

    span = _one_span(spans)
    assert span.name == f"chat {model}"
    assert span.kind is SpanKind.CLIENT
    assert span.status.status_code is StatusCode.UNSET
    assert span.events == ()
    assert caplog.records == []
    spans.clear()
    attributes = dict(span.attributes)
    if call in STREAMED:
        assert attributes.pop(FIRST_CHUNK) > 0
    assert attributes == _attributes_of_create(ask, spans, model=model)


@pytest.mark.parametrize("on", ["messages", "beta.messages"])
@pytest.mark.parametrize("call", PLAIN + STREAMED)
def test_a_block_nobody_knows_costs_nothing(call, on, ask, spans, caplog) -> None:
    asked = {"on": on, "model": fake_provider.BLOCKS_MODEL}
    expected = ask(call, **asked)
    spans.clear()
    AnthropicInstrumentor().instrument()

    assert ask(call, **asked) == expected

    attributes = _one_span(spans).attributes
    assert attributes["gen_ai.completion"] == fake_provider.ANTHROPIC_ANSWER
    assert _counts(attributes) == [
        fake_provider.ANTHROPIC_INPUT_TOKENS,
        fake_provider.ANTHROPIC_OUTPUT_TOKENS,
    ]
    assert attributes[FINISH] == (fake_provider.ANTHROPIC_STOP_REASON,)
    assert caplog.records == []


@pytest.mark.parametrize(
    "model", [fake_provider.COMPACTED_MODEL, fake_provider.SUMMARY_MODEL]
)
@pytest.mark.parametrize("call", PLAIN + STREAMED)
def test_a_compaction_is_part_of_what_the_call_took(call, model, ask, spans) -> None:
    """The provider bills it to the call, and leaves it out of the message's counts."""
    AnthropicInstrumentor().instrument()

    ask(call, model=model)

    attributes = _one_span(spans).attributes
    message = fake_provider.message_usage(model)
    summary = fake_provider.SUMMARY_USAGE
    names = ("cache_read_input_tokens", "cache_creation_input_tokens")
    cached = [summary[name] for name in names]
    assert _counts(attributes) == [
        message["input_tokens"] + summary["input_tokens"] + sum(cached),
        message["output_tokens"] + summary["output_tokens"],
    ]
    assert cached == [
        attributes["gen_ai.usage.cache_read.input_tokens"],
        attributes["gen_ai.usage.cache_creation.input_tokens"],
    ]
    assert attributes["anthropic.usage.cache_creation.ephemeral_1h_input_tokens"] == 5


ON = pytest.mark.parametrize("on", ["messages", "beta.messages"])


@ON
@pytest.mark.parametrize("call", [parse, async_parse])
def test_parse_gives_the_span_of_create(call, on, ask, spans, caplog) -> None:
    AnthropicInstrumentor().instrument()
    asked = {"model": fake_provider.JSON_MODEL}

    assert ask(call, on=on, **asked) == Cause(cause="the vector store")

    attributes = dict(_one_span(spans).attributes)
    spans.clear()
    assert attributes["gen_ai.completion"] == fake_provider.JSON_ANSWER
    assert attributes == _attributes_of_create(ask, spans, **asked)
    assert caplog.records == []


@ON
def test_an_answer_that_is_not_what_was_asked_for_is_an_error(on, ask, spans) -> None:
    AnthropicInstrumentor().instrument()

    with pytest.raises(pydantic.ValidationError):
        ask(parse, on=on)

    assert _one_span(spans).status.status_code is StatusCode.ERROR


@pytest.mark.parametrize("call", PLAIN + STREAMED)
def test_a_refused_call_is_an_error(call, ask, spans) -> None:
    AnthropicInstrumentor().instrument()

    with pytest.raises(anthropic.InternalServerError):
        ask(call, model=fake_provider.FAILING_MODEL)

    span = _one_span(spans)
    assert span.status.status_code is StatusCode.ERROR
    assert [event.name for event in span.events] == ["exception"]
    assert span.attributes["gen_ai.prompt"] == json.dumps(MESSAGES)


def test_a_stream_that_is_left_has_the_counts_that_came(ask, spans) -> None:
    def helper(api, **asked):
        with api.stream(**asked) as events:
            return next(text for text in events.text_stream if text)

    AnthropicInstrumentor().instrument()
    said = ask(helper)

    attributes = _one_span(spans).attributes
    assert attributes["gen_ai.completion"] == said
    assert attributes[FINISH] == ("interrupted",)
    assert _counts(attributes) == [fake_provider.ANTHROPIC_INPUT_TOKENS, None]


@pytest.mark.parametrize("streamed", [False, True])
@pytest.mark.parametrize("is_async", [False, True])
def test_a_tool_runner_is_one_span_for_each_request(
    is_async, streamed, ask, spans
) -> None:
    if not hasattr(anthropic, "beta_tool"):
        pytest.skip(f"anthropic {anthropic.__version__} has no tool runner")

    @anthropic.beta_tool
    def look_up(what: str) -> str:
        """Look it up."""
        return f"{what} is high"

    @anthropic.beta_async_tool(name="look_up")
    async def async_look_up(what: str) -> str:
        """Look it up."""
        return f"{what} is high"

    def tool_runner(api, **asked):
        runner = api.tool_runner(**asked, tools=[look_up], stream=streamed)
        turns = []
        for turn in runner:
            turns.append(turn.get_final_message() if streamed else turn)
        return turns

    async def async_tool_runner(api, **asked):
        runner = api.tool_runner(**asked, tools=[async_look_up], stream=streamed)
        turns = []
        async for turn in runner:
            turns.append(await turn.get_final_message() if streamed else turn)
        return turns

    AnthropicInstrumentor().instrument()
    before = len(fake_provider.requested)
    turns = ask(
        async_tool_runner if is_async else tool_runner,
        model=fake_provider.TOOL_RUN_MODEL,
    )

    assert [turn.stop_reason for turn in turns] == ["tool_use", "end_turn"]
    _one_span_for_each(spans, len(fake_provider.requested) - before, 2)


@pytest.mark.parametrize("is_async", [False, True])
def test_a_thread_is_one_span_for_each_request(is_async, provider_url, spans) -> None:
    """In newer clients: the provider remembers the conversation."""
    cls = anthropic.AsyncAnthropic if is_async else anthropic.Anthropic
    client = cls(api_key=fake_provider.API_KEY, base_url=provider_url, max_retries=0)
    beta = getattr(client, "beta", None)
    if not hasattr(getattr(beta, "messages", None), "thread"):
        pytest.skip(f"anthropic {anthropic.__version__} has no threads")
    AnthropicInstrumentor().instrument()
    before = len(fake_provider.requested)
    asked = {"model": fake_provider.ANTHROPIC_MODEL, "max_tokens": 64}
    say = {"role": "user", "content": "why?"}

    def talk() -> None:
        thread = client.beta.messages.thread(**asked)
        thread.send(say)
        with thread.stream(say) as events:
            events.until_done()

    async def async_talk() -> None:
        async with client:
            thread = client.beta.messages.thread(**asked)
            await thread.send(say)
            async with thread.stream(say) as events:
                await events.until_done()

    asyncio.run(async_talk()) if is_async else talk()

    _one_span_for_each(spans, len(fake_provider.requested) - before, 2)


@pytest.mark.parametrize("cloud", ["bedrock", "vertex"])
@pytest.mark.parametrize("call", [create, stream, helper, parse])
def test_the_beta_api_on_other_clouds_is_recorded(
    call, cloud, provider_url, spans
) -> None:
    """Their classes have the same methods, copied when the client was imported."""
    try:
        module = importlib.import_module(f"anthropic.lib.{cloud}._beta_messages")
    except ImportError:
        pytest.skip(f"anthropic {anthropic.__version__} has no beta API on {cloud}")
    AnthropicInstrumentor().instrument()
    client = anthropic.Anthropic(
        api_key=fake_provider.API_KEY, base_url=provider_url, max_retries=0
    )
    api = module.Messages(client)
    _needs(api, call)

    call(api, model=fake_provider.JSON_MODEL, max_tokens=64, messages=MESSAGES)

    attributes = _one_span(spans).attributes
    assert attributes["gen_ai.completion"] == fake_provider.JSON_ANSWER


@pytest.mark.parametrize("call", [create, stream, helper, parse])
def test_uninstrument_removes_the_span(call, ask, spans) -> None:
    AnthropicInstrumentor().instrument()
    AnthropicInstrumentor().uninstrument()

    ask(call, model=fake_provider.JSON_MODEL)

    assert "obstack" not in {
        span.instrumentation_scope.name for span in spans.get_finished_spans()
    }


def _counts(attributes) -> list[int | None]:
    names = ("gen_ai.usage.input_tokens", "gen_ai.usage.output_tokens")
    return [attributes.get(name) for name in names]


def _one_span_for_each(spans, requests: int, expected: int) -> None:
    assert requests == expected
    calls = [s for s in spans.get_finished_spans() if s.kind is SpanKind.CLIENT]
    assert len(calls) == requests, [span.name for span in calls]
    for span in calls:
        assert span.instrumentation_scope.name == "obstack"
        assert _counts(span.attributes) == [
            fake_provider.ANTHROPIC_INPUT_TOKENS,
            fake_provider.ANTHROPIC_OUTPUT_TOKENS,
        ]


def _one_span(spans):
    finished = spans.get_finished_spans()
    assert len(finished) == 1, f"expected one LLM span, got {len(finished)}"
    return finished[0]
