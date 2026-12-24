"""One call to a provider is one model call in obstack, whoever else traces it.

Anthropic's SDK creates OpenTelemetry spans of its own from 1.14.0, for every
application with a tracer provider, and `init()` gives it one. Each test runs a
whole application and counts what reached the endpoint the way ingest counts it:
any library's span about a model call is a model call, with its own cost.
"""

from __future__ import annotations

import importlib.util
import os
import subprocess
import sys
from pathlib import Path

import anthropic
import fake_provider
import pytest
from otlp_receiver import Received, Span, receiver

APP = Path(__file__).with_name("model_call_app.py")

TRACES_ITSELF = hasattr(anthropic.Anthropic, "open_telemetry")

needs_self_tracing = pytest.mark.skipif(
    not TRACES_ITSELF, reason="this anthropic version has no spans of its own"
)

RECORDED = [
    "anthropic_sync",
    "anthropic_async",
    "anthropic_raw",
    "anthropic_async_raw",
    "anthropic_stream",
    "anthropic_async_stream",
    "anthropic_stream_helper",
    "anthropic_async_stream_helper",
    "openai_sync",
    "openai_async",
    "openai_raw",
    "openai_stream_counted",
]
if importlib.util.find_spec("openai.resources.responses") is not None:
    RECORDED += ["openai_responses", "openai_responses_stream"]

ANTHROPIC = anthropic.Anthropic(api_key=fake_provider.API_KEY)
BETA = getattr(getattr(ANTHROPIC, "beta", None), "messages", None)
if hasattr(ANTHROPIC.messages, "parse"):
    RECORDED += ["anthropic_parse"]
if hasattr(BETA, "create"):
    in_beta = [call for call in RECORDED if call.startswith("anthropic")]
    if not hasattr(BETA, "stream"):
        in_beta = [call for call in in_beta if "helper" not in call]
    RECORDED += [f"{call} beta" for call in in_beta]


@pytest.mark.parametrize("call", RECORDED)
def test_a_call_is_one_model_call(provider_url: str, call: str) -> None:
    received = _run(provider_url, *call.split())

    span = _only(received.model_calls)
    assert span.scope == "obstack"
    _has_tokens(span, call)
    assert span.attributes["gen_ai.completion"] == _answer(call)
    assert span.parent_id == _agent(received).span_id


@pytest.mark.parametrize("option", ["client-first", "client-options", "client-off"])
@needs_self_tracing
def test_it_holds_however_the_client_was_built(provider_url: str, option: str) -> None:
    """Before `init()`, and with options that make it ignore the environment."""
    received = _run(provider_url, "anthropic_sync", option)

    assert _only(received.model_calls).scope == "obstack"


@pytest.mark.parametrize("option", ["", "beta"] if hasattr(BETA, "create") else [""])
def test_an_anthropic_call_obstack_does_not_record_is_left_to_anthropic(
    provider_url: str, option: str
) -> None:
    """A body the application reads itself. Anthropic's span for it has to live."""
    received = _run(provider_url, "anthropic_unread", option)

    if not TRACES_ITSELF:
        assert received.model_calls == []
        return
    assert _only(received.model_calls).scope == "com.anthropic.sdk.python"


@pytest.mark.skipif(not hasattr(BETA, "tool_runner"), reason="no tool runner yet")
def test_a_tool_runner_is_one_model_call_for_each_request(provider_url: str) -> None:
    """Anthropic's spans for the run and for its tools are no model calls."""
    received = _run(provider_url, "anthropic_tool_runner", "beta")

    assert [span.scope for span in received.model_calls] == ["obstack", "obstack"]
    for span in received.model_calls:
        _has_tokens(span, "anthropic")
    if TRACES_ITSELF:
        others = {s.name: s.span_id for s in received.spans if s.scope != "obstack"}
        run = others.pop("anthropic.messages.tool_runner")
        assert list(others) == ["anthropic.custom_tool_use look_up"]
        assert {span.parent_id for span in received.model_calls} == {run}


