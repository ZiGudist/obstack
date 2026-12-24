"""`obstack.init()` — the second of the two lines an application writes.

Everything here is stock OpenTelemetry assembled in one place: a TracerProvider
and a LoggerProvider, OTLP/HTTP exporters whose every knob comes from the
standard `OTEL_*` environment, a hook in `logging` so ordinary
`logging.info(...)` calls export correlated with the active span, and the
instrumentations that make the api and llm layers appear. There is no
obstack-specific environment variable and there never should be: an application
that outgrows this function replaces it with its own OTel wiring and keeps every
setting it already had.

Fail-open (PRD §9) is the reason the body sits behind one try/except. An
observability SDK that can take an application down with it — because the
endpoint was mistyped, because an `OTEL_*` value would not parse — has inverted
its own value proposition. When init() fails it warns once and hands back a
handle that does nothing; the application keeps serving, untraced.

The same rule is why OpenTelemetry's SDK is imported inside the functions here
and not at the top: a release that moves a module then costs the part that needed
it and a warning, never the application's `import obstack`.
"""

from __future__ import annotations

import atexit
import importlib.util
import logging
import math
import os
import sys
from typing import TYPE_CHECKING, Any, Callable

if TYPE_CHECKING:
    from opentelemetry.sdk.trace import TracerProvider

_log = logging.getLogger(__name__)

# Standard OTel, not obstack's: without it the HTTP instrumentations emit the
# legacy `http.method` rather than the stable `http.request.method` ingest's
# api-layer classifier reads. The api layer itself does not hang on it — that
# classifier takes `http.route` as well, and the instrumentations write the route
# in either mode — so what this default buys is the attribute name the semantic
# conventions settled on, not the layer.
# setdefault, so an application that has already chosen a value keeps it.
_SEMCONV_OPT_IN = "OTEL_SEMCONV_STABILITY_OPT_IN"

# The exporters' own default, in seconds, for a timeout that cannot work.
_DEFAULT_EXPORT_TIMEOUT = 10.0

_handle: "Obstack | None" = None


class Obstack:
    """The handle `init()` returns. Owns the two providers it created, if any."""

    def __init__(
        self,
        tracer_provider: Any = None,
        logger_provider: Any = None,
    ) -> None:
        self._providers = tuple(
            p for p in (tracer_provider, logger_provider) if p is not None
        )

    def shutdown(self) -> None:
        """Flush and stop both pipelines.

        The stock providers already flush at exit, and init() has them flush on
        SIGTERM, so this is for processes that want the last request's telemetry
        gone before they return — a test, a short-lived job, a worker being
        drained. Calling it on a handle whose init() failed does nothing.
        """
        if self._providers:
            _end_open_streams()
        for provider in self._providers:
            try:
                provider.shutdown()
            except Exception:  # noqa: BLE001 — shutdown is not the app's problem
                _log.warning("obstack could not shut down %r", provider, exc_info=True)


def init() -> Obstack:
    """Configure OpenTelemetry for this process and return the obstack handle.

    Idempotent: the second call does nothing and returns the same handle, so a
    module that calls it at import time and a `main()` that calls it again cost
    one pipeline, not two.
    """
    global _handle
    if _handle is not None:
        return _handle
    try:
        _handle = _configure()
    except Exception as exc:  # noqa: BLE001 — fail open, D83
        _log.warning(
            "obstack.init() failed (%s); telemetry is off and the application is "
            "unaffected",
            exc,
            exc_info=True,
        )
        _handle = Obstack()
    return _handle


