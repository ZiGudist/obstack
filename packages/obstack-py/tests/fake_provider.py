"""A local OpenAI- and Anthropic-compatible endpoint the real clients talk to.

The instrumentation is only worth anything if it observes the actual client
library, so no test here constructs a response object or calls a wrapper
directly: every span in this suite comes from `openai` or `anthropic` doing a
real HTTP round trip, with `base_url` pointed here instead of at the provider.
A stubbed client would prove that the wrapper works on a value the test wrote
itself, which is the one thing nobody doubts.

Deterministic on purpose — fixed text, fixed token counts, fixed finish reason —
so an attribute assertion can be an equality rather than a shape check. No
credentials are involved: the clients require a non-empty API key string and get
a placeholder that never leaves this machine.
"""

from __future__ import annotations

import itertools
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Iterator

# The clients refuse to construct without one. It is not a credential.
API_KEY = "obstack-test-no-credential"

OPENAI_MODEL = "gpt-4o-mini"
OPENAI_ANSWER = "The p99 tracks the vector-store lookup inside the agent step."
OPENAI_INPUT_TOKENS = 11
OPENAI_OUTPUT_TOKENS = 7
OPENAI_FINISH_REASON = "stop"
# The same answer in the pieces a stream sends it in.
STREAMED_TEXT = (OPENAI_ANSWER[:20], OPENAI_ANSWER[20:])

ANTHROPIC_MODEL = "claude-sonnet-4-5-20250929"
ANTHROPIC_ANSWER = "The payments API started returning 502s after the last deploy."
ANTHROPIC_INPUT_TOKENS = 9
ANTHROPIC_OUTPUT_TOKENS = 5
ANTHROPIC_STOP_REASON = "end_turn"

# Ask for this model and part of the prompt was in the provider's cache. The two
# count it differently: OpenAI's prompt_tokens holds the cached tokens, Anthropic's
# input_tokens leaves them out.
CACHED_MODEL = "cached"
CACHE_READ_TOKENS = 1000
CACHE_WRITE_TOKENS = 200
# How much of the write Anthropic keeps for an hour. The rest, for five minutes.
CACHE_WRITE_1H_TOKENS = 50

# Ask for this model and the endpoint answers 500, so the client raises the way
# a real outage makes it raise.
FAILING_MODEL = "boom"

# The Responses API only. A turn that is one tool call and no text, a call that was
# asked to run in the background, one 500 before the answer, and a stream that
# breaks off: with an event that says why, and without a word.
TOOL_MODEL = "tool"
BACKGROUND_MODEL = "background"
FLAKY_MODEL = "flaky"
ERROR_EVENT_MODEL = "error-event"
CUT_MODEL = "cut"
STREAM_ERROR = "the model stopped answering"

# How many requests asked for FLAKY_MODEL so far.
_flaky_requests = itertools.count(1)


def _openai_body() -> dict[str, Any]:
    return {
        "id": "chatcmpl-obstack-fake",
        "object": "chat.completion",
        "created": 1700000000,
        "model": OPENAI_MODEL,
        "choices": [
            {
                "index": 0,
                "message": {"role": "assistant", "content": OPENAI_ANSWER},
                "finish_reason": OPENAI_FINISH_REASON,
            }
        ],
        "usage": {
            "prompt_tokens": OPENAI_INPUT_TOKENS,
            "completion_tokens": OPENAI_OUTPUT_TOKENS,
            "total_tokens": OPENAI_INPUT_TOKENS + OPENAI_OUTPUT_TOKENS,
        },
    }


def _openai_cached_body() -> dict[str, Any]:
    body = _openai_body()
    body["usage"]["prompt_tokens"] += CACHE_READ_TOKENS + CACHE_WRITE_TOKENS
    body["usage"]["prompt_tokens_details"] = {
        "cached_tokens": CACHE_READ_TOKENS,
        "cache_write_tokens": CACHE_WRITE_TOKENS,
    }
    return body


def _openai_stream() -> bytes:
    """The same answer as server-sent events, for the streaming pass-through."""
    chunks = [
        {
            "id": "chatcmpl-obstack-fake",
            "object": "chat.completion.chunk",
            "created": 1700000000,
            "model": OPENAI_MODEL,
            "choices": [
                {
                    "index": 0,
                    "delta": {"role": "assistant", "content": OPENAI_ANSWER},
                    "finish_reason": None,
                }
            ],
        },
        {
            "id": "chatcmpl-obstack-fake",
            "object": "chat.completion.chunk",
            "created": 1700000000,
            "model": OPENAI_MODEL,
            "choices": [
                {"index": 0, "delta": {}, "finish_reason": OPENAI_FINISH_REASON}
            ],
        },
    ]
    lines = [f"data: {json.dumps(chunk)}\n\n" for chunk in chunks]
    lines.append("data: [DONE]\n\n")
    return "".join(lines).encode()


