"""The OpenAI LLM span, pinned attribute by attribute against the D8 contract.

The assertions compare the span's whole attribute dictionary rather than looking
individual keys up, because both halves of the contract matter: a renamed or
missing key costs ingest a column, and an extra key costs nothing today but is
how a layer attribute or a cost figure the SDK does not own creeps in.
"""

from __future__ import annotations

import asyncio
import json
from typing import Any

import fake_provider
import openai
import pydantic
import pytest
from opentelemetry.trace import SpanKind, StatusCode

from obstack.instrumentation import OpenAIInstrumentor

MESSAGES = [
    {"role": "system", "content": "You are the obstack test agent."},
    {"role": "user", "content": "Why did checkout p99 latency jump?"},
]

# Exactly what ingest reads off an LLM span, and nothing else. `finish_reasons`
# is a tuple because the SDK freezes sequence-valued attributes on the way in.
EXPECTED_ATTRIBUTES = {
    "gen_ai.system": "openai",
    "gen_ai.request.model": fake_provider.OPENAI_MODEL,
    "gen_ai.response.model": fake_provider.OPENAI_MODEL,
    "gen_ai.prompt": json.dumps(MESSAGES),
    "gen_ai.completion": fake_provider.OPENAI_ANSWER,
    "gen_ai.usage.input_tokens": fake_provider.OPENAI_INPUT_TOKENS,
    "gen_ai.usage.output_tokens": fake_provider.OPENAI_OUTPUT_TOKENS,
    "gen_ai.response.finish_reasons": (fake_provider.OPENAI_FINISH_REASON,),
}


@pytest.fixture
def instrumented() -> None:
    OpenAIInstrumentor().instrument()


@pytest.fixture
def client(provider_url: str, instrumented: None) -> openai.OpenAI:
    return openai.OpenAI(
        api_key=fake_provider.API_KEY,
        base_url=f"{provider_url}/v1",
        max_retries=0,
    )


@pytest.fixture
def async_client(provider_url: str, instrumented: None) -> openai.AsyncOpenAI:
    return openai.AsyncOpenAI(
        api_key=fake_provider.API_KEY,
        base_url=f"{provider_url}/v1",
        max_retries=0,
    )


def test_sync_completion_carries_the_d8_attributes(client, spans) -> None:
    response = client.chat.completions.create(
        model=fake_provider.OPENAI_MODEL, messages=MESSAGES
    )
    assert response.choices[0].message.content == fake_provider.OPENAI_ANSWER

    span = _one_span(spans)
    assert span.name == f"chat {fake_provider.OPENAI_MODEL}"
    assert span.kind is SpanKind.CLIENT
    assert dict(span.attributes) == EXPECTED_ATTRIBUTES
    # D38 FINAL: ingest does not read span events, so content carried in one
    # would arrive as an empty prompt column with nothing to explain it.
    assert span.events == ()


def test_async_completion_carries_the_d8_attributes(async_client, spans) -> None:
    async def call():
        async with async_client:
            return await async_client.chat.completions.create(
                model=fake_provider.OPENAI_MODEL, messages=MESSAGES
            )

    response = asyncio.run(call())
    assert response.choices[0].message.content == fake_provider.OPENAI_ANSWER

    span = _one_span(spans)
    assert span.name == f"chat {fake_provider.OPENAI_MODEL}"
    assert span.kind is SpanKind.CLIENT
    assert dict(span.attributes) == EXPECTED_ATTRIBUTES


def test_provider_failure_reaches_the_caller_and_the_span(client, spans) -> None:
    with pytest.raises(openai.APIStatusError):
        client.chat.completions.create(
            model=fake_provider.FAILING_MODEL, messages=MESSAGES
        )

    span = _one_span(spans)
    assert span.status.status_code is StatusCode.ERROR
    assert [event.name for event in span.events] == ["exception"]
    # The request half is still on the span: a failed call is exactly the one a
    # reader wants the prompt of.
    assert span.attributes["gen_ai.prompt"] == json.dumps(MESSAGES)
    assert "gen_ai.completion" not in span.attributes


class Cause(pydantic.BaseModel):
    cause: str


# `parse` was in beta before openai 1.92, and is not there at all before 1.40.
WHERE = pytest.mark.parametrize("where", ["chat", "beta.chat"])


def _parser(client: Any, where: str) -> Any:
    for name in [*where.split("."), "completions"]:
        client = getattr(client, name, None)
    if not hasattr(client, "parse"):
        pytest.skip(f"openai {openai.__version__} has no {where}.completions.parse")
    return client


def _is_create(completions: Any) -> bool:
    """Whether `parse` calls `create`, whose span then says nothing of the parsing."""
    return not hasattr(completions, "with_raw_response")


