"""What `init()` keeps out of what it sends, judged by what arrives.

Each test is a whole process: who records an error, and with what, depends on
everything that `init()` turns on.
"""

from __future__ import annotations

import os
import subprocess
import sys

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
]  # fmt: skip


def test_what_opens_something_in_an_address_is_not_sent_and_the_rest_is() -> None:
    query = "&".join([*(f"{name}=made-up-{name}" for name in SECRETS), "token=", "monkey=2", "q=hello", "%=%"])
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
    assert request.attributes["url.query"] == f"{hidden}&token=&monkey=2&q=hello&%=%"


def _run(source: str, *args: str) -> Received:
    env = {name: value for name, value in os.environ.items() if not name.startswith("OTEL_")}
    with receiver() as received:
        env["OTEL_EXPORTER_OTLP_ENDPOINT"] = received.url
        subprocess.run([sys.executable, "-c", source, *args], check=True, env=env, capture_output=True, timeout=60)
    return received