def _response_body(model: str) -> dict[str, Any]:
    """What the Responses API answers with, and what its streams end with."""
    message = {
        "id": "msg_obstack_fake",
        "type": "message",
        "role": "assistant",
        "status": "completed",
        "content": [{"type": "output_text", "text": OPENAI_ANSWER, "annotations": []}],
    }
    tool_call = {
        "id": "fc_obstack_fake",
        "type": "function_call",
        "call_id": "call_obstack_fake",
        "name": "look_up",
        "arguments": '{"what":"p99"}',
        "status": "completed",
    }
    body: dict[str, Any] = {
        "id": "resp_obstack_fake",
        "object": "response",
        "created_at": 1700000000,
        "status": "completed",
        "error": None,
        "incomplete_details": None,
        "instructions": None,
        "metadata": {},
        "model": OPENAI_MODEL,
        "output": [tool_call if model == TOOL_MODEL else message],
        "parallel_tool_calls": True,
        "tool_choice": "auto",
        "tools": [],
        "usage": {
            "input_tokens": OPENAI_INPUT_TOKENS,
            "output_tokens": OPENAI_OUTPUT_TOKENS,
            "output_tokens_details": {"reasoning_tokens": 3},
            "total_tokens": OPENAI_INPUT_TOKENS + OPENAI_OUTPUT_TOKENS,
        },
    }
    if model == CACHED_MODEL:
        body["usage"]["input_tokens"] += CACHE_READ_TOKENS + CACHE_WRITE_TOKENS
        body["usage"]["input_tokens_details"] = {
            "cached_tokens": CACHE_READ_TOKENS,
            "cache_write_tokens": CACHE_WRITE_TOKENS,
        }
    if model == BACKGROUND_MODEL:
        body.update(status="queued", output=[], usage=None)
    return body


def _response_stream(model: str) -> bytes:
    """The same answer as server-sent events, in the order OpenAI sends them."""
    final = _response_body(model)
    opening = {**final, "status": "in_progress", "output": [], "usage": None}
    item = final["output"][0]
    events: list[dict[str, Any]] = [
        {"type": "response.created", "response": opening},
        {"type": "response.in_progress", "response": opening},
    ]
    if model == TOOL_MODEL:
        where = {"item_id": item["id"], "output_index": 0}
        events += [
            {
                "type": "response.output_item.added",
                "output_index": 0,
                "item": {**item, "arguments": "", "status": "in_progress"},
            },
            {
                "type": "response.function_call_arguments.delta",
                **where,
                "delta": item["arguments"],
            },
            {
                "type": "response.function_call_arguments.done",
                **where,
                "name": item["name"],
                "arguments": item["arguments"],
            },
        ]
    else:
        where = {"item_id": item["id"], "output_index": 0, "content_index": 0}
        part = item["content"][0]
        events += [
            {
                "type": "response.output_item.added",
                "output_index": 0,
                "item": {**item, "content": [], "status": "in_progress"},
            },
            {
                "type": "response.content_part.added",
                **where,
                "part": {**part, "text": ""},
            },
            *(
                {
                    "type": "response.output_text.delta",
                    **where,
                    "delta": text,
                    "logprobs": [],
                }
                for text in STREAMED_TEXT
            ),
        ]
        if model == CUT_MODEL:
            return _events(events)
        if model == ERROR_EVENT_MODEL:
            events.append(
                {
                    "type": "error",
                    "code": "server_error",
                    "message": STREAM_ERROR,
                    "param": None,
                }
            )
            return _events(events)
        events += [
            {
                "type": "response.output_text.done",
                **where,
                "text": part["text"],
                "logprobs": [],
            },
            {"type": "response.content_part.done", **where, "part": part},
        ]
    events += [
        {"type": "response.output_item.done", "output_index": 0, "item": item},
        {"type": "response.completed", "response": final},
    ]
    return _events(events)


def _events(events: list[dict[str, Any]]) -> bytes:
    return "".join(
        f"event: {event['type']}\ndata: "
        f"{json.dumps({**event, 'sequence_number': number})}\n\n"
        for number, event in enumerate(events)
    ).encode()


