"""An OpenTelemetry release that drops a module does not break the application.

OpenTelemetry 1.46 renamed its three logging modules and says the old names will be
removed; 1.45, which obstack also supports, has only the old ones. No release
without them exists yet, so these tests take the modules away.
"""

from __future__ import annotations

import os
import subprocess
import sys

import pytest
from otlp_receiver import Received, receiver

OLD = (
    "opentelemetry._logs",
    "opentelemetry.sdk._logs",
    "opentelemetry.exporter.otlp.proto.http._log_exporter",
)
NEW = (
    "opentelemetry.logs",
    "opentelemetry.sdk.logs",
    "opentelemetry.exporter.otlp.proto.http.log_exporter",
)

BLOCK = """
import sys

class Removed:
    def find_spec(self, name, path=None, target=None):
        if name in {names!r}:
            raise ModuleNotFoundError(f"No module named {{name!r}}", name=name)

sys.meta_path.insert(0, Removed())
"""

APP = """
import logging, obstack

@obstack.trace_agent
def answer(): return 42

handle = obstack.init()
logging.getLogger("shop").warning("disk almost full")
print(answer())
handle.shutdown()
"""


def _has_new_names() -> bool:
    try:
        import opentelemetry.sdk.logs  # noqa: F401
    except ImportError:
        return False
    return True


@pytest.mark.parametrize(
    "missing",
    [
        OLD + NEW,
        (OLD[2], NEW[2]),
        ("opentelemetry.instrumentation.logging.handler",),
    ],
    ids=["all six", "the exporter", "the bridge"],
)
def test_without_the_logging_modules_traces_still_arrive(
    missing: tuple[str, ...],
) -> None:
    stderr, received = _run(missing)

    assert [span.name for span in received.spans] == ["agent.answer"]
    assert received.logs == []
    assert stderr.startswith("obstack: log export is off (ModuleNotFoundError: ")
    assert stderr.splitlines()[1:] == ["disk almost full"]


@pytest.mark.skipif(not _has_new_names(), reason="this release has only the old names")
def test_the_new_names_are_enough() -> None:
    stderr, received = _run(OLD)

    assert [span.name for span in received.spans] == ["agent.answer"]
    assert received.logs == ["disk almost full"]
    assert stderr == "disk almost full\n"


def test_no_deprecated_module_is_used() -> None:
    """The warning is how the next rename announces itself."""
    stderr, received = _run((), "-W", "always::DeprecationWarning")

    assert received.logs == ["disk almost full"]
    # Python names the file that did the importing.
    assert [line for line in stderr.splitlines() if "/obstack/_" in line] == []


def test_a_missing_exporter_leaves_the_application_running() -> None:
    stderr, received = _run(("opentelemetry.exporter.otlp.proto.http.trace_exporter",))

    assert received.spans == []
    assert "obstack.init() failed" in stderr


def _run(missing: tuple[str, ...], *flags: str) -> tuple[str, Received]:
    clean = {k: v for k, v in os.environ.items() if not k.startswith("OTEL_")}
    with receiver() as received:
        result = subprocess.run(
            [sys.executable, *flags, "-c", BLOCK.format(names=missing) + APP],
            env={**clean, "OTEL_EXPORTER_OTLP_ENDPOINT": received.url},
            capture_output=True,
            text=True,
            timeout=120,
        )
    assert result.returncode == 0, result.stderr
    assert result.stdout == "42\n"
    return result.stderr, received
