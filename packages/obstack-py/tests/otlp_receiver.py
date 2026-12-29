"""A local OTLP/HTTP endpoint, for the tests that judge what a process sent.

`obstack.init()` configures a whole process, so those tests run one and look at
the only thing the outside world sees of it: the requests it makes.
"""

from __future__ import annotations

import contextlib
import threading
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable, Iterator

from opentelemetry.proto.collector.logs.v1.logs_service_pb2 import (
    ExportLogsServiceRequest,
)
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
)
from opentelemetry.proto.trace.v1.trace_pb2 import Status

# gen_ai.* attributes a producer stamps on spans that are not model calls. The
# rule, and this list, are ingest's: internal/mapping/mapping.go, "Layer
# classification". A test that counted only obstack's own spans could not see a
# call another library reported a second time.
_NOT_A_CALL = ("gen_ai.provider.name", "gen_ai.conversation.id")
_NOT_A_CALL_OPERATIONS = ("invoke_agent", "execute_tool")
_NOT_A_CALL_PREFIXES = ("gen_ai.agent.", "gen_ai.tool.")


@dataclass
class Span:
    name: str
    scope: str
    span_id: bytes
    parent_id: bytes
    attributes: dict[str, Any]
    failed: bool

    @property
    def is_model_call(self) -> bool:
        if self.attributes.get("gen_ai.operation.name") in _NOT_A_CALL_OPERATIONS:
            return False
        return any(
            key.startswith("gen_ai.")
            and key not in _NOT_A_CALL
            and not key.startswith(_NOT_A_CALL_PREFIXES)
            for key in self.attributes
        )


@dataclass
class Received:
    url: str = ""
    spans: list[Span] = field(default_factory=list)
    logs: list[str] = field(default_factory=list)
    paths: list[str] = field(default_factory=list)
    raw: str = ""  # every byte, for a test that looks for what must not be there
    keys: set[str | None] = field(default_factory=set)

    @property
    def model_calls(self) -> list[Span]:
        return [span for span in self.spans if span.is_model_call]


@contextlib.contextmanager
def receiver(
    status: int = 200, after: Callable[[], Any] | None = None
) -> Iterator[Received]:
    """Serve OTLP on a free port, answering every export with `status`.

    `after` runs before each answer, so it decides how long that takes.
    """
    received = Received()

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:  # noqa: N802 — BaseHTTPRequestHandler's naming
            body = self.rfile.read(int(self.headers["Content-Length"]))
            received.paths.append(self.path)
            received.raw += body.decode("latin-1")
            received.keys.add(self.headers["Authorization"])
            if after is not None:
                after()
            if self.path == "/v1/traces":
                received.spans += _spans(body)
            elif self.path == "/v1/logs":
                received.logs += _logs(body)
            self.send_response(status)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def log_message(self, *args: Any) -> None:
            """Silence the per-request line stdlib prints to stderr."""

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        received.url = f"http://127.0.0.1:{server.server_port}"
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            yield received
        finally:
            server.shutdown()


def _spans(body: bytes) -> list[Span]:
    request = ExportTraceServiceRequest.FromString(body)
    return [
        Span(
            name=span.name,
            scope=scope.scope.name,
            span_id=span.span_id,
            parent_id=span.parent_span_id,
            attributes={a.key: _value(a.value) for a in span.attributes},
            failed=span.status.code == Status.STATUS_CODE_ERROR,
        )
        for resource in request.resource_spans
        for scope in resource.scope_spans
        for span in scope.spans
    ]


def _logs(body: bytes) -> list[str]:
    request = ExportLogsServiceRequest.FromString(body)
    return [
        record.body.string_value
        for resource in request.resource_logs
        for scope in resource.scope_logs
        for record in scope.log_records
    ]


def _value(value: Any) -> Any:
    kind = value.WhichOneof("value")
    return None if kind is None else getattr(value, kind)
