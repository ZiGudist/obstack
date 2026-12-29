"""Says once, in plain words, why telemetry is not arriving.

OpenTelemetry's exporters report a failed export through `logging`, several lines
per batch, for as long as it keeps failing. An application that never configured
logging needs less than that and has to get it: one line that names the problem.
The line goes through `logging` too, so an application that did configure it
decides where it lands.

What the line never carries is a credential. It is built from the status code and
the kind of failure only, never from a header, a response or an exception's text,
and the address is cut down to its host, because a URL can hold a password or a
key as well.
"""

from __future__ import annotations

import logging
import math
import os
import re
import time
from typing import Any
from urllib.parse import urlsplit

_log = logging.getLogger("obstack")

_HEADERS_VARIABLE = "OTEL_EXPORTER_OTLP_HEADERS"
_ENDPOINT_VARIABLE = "OTEL_EXPORTER_OTLP_ENDPOINT"

_HIDDEN = "(hidden: it may hold your API key)"

# Problems already reported by this process: traces and logs usually fail for the
# same reason, and so does every batch after the first.
_reported: set[str] = set()

# How long an address has to answer once the application is done, in seconds. Enough for
# a slow connection. An answer that takes longer than this is not waited for.
_DEFAULT_LAST_WAIT = 5.0
# OpenTelemetry waits for no longer than this when it stops a batch processor.
_LONGEST_LAST_WAIT = 30.0

# That time and when it is over, once begin_last_wait() is called.
_last_wait: float | None = None
_deadline = math.inf
# The addresses that did not answer in it, and what came instead. They are not asked again.
_silent: dict[str | None, Any] = {}


def begin_last_wait() -> None:
    """From now on an address that does not answer in time is given up.

    An exporter keeps trying for 10 seconds and has nothing to stop it early, traces and
    logs do so one after the other, and all that time a program that is done would not
    end. An application that says how long an export may take has said how long to wait.
    """
    global _last_wait, _deadline
    seconds = []
    for signal in ("", "_TRACES", "_LOGS"):
        try:
            seconds.append(float(os.environ[f"OTEL_EXPORTER_OTLP{signal}_TIMEOUT"]))
        except (KeyError, ValueError):
            pass
    seconds = [s for s in seconds if math.isfinite(s) and s > 0]
    _last_wait = min(max(seconds, default=_DEFAULT_LAST_WAIT), _LONGEST_LAST_WAIT)
    _deadline = time.monotonic() + _last_wait


def outlasts(exporter: Any) -> bool:
    """Wait for the export that is under way, and say whether it takes too long.

    It began before begin_last_wait(), so its request may take longer. The ones that
    begin later may not.
    """
    session = getattr(exporter, "obstack_session", None)
    export = session.export if session is not None else None
    while export is not None and session.export is export:
        if time.monotonic() > _deadline:
            from requests.exceptions import Timeout

            if session.outcome is None:
                session.outcome = Timeout()
            _silent[_address(session.url)] = session.outcome
            _report(session, session.signal)
            return True
        time.sleep(0.01)
    return False


def watch(exporter_class: Any, signal: str, **kwargs: Any) -> Any:
    """Build an OTLP exporter that reports its first failure of each kind."""
    session = _session(signal)
    if session is not None:
        kwargs["session"] = session
    try:
        exporter = exporter_class(**kwargs)
    except TypeError:
        # An exporter that no longer takes a session still exports.
        kwargs.pop("session", None)
        session = None
        exporter = exporter_class(**kwargs)
    export = exporter.export

    def reporting_export(batch: Any) -> Any:
        if session is not None:
            session.url = session.outcome = None
            session.export = object()
        try:
            result = export(batch)
        finally:
            if session is not None:
                session.export = None
        # Spans and logs have a result enum each; the member names are the same.
        # A redirect is not followed, and the exporter calls it a success all the same.
        if getattr(result, "name", None) == "FAILURE" or _is_redirect(session):
            try:
                _report(session, signal)
            except Exception:  # noqa: BLE001 — reporting a failure must not be one
                pass
        return result

    exporter.export = reporting_export
    exporter.obstack_session = session
    return exporter


