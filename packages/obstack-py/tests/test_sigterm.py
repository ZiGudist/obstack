"""A process that is told to stop sends what it has, and then stops as it always did.

SIGTERM is how Docker, Kubernetes and most hosts stop a container. Each test starts a
real process, waits until it has logged a line and finished a span, sends the signal,
and looks at what arrived and at how the process ended.
"""

from __future__ import annotations

import os
import signal
import socket
import subprocess
import sys
import time
from dataclasses import dataclass

import fake_provider
import pytest
from otlp_receiver import Received, Span, receiver

pytestmark = pytest.mark.skipif(
    sys.platform == "win32", reason="Windows ends a process without a signal"
)

START = """
import logging, multiprocessing, os, signal, sys, threading, time, obstack

@obstack.trace_agent
def answer():
    logging.getLogger("shop").warning("disk almost full")

def wait():
    print("ready", flush=True)
    for _ in range(600):
        time.sleep(0.1)
"""
INIT = "obstack.init(); answer()\n"
WAIT = "wait()\n"

KILLED = -signal.SIGTERM


@dataclass
class Ended:
    code: int
    seconds: float
    stdout: list[str]
    stderr: str


def test_what_is_waiting_is_sent_and_the_signal_still_kills() -> None:
    ended, received = _stop(START + INIT + WAIT)

    assert received.logs == ["disk almost full"]
    assert [span.name for span in received.spans] == ["agent.answer"]
    assert ended.code == KILLED
    assert ended.stderr == "disk almost full\n"


# `os.write`, because the signal can arrive while `print("ready")` still holds stdout,
# and Python refuses a second print inside the first one.
HANDLER = """
def on_stop(signum, frame):
    os.write(1, f"handler ran {{signum == signal.SIGTERM}} {{frame is not None}}\\n".encode())
    {ending}
signal.signal(signal.SIGTERM, on_stop)
"""


@pytest.mark.parametrize("ending", ["sys.exit(3)", "os._exit(3)"])
def test_an_earlier_handler_of_the_application_still_decides(ending: str) -> None:
    ended, received = _stop(START + HANDLER.format(ending=ending) + INIT + WAIT)

    assert ended.stdout == ["handler ran True True"]
    assert ended.code == 3
    assert received.logs == ["disk almost full"]


def test_a_later_handler_of_the_application_replaces_obstack_s() -> None:
    ended, received = _stop(START + INIT + HANDLER.format(ending="sys.exit(3)") + WAIT)

    assert ended.stdout == ["handler ran True True"]
    assert ended.code == 3
    # Python exits normally here, which has always sent them.
    assert received.logs == ["disk almost full"]


def test_a_handler_that_hands_on_to_the_one_before_is_not_cut_short() -> None:
    """Without obstack there is none before it, so nothing else ends the process."""
    chained = """
before = signal.getsignal(signal.SIGTERM)
def on_stop(signum, frame):
    if callable(before):
        before(signum, frame)
    os.write(1, b"finished the work\\n")
    os._exit(0)
signal.signal(signal.SIGTERM, on_stop)
"""
    ended, received = _stop(START + INIT + chained + WAIT)

    assert ended.stdout == ["finished the work"]
    assert ended.code == 0
    assert received.logs == ["disk almost full"]


def test_an_ignored_signal_stays_ignored() -> None:
    ignore = "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
    after = """
print("ready", flush=True)
time.sleep(1)
print(signal.getsignal(signal.SIGTERM) is signal.SIG_IGN, flush=True)
"""
    ended, _ = _stop(START + ignore + INIT + after)

    assert ended.stdout == ["True"]
    assert ended.code == 0


def test_a_thread_that_calls_init_changes_no_signal() -> None:
    in_a_thread = """
thread = threading.Thread(target=obstack.init)
thread.start(); thread.join()
print(signal.getsignal(signal.SIGTERM) is signal.SIG_DFL, flush=True)
"""
    ended, _ = _stop(START + in_a_thread + WAIT)

    assert ended.stdout == ["True"]
    assert ended.code == KILLED
    assert ended.stderr == ""


def test_a_child_that_is_terminated_sends_its_own() -> None:
    fork = """
def child():
    logging.getLogger("shop").warning("from the child")
    wait()
obstack.init()
process = multiprocessing.get_context("fork").Process(target=child)
process.start()
time.sleep(1)
process.terminate()
process.join()
print(process.exitcode, flush=True)
wait()
"""
    ended, received = _stop(START + fork, ready=2)

    assert ended.stdout == [str(KILLED)]
    assert received.logs == ["from the child"]


STREAM = """
import openai
def stream():
    client = openai.OpenAI(api_key="none", base_url="{url}/v1", max_retries=0)
    asked = {{"model": "gpt-4o-mini", "messages": [{{"role": "user", "content": "?"}}]}}
    return client.chat.completions.create(**asked, stream=True)
"""
OPEN = "events = stream(); next(iter(events))\n"


