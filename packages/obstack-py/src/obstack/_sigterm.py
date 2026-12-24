"""Sends what is waiting when the process is told to stop.

SIGTERM is how Docker, Kubernetes and most hosts stop a container. A Python process
without a handler for it dies on the spot: nothing that runs at exit runs, and the last
seconds of telemetry, usually the ones that say why, are gone. uvicorn ends that way
too, because it raises the signal again once it has shut down.

The signal belongs to the application, so a library should take as little of it as it
can. This one sends, once and for a few seconds at most, and then lets happen what
would have happened: the handler that was there before runs, or the signal kills the
process, with the exit status it always had. Only in that last case are the spans of
open streams ended first: a handler of the application may still read them to the end.
Where the signal is ignored, or `init()` runs in a thread, nothing is installed. A
handler the application sets later replaces this one, which is the ordinary rule.
"""

from __future__ import annotations

import _thread
import signal
import threading
import time
from typing import Any, Callable, Sequence

# Hosts kill a process that is still there after a while, some after 5 seconds, and
# the application's own shutdown comes after this. It only takes this long when the
# endpoint does not answer.
_LIMIT_SECONDS = 3.0
# How much of that the last spans may take to end. It takes no time at all, unless the
# signal came while the main thread held a lock that it needs.
_LAST_SPANS_SECONDS = 1.0


def send_on_sigterm(
    flushes: Sequence[Callable[[], Any]], end_last_spans: Callable[[], Any]
) -> None:
    """Call every one of `flushes` when SIGTERM arrives, before anything else.

    And `end_last_spans` before those, when nothing comes after the signal.
    """
    # Python takes signal handlers from the main thread only.
    if threading.current_thread() is not threading.main_thread():
        return
    previous = signal.getsignal(signal.SIGTERM)
    # None is a handler that was not installed from Python: nothing to go back to.
    if previous is None or previous is signal.SIG_IGN:
        return

    def on_sigterm(signum: int, frame: Any) -> None:
        # Not so when a later handler of the application calls this one. That handler
        # stays, and it decides how the process ends.
        installed = signal.getsignal(signum) is on_sigterm
        if installed:
            # Before sending, so that a second signal does not wait for it.
            signal.signal(signum, previous)
        deadline = time.monotonic() + _LIMIT_SECONDS
        try:
            if installed and not callable(previous):
                _run_all([end_last_spans], time.monotonic() + _LAST_SPANS_SECONDS)
            _run_all(flushes, deadline)
        except Exception:  # noqa: BLE001 — stopping is not up to telemetry
            pass
        if callable(previous):
            previous(signum, frame)
        elif installed:
            signal.raise_signal(signum)

    signal.signal(signal.SIGTERM, on_sigterm)


def _run_all(flushes: Sequence[Callable[[], Any]], deadline: float) -> None:
    """Run each flush in a thread of its own and wait for them, up to the deadline.

    A flush takes locks and has no time limit that works. The signal interrupts the
    main thread anywhere, so a flush there could wait for a lock that its own thread
    holds, for ever. `_thread` for the same reason: `threading` takes a lock to start.
    """
    running = []
    for flush in flushes:
        done = _thread.allocate_lock()
        done.acquire()
        _thread.start_new_thread(_run, (flush, done))
        running.append(done)
    for done in running:
        done.acquire(timeout=max(0.0, deadline - time.monotonic()))


def _run(flush: Callable[[], Any], done: Any) -> None:
    try:
        flush()
    except Exception:  # noqa: BLE001 — nobody is left to tell
        pass
    finally:
        done.release()