def _configure() -> Obstack:
    from opentelemetry import trace
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor

    from ._failures import hide_headers, watch
    from ._sigterm import send_on_sigterm

    os.environ.setdefault(_SEMCONV_OPT_IN, "http")
    hide_headers()

    tracer_provider = TracerProvider()
    tracer_provider.add_span_processor(
        BatchSpanProcessor(
            watch(
                OTLPSpanExporter,
                "TRACES",
                timeout=_export_timeout("OTEL_EXPORTER_OTLP_TRACES_TIMEOUT"),
            )
        )
    )
    trace.set_tracer_provider(tracer_provider)
    # Python runs these last in, first out: before the provider's own shutdown.
    atexit.register(_end_open_streams)

    # Traces are on from here. Whatever fails below costs its own part only.
    logger_provider = _try("log export", _logger_provider)
    _try("the OpenAI instrumentation", _instrument_openai, tracer_provider)
    _try("the Anthropic instrumentation", _instrument_anthropic, tracer_provider)
    _try("the FastAPI instrumentation", _instrument_fastapi, tracer_provider)

    providers = [p for p in (tracer_provider, logger_provider) if p is not None]
    flushes = [p.force_flush for p in providers]
    _try("sending on SIGTERM", send_on_sigterm, flushes, _end_open_streams)

    return Obstack(tracer_provider, logger_provider)


def _end_open_streams() -> None:
    # Without this module there is no stream. Importing it here could wait for an import
    # that SIGTERM interrupted.
    genai = sys.modules.get(f"{__package__}.instrumentation._genai")
    if genai is None:
        return
    try:
        genai.end_open_streams()
    except Exception:  # noqa: BLE001 — as in shutdown()
        _log.warning("obstack could not end the open streams", exc_info=True)


def _try(part: str, turn_on: Callable[..., Any], *args: Any) -> Any:
    try:
        return turn_on(*args)
    except Exception as exc:  # noqa: BLE001 — fail open, one part at a time
        _log.warning("obstack: %s is off (%s: %s)", part, type(exc).__name__, exc)
        return None


def _logger_provider() -> Any:
    from ._logs import logger_provider

    return logger_provider()


# BaseInstrumentor logs at ERROR when its dependency is missing, which would mean
# an application that simply does not use OpenAI starts up with an error in its
# logs; checking first keeps quiet the case that is not a problem.
def _instrument_openai(tracer_provider: TracerProvider) -> None:
    if importlib.util.find_spec("openai") is not None:
        from .instrumentation import OpenAIInstrumentor

        OpenAIInstrumentor().instrument(tracer_provider=tracer_provider)


def _instrument_anthropic(tracer_provider: TracerProvider) -> None:
    if importlib.util.find_spec("anthropic") is not None:
        from .instrumentation import AnthropicInstrumentor

        AnthropicInstrumentor().instrument(tracer_provider=tracer_provider)


def _export_timeout(signal_variable: str) -> float | None:
    """The timeout to build an exporter with; None leaves it to the exporter.

    The exporter replaces a value that is not a number with its default and says
    so. It accepts zero, a negative number, `nan` and `inf`, and then every export
    fails, which an application that never configured logging is not told.
    """
    for variable in (signal_variable, "OTEL_EXPORTER_OTLP_TIMEOUT"):
        raw = os.environ.get(variable)
        if raw:
            break
    else:
        return None
    try:
        seconds = float(raw)
    except ValueError:
        return None
    if math.isfinite(seconds) and seconds > 0:
        return None
    _log.warning(
        "obstack: %s=%r would stop every export; using %g seconds",
        variable,
        raw,
        _DEFAULT_EXPORT_TIMEOUT,
    )
    return _DEFAULT_EXPORT_TIMEOUT


def _instrument_fastapi(tracer_provider: TracerProvider) -> None:
    """Turn on the api layer, when `obstack-py[fastapi]` is installed.

    Global rather than per-app instrumentation, because the two documented lines
    are all the application writes — there is no `instrument_app(app)` call to
    ask for. It patches FastAPI's constructor, so init() has to run before the
    application object is created.
    """
    try:
        from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
    except ImportError:
        _log.debug(
            "obstack: FastAPI instrumentation not installed; no api-layer spans "
            "from this process (install obstack-py[fastapi])"
        )
        return
    FastAPIInstrumentor().instrument(tracer_provider=tracer_provider)
