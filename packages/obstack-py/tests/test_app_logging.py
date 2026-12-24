"""What `init()` leaves alone in an application's logging, and what it adds to it.

Each test is a whole process, because the thing under test is what a terminal
shows: pytest has handlers on the root logger, and Python behaves differently then.
"""

from __future__ import annotations

import os
import subprocess
import sys

import pytest
from otlp_receiver import Received, receiver

BEFORE = "import logging, logging.config, obstack\n"
AFTER = """
log = logging.getLogger("shop.orders")
log.warning("disk almost full")
log.info("order placed")
handle.shutdown()
"""

BASIC = 'logging.basicConfig(level=logging.INFO, format="APP %(message)s")\n'
DICT = """
logging.config.dictConfig({
    "version": 1,
    "disable_existing_loggers": False,
    "formatters": {"app": {"format": "APP %(message)s"}},
    "handlers": {"err": {"class": "logging.StreamHandler", "formatter": "app"}},
    "root": {"level": "INFO", "handlers": ["err"]},
})
"""
INIT = "handle = obstack.init()\n"


def test_warnings_still_reach_a_terminal_nobody_configured() -> None:
    stderr, received = _run(BEFORE + INIT + AFTER)

    assert stderr == "disk almost full\n"
    # INFO is below Python's own default level, on the terminal and here.
    assert received.logs == ["disk almost full"]


@pytest.mark.parametrize(
    "setup",
    [BASIC + INIT, INIT + BASIC, DICT + INIT, INIT + DICT],
    ids=["basicConfig first", "init first", "dictConfig first", "init, dictConfig"],
)
def test_the_application_s_logging_setup_works_in_either_order(setup: str) -> None:
    stderr, received = _run(BEFORE + setup + AFTER)

    assert stderr == "APP disk almost full\nAPP order placed\n"
    assert received.logs == ["disk almost full", "order placed"]


def test_a_logger_that_keeps_to_itself_is_not_exported() -> None:
    """`propagate = False` is how an application keeps records from root handlers."""
    private = """
quiet = logging.getLogger("shop.secrets")
quiet.propagate = False
quiet.addHandler(logging.StreamHandler())
quiet.warning("not for anyone else")
"""
    stderr, received = _run(BEFORE + INIT + private + AFTER)

    assert stderr == "not for anyone else\ndisk almost full\n"
    assert received.logs == ["disk almost full"]


def test_a_record_that_cannot_be_exported_is_still_logged() -> None:
    broken = """
from obstack import _logs
def fail(record): raise RuntimeError("export is broken")
_logs._handler.handle = fail
"""
    stderr, _ = _run(BEFORE + INIT + broken + AFTER)

    assert stderr == "disk almost full\n"


def _run(source: str) -> tuple[str, Received]:
    clean = {k: v for k, v in os.environ.items() if not k.startswith("OTEL_")}
    with receiver() as received:
        result = subprocess.run(
            [sys.executable, "-c", source],
            env={**clean, "OTEL_EXPORTER_OTLP_ENDPOINT": received.url},
            capture_output=True,
            text=True,
            timeout=120,
        )
    assert result.returncode == 0, result.stderr
    return result.stderr, received
