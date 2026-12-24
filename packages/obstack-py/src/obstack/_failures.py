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
import os
from typing import Any
from urllib.parse import urlsplit

_log = logging.getLogger("obstack")

_HEADERS_VARIABLE = "OTEL_EXPORTER_OTLP_HEADERS"
_ENDPOINT_VARIABLE = "OTEL_EXPORTER_OTLP_ENDPOINT"

_HIDDEN = "(hidden: it may hold your API key)"

# Problems already reported by this process: traces and logs usually fail for the
# same reason, and so does every batch after the first.
_reported: set[str] = set()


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
        result = export(batch)
        # Spans and logs have a result enum each; the member names are the same.
        if getattr(result, "name", None) == "FAILURE":
            try:
                _report(session)
            except Exception:  # noqa: BLE001 — reporting a failure must not be one
                pass
        return result

    exporter.export = reporting_export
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
    from requests.exceptions import InvalidHeader

    class WatchedSession(requests.Session):
        url: Any = None
        outcome: Any = None  # a status code, or the exception instead of one

        def request(self, method: Any, url: Any, *args: Any, **kwargs: Any) -> Any:
            self.url = url
            try:
                response = super().request(method, url, *args, **kwargs)
            except InvalidHeader as error:
                self.outcome = error
                # Its own text quotes the header, and the exporter logs that text.
                raise InvalidHeader(_HIDDEN) from None
            except Exception as error:
                self.outcome = error
                raise
            self.outcome = response.status_code
            return response

    return WatchedSession()


def _report(session: Any) -> None:
    problem = _problem(session)
    if problem in _reported:
        return
    _reported.add(problem)
    _log.warning(
        "obstack: telemetry is not arriving: %s. The application is not affected.",
        problem,
    )


def _problem(session: Any) -> str:
    outcome = session.outcome if session is not None else None
    if outcome is None:
        return "the exporter gave up on a batch; configure logging to see why"

    address = _address(session.url)
    if address is None:
        return f"{_ENDPOINT_VARIABLE} is not a valid address"
    if outcome in (401, 403):
        return (
            f"{address} refused the API key (HTTP {outcome}); "
            f"check {_HEADERS_VARIABLE}"
        )
    if outcome in (404, 405):
        return f"{address} takes no telemetry (HTTP {outcome}); check {_ENDPOINT_VARIABLE}"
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
