"""Exports what the application logs, without appearing in its logging setup.

A handler on the root logger is the obvious way to do this and has two effects on
the application. Python prints an unhandled warning to stderr only while no
handler is configured at all, so one that merely exports takes the application's
own warnings off the terminal. And `logging.basicConfig()` does nothing once the
root logger has a handler, so an application that configures logging after
`init()`, which has to come first, would find that it did not.

So the records are taken where `logging` hands them to handlers, one step
earlier, and the root logger is left as the application has it. What is exported
is the same: every record that would have reached a root handler.
"""

from __future__ import annotations

import functools
import logging
from typing import Any

# Where init() sends records; None until it has run.
_handler: logging.Handler | None = None
_hooked = False


def export_with(handler: logging.Handler) -> None:
    """Send every record that reaches the root logger to `handler` as well."""
    global _handler, _hooked
    _handler = handler
    if _hooked:
        return
    _hooked = True

    call_handlers = logging.Logger.callHandlers

    @functools.wraps(call_handlers)
    def wrapper(self: logging.Logger, record: logging.LogRecord) -> Any:
        try:
            if _handler is not None and _reaches_root(self):
                _handler.handle(record)
            quiet = _is_export_noise(self, record)
        except Exception:  # noqa: BLE001 — a log call never fails because of obstack
            quiet = False
        return None if quiet else call_handlers(self, record)

    logging.Logger.callHandlers = wrapper  # type: ignore[method-assign]


def _reaches_root(logger: logging.Logger) -> bool:
    current: logging.Logger | None = logger
    while current is not None and current.parent is not None:
        if not current.propagate:
            return False
        current = current.parent
    return True


def _is_export_noise(logger: logging.Logger, record: logging.LogRecord) -> bool:
    """Whether this is a raw export error with nowhere to go but the terminal.

    The exporters write several per batch, for as long as the export fails.
    `_failures` says the same thing once, so without a logging setup that one line
    is what the terminal gets. With one, the application sees them all.
    """
    return record.name.startswith("opentelemetry.exporter.") and not logger.hasHandlers()


def logger_provider() -> tuple[Any, Any]:
    """A LoggerProvider exporting over OTLP, with the bridge handler attached.

    And the processor that sends for it, which shutdown() needs.

    OpenTelemetry 1.46 renamed the three modules this needs and will remove the
    old names; 1.45 has only those. A release with neither, or without the bridge,
    raises ImportError, and `init()` carries on without logs.
    """
    from ._errors import hide_keys
    from ._failures import watch

    try:
        from opentelemetry.exporter.otlp.proto.http.log_exporter import OTLPLogExporter
        from opentelemetry.logs import set_logger_provider
        from opentelemetry.sdk.logs import LoggerProvider
        from opentelemetry.sdk.logs.export import BatchLogRecordProcessor
    except ImportError:
        from opentelemetry._logs import set_logger_provider
        from opentelemetry.exporter.otlp.proto.http._log_exporter import OTLPLogExporter
        from opentelemetry.sdk._logs import LoggerProvider
        from opentelemetry.sdk._logs.export import BatchLogRecordProcessor

    # From opentelemetry-instrumentation-logging, which is where upstream moved the
    # bridge: the copy in opentelemetry-sdk is deprecated.
    from opentelemetry.instrumentation.logging.handler import LoggingHandler

    from ._sdk import _export_timeout

    provider = LoggerProvider()
    processor = BatchLogRecordProcessor(
        watch(
            OTLPLogExporter,
            "LOGS",
            timeout=_export_timeout("OTEL_EXPORTER_OTLP_LOGS_TIMEOUT"),
        )
    )
    hide_keys(logs=processor)
    provider.add_log_record_processor(processor)
    set_logger_provider(provider)

    # The filter keeps OpenTelemetry's own diagnostics out: an export failure logs
    # a warning, and exporting that warning would feed the failure back into itself.
    handler = LoggingHandler(logger_provider=provider)
    handler.addFilter(lambda record: not record.name.startswith("opentelemetry"))
    export_with(handler)
    return provider, processor
