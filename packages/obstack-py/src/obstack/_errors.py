"""Takes a key out of the error of a request that was never sent.

A key that was saved with a line break at its end makes an invalid header, and the
library that refuses it quotes the whole header in its error: h11 for openai and
httpx, http.client and requests for others. openai's own error says "Connection
error.", but the one behind it is in the stack trace all the same.

It is done just before the export, for spans and for log lines, because everybody
who sees an error records it: the span of the call, the ones around it, FastAPI's
instrumentation, and an application that logs it.

An error of httpx or requests says for which address it is. A key in there goes
the same way as in the address of a request (`_addresses.py`). What an application
writes into the line itself stays.
"""

from __future__ import annotations

import logging
import re
from typing import Any

from opentelemetry.sdk.trace import Event, ReadableSpan
from opentelemetry.trace import Status

from obstack._addresses import clean_error

_log = logging.getLogger(__name__)

# The value as repr() writes it, so it ends on its line: Illegal header value b'Bearer …\n'
_QUOTED_HEADER = re.compile(r"""(?i)(header value:?\s+)b?(['"]).*\2""")


def hide_keys(spans: Any = None, logs: Any = None) -> None:
    """Let the processor that exports see no such key."""
    if spans is not None:
        end = spans.on_end
        spans.on_end = lambda span: end(_try(_clean_span, span))
    if logs is not None:
        emit = logs.on_emit
        logs.on_emit = lambda record: emit(_try(_clean_log, record))


def _try(clean: Any, record: Any) -> Any:
    try:
        return clean(record)
    except Exception:  # noqa: BLE001 — a request never fails because of obstack
        _log.debug("obstack could not look for a key in %r", record, exc_info=True)
        return record


def _clean(value: Any) -> Any:
    if not isinstance(value, str):
        return value
    return clean_error(_without_header(value))


def _without_header(value: Any) -> Any:
    return _QUOTED_HEADER.sub(r"\1(hidden by obstack)", value) if isinstance(value, str) else value


def _clean_span(span: ReadableSpan) -> ReadableSpan:
    description = _clean(span.status.description)
    events = [
        Event(event.name, {name: _clean(value) for name, value in (event.attributes or {}).items()}, event.timestamp)
        for event in span.events
    ]
    if description == span.status.description and all(
        old.attributes == new.attributes for old, new in zip(span.events, events)
    ):
        return span
    return ReadableSpan(
        name=span.name,
        context=span.context,
        parent=span.parent,
        resource=span.resource,
        attributes=span.attributes,
        events=events,
        links=span.links,
        kind=span.kind,
        status=Status(span.status.status_code, description),
        start_time=span.start_time,
        end_time=span.end_time,
        instrumentation_scope=span.instrumentation_scope,
    )


def _clean_log(emitted: Any) -> Any:
    record = emitted.log_record
    record.body = _without_header(record.body)
    for name, value in list((record.attributes or {}).items()):
        if (cleaned := (_clean if name.startswith("exception.") else _without_header)(value)) != value:
            record.attributes[name] = cleaned
    return emitted
