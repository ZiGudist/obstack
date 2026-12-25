"""How long a program that is done is held, and how much is sent at once.

Both belong to the process, so each test runs one and looks at what it did.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import time

import pytest
from otlp_receiver import receiver

DEAD = "http://127.0.0.1:1"

# At the end it says how long shutdown() took, and when the program was done.
APP = """
import json, logging, sys, time
import obstack
handle = obstack.init()

@obstack.trace_agent
def answer(): return 42

for _ in range(3):
    answer()
    logging.getLogger("shop").error("disk almost full")
time.sleep(float(sys.argv[1]))
begun = time.time()
if sys.argv[2] == "shutdown":
    handle.shutdown()
print(json.dumps({"shutdown": time.time() - begun, "done": begun}))
"""

ENDINGS = pytest.mark.parametrize("ending", ["shutdown", "exit"])


@ENDINGS
def test_an_address_that_takes_no_connection_does_not_hold_the_program(
    ending: str,
) -> None:
    held, said = _run(ending, OTEL_EXPORTER_OTLP_ENDPOINT=DEAD)

    assert held < 2
    assert said == [_line(f"could not connect to {DEAD}; check OTEL_EXPORTER_OTLP_ENDPOINT")]


@ENDINGS
@pytest.mark.parametrize("lives_for", [0, 0.5], ids=["at the end", "on its way"])
def test_an_address_that_does_not_answer_has_5_seconds(
    ending: str, lives_for: float
) -> None:
    """For traces and logs together, and for a request that was sent before the end."""
    with receiver(after=lambda: time.sleep(12)) as received:
        held, said = _run(
            ending,
            lives_for,
            OTEL_EXPORTER_OTLP_ENDPOINT=received.url,
            OTEL_BSP_SCHEDULE_DELAY="100",
            OTEL_BLRP_SCHEDULE_DELAY="100",
        )

    assert 4.5 < held < 7
    assert said == [_line(f"{received.url} did not answer in time")]


def test_an_address_that_is_busy_is_not_asked_for_ever() -> None:
    with receiver(503) as received:
        held, said = _run("shutdown", OTEL_EXPORTER_OTLP_ENDPOINT=received.url)

    # The exporter waits 1, 2 and 4 seconds, 20% more or less, before it asks again.
    assert held < 10
    assert said == [_line(f"{received.url} answered HTTP 503")]


def test_the_timeout_that_the_application_sets_is_the_limit() -> None:
    # Later than the 5 seconds that would apply without the variable.
    with receiver(after=lambda: time.sleep(5.5)) as received:
        _, said = _run(
            "shutdown",
            OTEL_EXPORTER_OTLP_ENDPOINT=received.url,
            OTEL_EXPORTER_OTLP_TIMEOUT="9",
        )

    assert said == []
    assert (len(received.spans), len(received.logs)) == (3, 3)


def test_the_standard_variables_decide_how_much_goes_into_a_batch() -> None:
    with receiver() as received:
        _run(
            "shutdown",
            OTEL_EXPORTER_OTLP_ENDPOINT=received.url,
            OTEL_BSP_MAX_EXPORT_BATCH_SIZE="1",
            OTEL_BLRP_MAX_EXPORT_BATCH_SIZE="1",
        )

    assert sorted(received.paths) == ["/v1/logs"] * 3 + ["/v1/traces"] * 3


def _line(problem: str) -> str:
    return (
        f"obstack: telemetry is not arriving: {problem}. "
        "The application is not affected."
    )


def _run(ending: str, lives_for: float = 0, **env: str) -> tuple[float, list[str]]:
    """Seconds from the end of the program to the end of its process, and the lines
    about telemetry that it printed."""
    result = subprocess.run(
        [sys.executable, "-c", APP, str(lives_for), ending],
        env={
            "PATH": os.environ["PATH"],
            "OTEL_EXPORTER_OTLP_HEADERS": "Authorization=Bearer%20key",
            **env,
        },
        capture_output=True,
        text=True,
        timeout=60,
        check=True,
    )
    held = time.time() - json.loads(result.stdout)["done"]
    said = [line for line in result.stderr.splitlines() if "telemetry" in line]
    return held, said
