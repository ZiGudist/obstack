"""When telemetry does not arrive, the terminal says so: once, and without the key."""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

import pytest
from otlp_receiver import receiver

KEY = "ok_live_do_not_print_me"
HEADERS = f"Authorization=Bearer%20{KEY}"
DEAD = "http://127.0.0.1:1"

# Two batches of spans and one of logs, so there are three failures to report.
APP = """
import logging, obstack
from opentelemetry import trace
handle = obstack.init()

@obstack.trace_agent
def answer(): return 42

answer()
trace.get_tracer_provider().force_flush()
logging.getLogger("shop").warning("disk almost full")
print(answer())
handle.shutdown()
"""

CONFIGURED = "import logging; logging.basicConfig()\n"


def test_an_address_nobody_answers_is_named() -> None:
    said = _telemetry_lines(_run(OTEL_EXPORTER_OTLP_ENDPOINT=DEAD))

    assert said == [
        "obstack: telemetry is not arriving: could not connect to "
        "http://127.0.0.1:1; check OTEL_EXPORTER_OTLP_ENDPOINT. "
        "The application is not affected."
    ]


@pytest.mark.parametrize(
    ("status", "problem"),
    [
        (401, "refused the API key (HTTP 401); check OTEL_EXPORTER_OTLP_HEADERS"),
        (403, "refused the API key (HTTP 403); check OTEL_EXPORTER_OTLP_HEADERS"),
        (404, "takes no telemetry (HTTP 404); check OTEL_EXPORTER_OTLP_ENDPOINT"),
        (400, "answered HTTP 400"),
        (
            307,
            "sent a redirect (HTTP 307), which an export does not follow; "
            "check OTEL_EXPORTER_OTLP_ENDPOINT",
        ),
    ],
)
def test_a_refusal_is_named(status: int, problem: str) -> None:
    with receiver(status) as received:
        said = _telemetry_lines(_run(OTEL_EXPORTER_OTLP_ENDPOINT=received.url))

    assert said == [
        f"obstack: telemetry is not arriving: {received.url} {problem}. "
        "The application is not affected."
    ]


@pytest.mark.parametrize("headers", ["", f"Authorization: Bearer {KEY}"])
def test_a_missing_key_is_told_apart_from_a_wrong_one(headers: str) -> None:
    with receiver(401) as received:
        result = _run(
            OTEL_EXPORTER_OTLP_ENDPOINT=received.url,
            OTEL_EXPORTER_OTLP_HEADERS=headers,
        )

    # OpenTelemetry has a line of its own about a header that it cannot read.
    assert [line for line in _telemetry_lines(result) if "obstack" in line] == [
        f"obstack: telemetry is not arriving: {received.url} got no API key "
        "(HTTP 401); set OTEL_EXPORTER_OTLP_HEADERS to Authorization=Bearer%20<key>. "
        "The application is not affected."
    ]


def test_one_slash_at_the_end_of_the_address_changes_nothing() -> None:
    with receiver() as received:
        said = _telemetry_lines(
            _run(OTEL_EXPORTER_OTLP_ENDPOINT=f"{received.url}/base/")
        )

    assert said == []
    assert set(received.paths) == {"/base/v1/traces", "/base/v1/logs"}


def test_a_login_in_netrc_does_not_take_the_place_of_the_key(tmp_path: Path) -> None:
    netrc = tmp_path / "netrc"
    netrc.write_text("default login somebody password their-own\n")
    netrc.chmod(0o600)
    with receiver() as received:
        _run(OTEL_EXPORTER_OTLP_ENDPOINT=received.url, NETRC=str(netrc))

    assert received.keys == {f"Bearer {KEY}"}


def test_an_address_that_is_not_one_is_named() -> None:
    said = _telemetry_lines(_run(OTEL_EXPORTER_OTLP_ENDPOINT="ingest.example.com"))

    assert said == [
        "obstack: telemetry is not arriving: OTEL_EXPORTER_OTLP_ENDPOINT is not a "
        "valid address. The application is not affected."
    ]


@pytest.mark.parametrize("setup", ["", CONFIGURED], ids=["no logging", "logging"])
@pytest.mark.parametrize(
    "headers",
    [
        HEADERS,
        f"Authorization: Bearer {KEY}",  # a colon, as in HTTP
        f"Authorization=Bearer%20{KEY}%0Aand-another-line",
    ],
    ids=["well formed", "colon", "line break"],
)
def test_the_key_is_never_printed(setup: str, headers: str) -> None:
    """Not by obstack, and not by the libraries under it on obstack's behalf."""
    with receiver(401) as received:
        host = received.url.removeprefix("http://")
        result = _run(
            setup,
            OTEL_EXPORTER_OTLP_ENDPOINT=f"http://user:{KEY}@{host}",
            OTEL_EXPORTER_OTLP_HEADERS=headers,
        )

    assert "obstack: telemetry is not arriving" in result.stderr
    assert KEY not in result.stderr


def test_an_application_with_logging_also_gets_opentelemetry_s_lines() -> None:
    result = _run(CONFIGURED, OTEL_EXPORTER_OTLP_ENDPOINT=DEAD)

    assert result.stderr.count("obstack: telemetry is not arriving") == 1
    assert "ERROR:opentelemetry.exporter" in result.stderr


def _run(setup: str = "", **env: str) -> subprocess.CompletedProcess[str]:
    clean = {k: v for k, v in os.environ.items() if not k.startswith("OTEL_")}
    result = subprocess.run(
        [sys.executable, "-c", setup + APP],
        env={
            **clean,
            "OTEL_EXPORTER_OTLP_HEADERS": HEADERS,
            "OTEL_EXPORTER_OTLP_TIMEOUT": "2",
            **env,
        },
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert result.returncode == 0, result.stderr
    assert result.stdout == "42\n"
    return result


def _telemetry_lines(result: subprocess.CompletedProcess[str]) -> list[str]:
    """Everything on the terminal except the application's own warning."""
    lines = result.stderr.splitlines()
    assert lines.count("disk almost full") == 1
    return [line for line in lines if line != "disk almost full"]