@pytest.mark.parametrize(
    ("call", "arrived"),
    [
        ("openai_stream", {}),
        ("openai_stream_left", {}),
        (
            "anthropic_stream_left",
            {"gen_ai.usage.input_tokens": fake_provider.ANTHROPIC_INPUT_TOKENS},
        ),
    ],
)
def test_a_stream_without_all_its_counts_is_one_model_call(
    provider_url: str, call: str, arrived: dict[str, int]
) -> None:
    """Not asked for, or left before they came."""
    received = _run(provider_url, call)

    span = _only(received.model_calls)
    assert span.scope == "obstack"
    assert {k: v for k, v in span.attributes.items() if ".usage." in k} == arrived


@pytest.mark.parametrize("option", ["client-first", "no-shutdown"])
@pytest.mark.parametrize("call", ["openai_stream_left", "openai_stream_kept"])
def test_a_stream_still_open_when_the_process_ends_is_one_model_call(
    provider_url: str, call: str, option: str
) -> None:
    """Kept by the application, or by the client, whose older versions have streams
    that wait for Python's garbage collection."""
    received = _run(provider_url, call, option)

    (reason,) = _only(received.model_calls).attributes[
        "gen_ai.response.finish_reasons"
    ].values
    assert reason.string_value == "interrupted"


def test_turning_anthropic_s_spans_off_leaves_obstack_s(provider_url: str) -> None:
    received = _run(provider_url, "anthropic_sync", ANTHROPIC_OPEN_TELEMETRY="false")

    assert _only(received.model_calls).scope == "obstack"


@pytest.mark.parametrize("option", ["", "beta"])
@pytest.mark.parametrize(
    "call", ["anthropic_sync", "anthropic_stream", "anthropic_stream_helper"]
)
@needs_self_tracing
def test_asking_for_anthropic_s_spans_by_name_gives_them_the_call(
    provider_url: str, call: str, option: str
) -> None:
    received = _run(provider_url, call, option, ANTHROPIC_OPEN_TELEMETRY="true")

    span = _only(received.model_calls)
    assert span.scope == "com.anthropic.sdk.python"
    _has_tokens(span, call)


def test_asking_for_spans_the_client_does_not_make_still_records_the_call(
    provider_url: str,
) -> None:
    """An older version, or a client that was told otherwise."""
    option = ["client-off"] if TRACES_ITSELF else []
    received = _run(
        provider_url, "anthropic_sync", *option, ANTHROPIC_OPEN_TELEMETRY="true"
    )

    assert _only(received.model_calls).scope == "obstack"


def _run(provider_url: str, call: str, *options: str, **env: str) -> Received:
    clean = {
        k: v
        for k, v in os.environ.items()
        if not k.startswith(("OTEL_", "ANTHROPIC_", "OPENAI_"))
    }
    with receiver() as received:
        result = subprocess.run(
            # Clients warn about an older model name; that is not what is judged here.
            [
                *(sys.executable, "-W", "ignore::DeprecationWarning", str(APP)),
                *(provider_url, call, *options),
            ],
            env={**clean, "OTEL_EXPORTER_OTLP_ENDPOINT": received.url, **env},
            capture_output=True,
            text=True,
            timeout=120,
        )
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip() == _answer(call)
    # Nothing is wrong, so nothing is said.
    assert result.stderr == ""
    return received


def _answer(call: str) -> str:
    if call.startswith("anthropic"):
        return fake_provider.ANTHROPIC_ANSWER
    return fake_provider.OPENAI_ANSWER


def _only(calls: list[Span]) -> Span:
    assert len(calls) == 1, f"one call was made, obstack got {calls}"
    return calls[0]


def _agent(received: Received) -> Span:
    return next(s for s in received.spans if "obstack.agent.step" in s.attributes)


def _has_tokens(span: Span, call: str) -> None:
    expected = (
        (fake_provider.ANTHROPIC_INPUT_TOKENS, fake_provider.ANTHROPIC_OUTPUT_TOKENS)
        if call.startswith("anthropic")
        else (fake_provider.OPENAI_INPUT_TOKENS, fake_provider.OPENAI_OUTPUT_TOKENS)
    )
    assert expected == (
        span.attributes["gen_ai.usage.input_tokens"],
        span.attributes["gen_ai.usage.output_tokens"],
    )