@WHERE
@pytest.mark.parametrize("raw", [False, True])
def test_parse_gives_the_span_that_create_gives(where, raw, client, spans) -> None:
    asked = {"model": fake_provider.JSON_MODEL, "messages": MESSAGES}
    completions = _parser(client, where)
    client.chat.completions.create(**asked)
    expected = dict(_one_span(spans).attributes)
    spans.clear()

    if raw:
        if _is_create(completions):
            pytest.skip(f"openai {openai.__version__} has no raw response for parse")
        completions = completions.with_raw_response
    answer = completions.parse(**asked, response_format=Cause)

    span = _one_span(spans)
    assert span.name == f"chat {fake_provider.JSON_MODEL}"
    assert span.kind is SpanKind.CLIENT
    assert dict(span.attributes) == expected
    assert span.attributes["gen_ai.completion"] == fake_provider.JSON_ANSWER
    if raw:
        answer = answer.parse()
    assert answer.choices[0].message.parsed == Cause(cause="the vector store")
    assert len(spans.get_finished_spans()) == 1


@WHERE
def test_async_parse_gives_the_same_span(where, async_client, spans) -> None:
    completions = _parser(async_client, where)

    async def call():
        async with async_client:
            return await completions.parse(
                model=fake_provider.JSON_MODEL,
                messages=MESSAGES,
                response_format=Cause,
            )

    answer = asyncio.run(call())
    assert answer.choices[0].message.parsed == Cause(cause="the vector store")
    assert dict(_one_span(spans).attributes) == {
        **EXPECTED_ATTRIBUTES,
        "gen_ai.request.model": fake_provider.JSON_MODEL,
        "gen_ai.completion": fake_provider.JSON_ANSWER,
    }


@WHERE
@pytest.mark.parametrize("is_async", [False, True])
def test_an_answer_too_long_to_parse_is_an_error_with_its_tokens(
    where, is_async, client, async_client, spans
) -> None:
    """The client raises, and the provider has charged for it."""
    asked = {"model": fake_provider.LONG_MODEL, "messages": MESSAGES}
    completions = _parser(async_client if is_async else client, where)

    async def call():
        async with async_client:
            return await completions.parse(**asked, response_format=Cause)

    with pytest.raises(openai.LengthFinishReasonError) as raised:
        if is_async:
            asyncio.run(call())
        else:
            completions.parse(**asked, response_format=Cause)

    span = _one_span(spans)
    if not _is_create(completions):
        assert span.status.status_code is StatusCode.ERROR
        assert [event.name for event in span.events] == ["exception"]
    # Some versions do not hand the answer over.
    if hasattr(raised.value, "completion") or _is_create(completions):
        assert dict(span.attributes) == {
            **EXPECTED_ATTRIBUTES,
            "gen_ai.request.model": fake_provider.LONG_MODEL,
            "gen_ai.response.finish_reasons": ("length",),
        }


@WHERE
def test_an_answer_that_is_not_what_was_asked_for_is_an_error(
    where, client, spans
) -> None:
    completions = _parser(client, where)
    with pytest.raises(pydantic.ValidationError):
        completions.parse(
            model=fake_provider.OPENAI_MODEL, messages=MESSAGES, response_format=Cause
        )

    failed = _one_span(spans).status.status_code is StatusCode.ERROR
    assert failed is not _is_create(completions)


@WHERE
@pytest.mark.parametrize(
    "model", [fake_provider.LONG_MODEL, fake_provider.OPENAI_MODEL]
)
def test_a_raw_response_nobody_can_parse_is_an_error_too(
    where, model, client, spans, caplog
) -> None:
    completions = _parser(client, where)
    if _is_create(completions):
        pytest.skip(f"openai {openai.__version__} has no raw response for parse")

    answer = completions.with_raw_response.parse(
        model=model, messages=MESSAGES, response_format=Cause
    )
    with pytest.raises((openai.LengthFinishReasonError, pydantic.ValidationError)):
        answer.parse()

    span = _one_span(spans)
    assert span.status.status_code is StatusCode.ERROR
    if model == fake_provider.LONG_MODEL:
        output = span.attributes["gen_ai.usage.output_tokens"]
        assert output == fake_provider.OPENAI_OUTPUT_TOKENS
    # The application hears of it from the client, once.
    assert caplog.records == []


def test_uninstrument_removes_the_span(client, spans) -> None:
    OpenAIInstrumentor().uninstrument()
    asked = {"model": fake_provider.OPENAI_MODEL, "messages": MESSAGES}
    client.chat.completions.create(**asked)
    for where in (client.chat, getattr(getattr(client, "beta", None), "chat", None)):
        if hasattr(getattr(where, "completions", None), "parse"):
            where.completions.parse(**asked)
    assert spans.get_finished_spans() == ()


def _one_span(spans):
    finished = spans.get_finished_spans()
    assert len(finished) == 1, f"expected one LLM span, got {len(finished)}"
    return finished[0]