def test_a_stream_that_is_open_is_sent_as_far_as_it_came(provider_url: str) -> None:
    ended, received = _stop(
        START + STREAM.format(url=provider_url) + INIT + OPEN + WAIT
    )

    (call,) = received.model_calls
    assert call.attributes["gen_ai.completion"] == fake_provider.STREAMED_TEXT[0]
    assert _finish_reason(call) == "interrupted"
    assert received.logs == ["disk almost full"]
    assert ended.code == KILLED
    assert ended.stderr == "disk almost full\n"


def test_a_stream_that_the_application_reads_to_its_end_is_not_cut_short(
    provider_url: str,
) -> None:
    """Its own handler lets it finish what it does. That is not up to obstack."""
    finish = HANDLER.format(ending="list(events); sys.exit(3)")
    ended, received = _stop(
        START + STREAM.format(url=provider_url) + finish + INIT + OPEN + WAIT
    )

    (call,) = received.model_calls
    assert call.attributes["gen_ai.completion"] == fake_provider.OPENAI_ANSWER
    assert _finish_reason(call) == "stop"
    assert ended.code == 3


def test_a_span_the_signal_caught_in_use_costs_no_other(provider_url: str) -> None:
    """The main thread can hold the lock of a span, and does not go on to let go."""
    locked = """
from obstack.instrumentation import _genai
(answer,) = _genai._open
with answer._scope.span._lock:
    wait()
"""
    ended, received = _stop(
        START + STREAM.format(url=provider_url) + INIT + OPEN + locked
    )

    assert received.model_calls == []
    assert [span.name for span in received.spans] == ["agent.answer"]
    assert received.logs == ["disk almost full"]
    assert ended.code == KILLED
    assert ended.seconds < 5


@pytest.mark.parametrize("ending", ["wait()", "gc.collect()", "sys.exit()"])
def test_a_child_does_not_send_the_stream_of_its_parent(
    provider_url: str, ending: str
) -> None:
    fork = f"""
import gc
def child():
    events.clear()
    {ending}
obstack.init()
events = [stream()]
next(iter(events[0]))
pid = os.fork()
if not pid:
    child()
    sys.exit()
time.sleep(1)
if {ending!r} == "wait()":
    os.kill(pid, signal.SIGTERM)
os.waitpid(pid, 0)
wait()
"""
    ready = 2 if ending == "wait()" else 1
    _, received = _stop(START + STREAM.format(url=provider_url) + fork, ready=ready)

    (call,) = received.model_calls
    assert _finish_reason(call) == "interrupted"


def _finish_reason(call: Span) -> str:
    (reason,) = call.attributes["gen_ai.response.finish_reasons"].values
    return reason.string_value


def test_an_endpoint_that_never_answers_holds_the_process_for_seconds_only() -> None:
    with socket.create_server(("127.0.0.1", 0)) as silent:
        endpoint = f"http://127.0.0.1:{silent.getsockname()[1]}"
        ended, _ = _stop(START + INIT + WAIT, endpoint=endpoint)

    assert ended.code == KILLED
    assert ended.seconds < 5


def test_a_second_signal_does_not_wait() -> None:
    with socket.create_server(("127.0.0.1", 0)) as silent:
        endpoint = f"http://127.0.0.1:{silent.getsockname()[1]}"
        ended, _ = _stop(START + INIT + WAIT, endpoint=endpoint, signals=2)

    assert ended.code == KILLED
    assert ended.seconds < 2


def _stop(
    source: str, *, endpoint: str = "", ready: int = 1, signals: int = 1
) -> tuple[Ended, Received]:
    """Run `source`, send it SIGTERM once it says it is ready, and see it end."""
    clean = {k: v for k, v in os.environ.items() if not k.startswith("OTEL_")}
    with receiver() as received:
        process = subprocess.Popen(
            [sys.executable, "-c", source],
            env={
                **clean,
                "OTEL_EXPORTER_OTLP_ENDPOINT": endpoint or received.url,
                # Nothing is sent by the clock, so what arrives was sent at the end.
                "OTEL_BSP_SCHEDULE_DELAY": "600000",
                "OTEL_BLRP_SCHEDULE_DELAY": "600000",
                # macOS aborts a forked child that looks its proxies up.
                "NO_PROXY": "*",
            },
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            stdout = []
            while ready:
                line = process.stdout.readline()
                assert line, process.stderr.read()
                if line == "ready\n":
                    ready -= 1
                else:
                    stdout.append(line.rstrip())
            started = time.monotonic()
            for number in range(signals):
                time.sleep(0.5 * bool(number))
                process.send_signal(signal.SIGTERM)
            rest, stderr = process.communicate(timeout=60)
        finally:
            process.kill()
    seconds = time.monotonic() - started
    stdout += rest.splitlines()
    return Ended(process.returncode, seconds, stdout, stderr), received
