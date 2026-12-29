"""What `init()` keeps out of what it sends, judged by what arrives.

Each test is a whole process: who records an error, and with what, depends on
everything that `init()` turns on.
"""

from __future__ import annotations

import os
import subprocess
import sys
import tracemalloc

import fake_provider
import pytest
from obstack._addresses import clean_text
from otlp_receiver import Received, receiver

APP = """
import logging, sys, obstack
handle = obstack.init()
from fastapi import FastAPI
from fastapi.testclient import TestClient
app = FastAPI()
"""

SECRETS = [
    "token", "code", "key", "api_key", "apiKey", "API-KEY", "api%5Fkey", "access_token",
    "accessToken", "client_secret", "Password", "sessionId", "X-Amz-Signature", "sig",
    "user[reset_password_token]", "verification_code", "x-api-key", "google_api_key",
    "AWSAccessKeyId", "auth_key", "license_key", "pin",
]  # fmt: skip


def test_what_opens_something_in_an_address_is_not_sent_and_the_rest_is() -> None:
    query = "&".join([*(f"{name}=made-up-{name}" for name in SECRETS), "token=", "monkey=2", "zip_code=10115", "q=hello", "%=%"])
    received = _run(
        APP
        + f"""
@app.get("/reset")
def reset(): return "ok"
TestClient(app).get("/reset?{query}")
handle.shutdown()
"""
    )
    (request,) = [span for span in received.spans if "url.query" in span.attributes]
    hidden = "&".join(f"{name}=REDACTED" for name in SECRETS)
    assert request.attributes["url.query"] == f"{hidden}&token=&monkey=2&zip_code=10115&q=hello&%=%"


@pytest.mark.parametrize("library", ["openai", "http.client", "httpx"])
def test_a_key_with_a_line_break_is_in_nothing_that_is_sent(library: str) -> None:
    """In the span of the call, of the tool, of the request, and in the log of the application."""
    call = {
        "openai": f"""
    import openai
    openai.OpenAI(api_key=KEY, base_url=sys.argv[1], max_retries=0).chat.completions.create(
        model="{fake_provider.OPENAI_MODEL}", messages=[{{"role": "user", "content": "hello"}}])
""",
        "http.client": """
    import http.client
    http.client.HTTPConnection("127.0.0.1", 9).request("GET", "/", headers={"Authorization": "Bearer " + KEY})
""",
        "httpx": """
    import httpx
    httpx.get(sys.argv[1], headers={"Authorization": "Bearer " + KEY})
""",
    }[library]
    with receiver() as listening:
        received = _run(
            APP
            # Not in the source, whose lines are in a stack trace too.
            + """
KEY = "-".join(["made", "up"]) + "\\n"
@obstack.trace_tool("look_up")
def look_up():"""
            + call
            + """
@app.get("/")
def answer():
    try:
        look_up()
    except Exception:
        logging.getLogger("shop").exception("the call failed")
        raise
TestClient(app, raise_server_exceptions=False).get("/")
handle.shutdown()
""",
            listening.url,
        )
    assert "the call failed" in received.logs
    failed = [span for span in received.spans if span.failed]
    assert len(failed) >= 2, "neither the tool's span nor the request's says that it failed"
    assert "made-up" not in received.raw
    assert "(hidden by obstack)" in received.raw


@pytest.mark.parametrize(
    ("said", "sent"),
    [
        ("no route to postgres://app:made-up@db:5432/shop and redis://:made@up@cache", "no route to postgres://REDACTED@db:5432/shop and redis://REDACTED@cache"),
        (r"/v1?q=1&amp;key=made-up /v1?q=1\u0026key=made-up\u0026page=2", r"/v1?q=1&amp;key=REDACTED /v1?q=1\u0026key=REDACTED\u0026page=2"),
        (r'{"url":"https:\/\/a.example\/callback?code=4\/0Amade-up&scope=email","dsn":"postgres:\/\/app:made-up@db\/shop"}', r'{"url":"https:\/\/a.example\/callback?code=REDACTED&scope=email","dsn":"postgres:\/\/REDACTED@db\/shop"}'),
        (r'{\"url\":\"https://x.example/v1?key=made-up\",\"tries\":3}', r'{\"url\":\"https://x.example/v1?key=REDACTED\",\"tries\":3}'),
        ("cannot pull docker-pullable://nginx@sha256:4f1b9c2e", None),
        ("is a=b & token = c? key=5, see https://x.example/@me?to=me@x.example", None),
    ],
)  # fmt: skip
def test_an_address_in_a_text(said: str, sent: str | None) -> None:
    assert clean_text(said) == (sent or said)


def test_a_very_long_value_takes_no_memory_and_the_key_beside_it_is_hidden() -> None:
    text = "GET /v1?key=made-up failed for &picture=" + "A" * 10_000_000
    tracemalloc.start()
    try:
        is_hidden = clean_text(text) == text.replace("made-up", "REDACTED")
        most = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    assert is_hidden
    assert most < 100_000_000


def test_an_error_that_says_for_which_address_it_is_has_no_key_in_it() -> None:
    with receiver() as listening:
        received = _run(
            APP
            + """
import httpx
logging.getLogger("httpx").setLevel(logging.INFO)
KEY = "-".join(["made", "up"])
@obstack.trace_tool("look_up")
def look_up():
    httpx.get(sys.argv[1] + "/nothing?q=hello&key=" + KEY).raise_for_status()
@app.get("/")
def answer():
    try:
        look_up()
    except Exception:
        logging.getLogger("shop").exception("the call failed for /nothing?key=%s", KEY, extra={"address": "/nothing?key=" + KEY})
        raise
TestClient(app, raise_server_exceptions=False).get("/")
handle.shutdown()
""",
            listening.url,
        )
    assert "the call failed for /nothing?key=REDACTED" in received.logs
    assert any(line.startswith("HTTP Request: GET ") for line in received.logs), "httpx logged nothing"
    assert "made-up" not in received.raw
    assert "/nothing?q=hello&key=REDACTED" in received.raw


def test_what_a_record_factory_hides_is_hidden_from_every_logger() -> None:
    """The way that the guide gives. A filter on the root logger does not see this line."""
    received = _run(
        APP
        + """
KEY = "-".join(["made", "up"])
make = logging.getLogRecordFactory()
def hiding(*args, **kwargs):
    record = make(*args, **kwargs)
    record.msg, record.args = record.getMessage().replace(KEY, "(hidden)"), None
    return record
logging.setLogRecordFactory(hiding)
logging.getLogger("shop.payments").warning("paid with %s", KEY)
handle.shutdown()
"""
    )
    assert "paid with (hidden)" in received.logs
    assert "made-up" not in received.raw


def _run(source: str, *args: str) -> Received:
    env = {name: value for name, value in os.environ.items() if not name.startswith("OTEL_")}
    with receiver() as received:
        env["OTEL_EXPORTER_OTLP_ENDPOINT"] = received.url
        subprocess.run([sys.executable, "-c", source, *args], check=True, env=env, capture_output=True, timeout=60)
    return received