def _session(signal: str) -> Any:
    """The HTTP session for the exporter, remembering how the last request went.

    None when the application chose a credential provider: that is a session of its
    own, and the exporter ignores it when it is given another.
    """
    prefix = "OTEL_PYTHON_EXPORTER_OTLP_HTTP_"
    for variable in ("CREDENTIAL_PROVIDER", f"{signal}_CREDENTIAL_PROVIDER"):
        if os.environ.get(prefix + variable):
            return None
    try:
        import requests
    except ImportError:
        return None
    from requests.exceptions import ConnectionError, InvalidHeader, Timeout
    from urllib3.exceptions import NewConnectionError

    class WatchedSession(requests.Session):
        url: Any = None
        outcome: Any = None  # a status code, or the exception instead of one
        export: Any = None  # one for each export, while it lasts

        def request(self, method: Any, url: Any, *args: Any, **kwargs: Any) -> Any:
            self.url = url
            if _last_wait is not None:
                if self.outcome is not None and time.monotonic() > _deadline:
                    # Another attempt at an export that was told to come back later.
                    _silent[_address(url)] = self.outcome
                if _address(url) in _silent:
                    self.outcome = _silent[_address(url)]
                    raise _NoAnswer
                kwargs["timeout"] = min(kwargs.get("timeout") or _last_wait, _last_wait)
            try:
                response = super().request(method, url, *args, **kwargs)
            except InvalidHeader as error:
                self.outcome = error
                # Its own text quotes the header, and the exporter logs that text.
                raise InvalidHeader(_HIDDEN) from None
            except Exception as error:
                self.outcome = error
                if _last_wait is not None and no_answer(error):
                    _silent[_address(url)] = error
                    # Anything but a connection error, which the exporter would retry.
                    raise _NoAnswer from None
                raise
            self.outcome = response.status_code
            return response

    def no_answer(error: Exception) -> bool:
        # A connection that was open and is gone is no reason not to make a new one.
        reason = getattr(error.args[0] if error.args else None, "reason", None)
        return isinstance(error, Timeout) or (
            isinstance(error, ConnectionError)
            and isinstance(reason, NewConnectionError)
        )

    session = WatchedSession()
    session.signal = signal
    # Without one, requests takes a login for this address, or for any, from ~/.netrc,
    # and sends that in place of the key.
    session.auth = lambda request: request
    return session


class _NoAnswer(Exception):
    def __str__(self) -> str:
        return "the address does not answer, and the process is ending"


def _is_redirect(session: Any) -> bool:
    outcome = session.outcome if session is not None else None
    return isinstance(outcome, int) and 300 <= outcome < 400


def _report(session: Any, signal: str) -> None:
    problem = _problem(session, signal)
    if problem in _reported:
        return
    _reported.add(problem)
    _log.warning(
        "obstack: telemetry is not arriving: %s. The application is not affected.",
        problem,
    )


def _problem(session: Any, signal: str) -> str:
    outcome = session.outcome if session is not None else None
    if outcome is None:
        return "the exporter gave up on a batch; configure logging to see why"

    address = _address(session.url)
    if address is None:
        return f"{_ENDPOINT_VARIABLE} is not a valid address"
    if outcome in (401, 403) and not _has_key(signal):
        return (
            f"{address} got no API key (HTTP {outcome}); "
            f"set {_HEADERS_VARIABLE} to Authorization=Bearer%20<key>"
        )
    if outcome in (401, 403):
        return (
            f"{address} refused the API key (HTTP {outcome}); "
            f"check {_HEADERS_VARIABLE}"
        )
    if outcome in (404, 405):
        return f"{address} takes no telemetry (HTTP {outcome}); check {_ENDPOINT_VARIABLE}"
    if _is_redirect(session):
        # A doubled slash gets one, and so does http:// where https:// is meant.
        return (
            f"{address} sent a redirect (HTTP {outcome}), which an export does not "
            f"follow; check {_ENDPOINT_VARIABLE}"
        )
    if isinstance(outcome, int):
        return f"{address} answered HTTP {outcome}"

    from requests import exceptions

    if isinstance(outcome, exceptions.InvalidHeader):
        return f"{_HEADERS_VARIABLE} has a value that cannot be sent"
    if isinstance(outcome, exceptions.SSLError):
        return f"the certificate of {address} could not be verified"
    if isinstance(outcome, exceptions.Timeout):
        return f"{address} did not answer in time"
    if isinstance(outcome, exceptions.ConnectionError):
        return f"could not connect to {address}; check {_ENDPOINT_VARIABLE}"
    return f"sending to {address} failed with {type(outcome).__name__}"


def _has_key(signal: str) -> bool:
    """Whether the environment holds a header that the exporter can read, `name=value`.

    Any header, because another backend may take its key in one of its own.
    """
    return any(
        re.search(r"[^\s,=]\s*=\s*[^\s,]", os.environ.get(variable, ""))
        for variable in (f"OTEL_EXPORTER_OTLP_{signal}_HEADERS", _HEADERS_VARIABLE)
    )


def _address(url: Any) -> str | None:
    """Scheme, host and port of `url`, or None when it does not have them."""
    try:
        parts = urlsplit(url)
        host = parts.netloc.rpartition("@")[2]
    except ValueError:
        return None
    if parts.scheme not in ("http", "https") or not host:
        return None
    return f"{parts.scheme}://{host}"


class _HideHeaders(logging.Filter):
    """Keeps a header OpenTelemetry could not parse out of its own warning."""

    def filter(self, record: logging.LogRecord) -> bool:
        if record.args:
            record.args = (_HIDDEN,)
        return True


def hide_headers() -> None:
    """Stop OpenTelemetry printing the API key when the headers do not parse.

    Its warning about a malformed `OTEL_EXPORTER_OTLP_HEADERS` quotes the header.
    """
    logger = logging.getLogger("opentelemetry.util.re")
    if not any(isinstance(f, _HideHeaders) for f in logger.filters):
        logger.addFilter(_HideHeaders())
