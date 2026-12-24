"""A call that used the provider's prompt cache is reported so it can be priced.

Cached input costs a fraction of the rest, so the span has to say how much there
was, and its input count has to hold those tokens whichever way the provider
counts. That is the OpenTelemetry convention, and what ingest expects.
"""

from __future__ import annotations

import anthropic
import fake_provider
import openai
import pytest

import obstack
from obstack.instrumentation import AnthropicInstrumentor, OpenAIInstrumentor

MESSAGES = [{"role": "user", "content": "And in the last hour?"}]
CACHED = fake_provider.CACHE_READ_TOKENS + fake_provider.CACHE_WRITE_TOKENS


@pytest.fixture
def ask_openai(provider_url: str):
    OpenAIInstrumentor().instrument()
    client = openai.OpenAI(
        api_key=fake_provider.API_KEY, base_url=f"{provider_url}/v1", max_retries=0
    )
    return lambda model: client.chat.completions.create(model=model, messages=MESSAGES)


@pytest.fixture
def ask_anthropic(provider_url: str):
    AnthropicInstrumentor().instrument()
    client = anthropic.Anthropic(
        api_key=fake_provider.API_KEY, base_url=provider_url, max_retries=0
    )
    return lambda model: client.messages.create(
        model=model, max_tokens=64, messages=MESSAGES
    )


@pytest.mark.parametrize(
    ("ask", "not_cached", "for_an_hour"),
    [
        ("ask_openai", fake_provider.OPENAI_INPUT_TOKENS, None),
        (
            "ask_anthropic",
            fake_provider.ANTHROPIC_INPUT_TOKENS,
            fake_provider.CACHE_WRITE_1H_TOKENS,
        ),
    ],
)
def test_the_input_count_holds_the_cached_tokens(
    ask, not_cached, for_an_hour, request, spans
):
    request.getfixturevalue(ask)(fake_provider.CACHED_MODEL)

    (span,) = spans.get_finished_spans()
    usage = {
        name.removeprefix("gen_ai.usage."): value
        for name, value in span.attributes.items()
        if name.startswith("gen_ai.usage.")
    }
    assert usage.pop("output_tokens") > 0
    assert usage == {
        "input_tokens": not_cached + CACHED,
        "cache_read.input_tokens": fake_provider.CACHE_READ_TOKENS,
        "cache_creation.input_tokens": fake_provider.CACHE_WRITE_TOKENS,
    }
    # The part of the write that costs more, when the provider has such a part.
    hour = "anthropic.usage.cache_creation.ephemeral_1h_input_tokens"
    assert span.attributes.get(hour) == for_an_hour


@pytest.mark.parametrize("ask", ["ask_openai", "ask_anthropic"])
def test_nothing_is_said_about_a_cache_the_provider_did_not_mention(ask, request, spans):
    request.getfixturevalue(ask)("plain")

    (span,) = spans.get_finished_spans()
    assert not [name for name in span.attributes if "cache" in name]


@pytest.mark.parametrize("ask", ["ask_openai", "ask_anthropic"])
def test_the_span_names_the_release_that_counted(ask, request, spans):
    # Whether a count holds the cached tokens is known per library and version.
    request.getfixturevalue(ask)("plain")

    (span,) = spans.get_finished_spans()
    scope = span.instrumentation_scope
    assert (scope.name, scope.version) == ("obstack", obstack.__version__)