def _anthropic_body() -> dict[str, Any]:
    return {
        "id": "msg_obstack_fake",
        "type": "message",
        "role": "assistant",
        "model": ANTHROPIC_MODEL,
        "content": [{"type": "text", "text": ANTHROPIC_ANSWER}],
        "stop_reason": ANTHROPIC_STOP_REASON,
        "stop_sequence": None,
        "usage": {
            "input_tokens": ANTHROPIC_INPUT_TOKENS,
            "output_tokens": ANTHROPIC_OUTPUT_TOKENS,
        },
    }


def _anthropic_cached_body() -> dict[str, Any]:
    body = _anthropic_body()
    body["usage"]["cache_read_input_tokens"] = CACHE_READ_TOKENS
    body["usage"]["cache_creation_input_tokens"] = CACHE_WRITE_TOKENS
    body["usage"]["cache_creation"] = {
        "ephemeral_5m_input_tokens": CACHE_WRITE_TOKENS - CACHE_WRITE_1H_TOKENS,
        "ephemeral_1h_input_tokens": CACHE_WRITE_1H_TOKENS,
    }
    return body


def _anthropic_stream() -> bytes:
    """The same message as server-sent events, tokens where Anthropic puts them."""
    opening = {**_anthropic_body(), "content": [], "stop_reason": None}
    opening["usage"] = {"input_tokens": ANTHROPIC_INPUT_TOKENS, "output_tokens": 1}
    events: list[dict[str, Any]] = [
        {"type": "message_start", "message": opening},
        {
            "type": "content_block_start",
            "index": 0,
            "content_block": {"type": "text", "text": ""},
        },
        {
            "type": "content_block_delta",
            "index": 0,
            "delta": {"type": "text_delta", "text": ANTHROPIC_ANSWER},
        },
        {"type": "content_block_stop", "index": 0},
        {
            "type": "message_delta",
            "delta": {"stop_reason": ANTHROPIC_STOP_REASON, "stop_sequence": None},
            "usage": {"output_tokens": ANTHROPIC_OUTPUT_TOKENS},
        },
        {"type": "message_stop"},
    ]
    return "".join(
        f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events
    ).encode()


class _Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def do_POST(self) -> None:  # noqa: N802 — BaseHTTPRequestHandler's naming
        length = int(self.headers.get("Content-Length") or 0)
        request = json.loads(self.rfile.read(length) or b"{}")
        cached = request.get("model") == CACHED_MODEL
        flaky = request.get("model") == FLAKY_MODEL and next(_flaky_requests) % 2

        if request.get("model") == FAILING_MODEL or flaky:
            self._send(500, b'{"error":{"message":"the model is on fire"}}')
        elif self.path == "/v1/chat/completions" and request.get("stream"):
            self._send(200, _openai_stream(), content_type="text/event-stream")
        elif self.path == "/v1/chat/completions":
            body = _openai_cached_body() if cached else _openai_body()
            self._send(200, json.dumps(body).encode())
        elif self.path == "/v1/responses" and request.get("stream"):
            self._send(
                200,
                _response_stream(request.get("model")),
                content_type="text/event-stream",
                cut=request.get("model") == CUT_MODEL,
            )
        elif self.path == "/v1/responses":
            self._send(200, json.dumps(_response_body(request.get("model"))).encode())
        elif self.path == "/v1/messages" and request.get("stream"):
            self._send(200, _anthropic_stream(), content_type="text/event-stream")
        elif self.path == "/v1/messages":
            body = _anthropic_cached_body() if cached else _anthropic_body()
            self._send(200, json.dumps(body).encode())
        else:
            self._send(404, b'{"error":{"message":"no such route"}}')

    def _send(
        self,
        status: int,
        body: bytes,
        content_type: str = "application/json",
        cut: bool = False,
    ) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        # More than there is, so the client sees the connection close on it.
        self.send_header("Content-Length", str(len(body) + cut))
        self.end_headers()
        self.wfile.write(body)
        self.close_connection = cut

    def log_message(self, *args: Any) -> None:
        """Silence the per-request line stdlib prints to stderr."""


class _Server(ThreadingHTTPServer):
    def handle_error(self, *args: Any) -> None:
        """Say nothing: clients that hang up are what some of the tests are about."""


def serve() -> Iterator[str]:
    """Run the endpoint on a free port and yield its base URL."""
    server = _Server(("127.0.0.1", 0), _Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
