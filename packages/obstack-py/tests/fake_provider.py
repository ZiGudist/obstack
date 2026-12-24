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

# A turn that is one tool call and no text, one 500 before the answer, and a stream
# that breaks off: with an event that says why, and without a word.
TOOL_MODEL = "tool"
FLAKY_MODEL = "flaky"
ERROR_EVENT_MODEL = "error-event"
CUT_MODEL = "cut"
STREAM_ERROR = "the model stopped answering"

# Chat completions only: an answer in the JSON that was asked for, and one that ran
# into the limit on its tokens.
JSON_MODEL = "json"
JSON_ANSWER = '{"cause":"the vector store"}'
LONG_MODEL = "long"

# The Responses API only: a call that was asked to run in the background.
BACKGROUND_MODEL = "background"

# Chat completions only: a provider that sends the count so far with every chunk, and
# no chunk of its own for the last one.
RUNNING_MODEL = "running"
# And one that does not count, and says so with zeros.
UNCOUNTED_MODEL = "uncounted"

# Anthropic only: it searched the web while it answered and read what it found, so
# the input has grown since the stream began. So has what went to the cache.
SEARCH_MODEL = "search"
FOUND_TOKENS = 400
FOUND_CACHED_TOKENS = 300

# Blocks beside the text: the model's reasoning, tools that ran at the provider, a
# summary of what came before, and one that no version of the client knows.
BLOCKS_MODEL = "blocks"
# The model that was asked declines, and another one answers.
FALLBACK_MODEL = "fallback"
FALLBACK_ANSWERED_BY = "claude-obstack-fallback"
# The provider first sums up what came before, and counts that apart.
COMPACTED_MODEL = "compacted"
# Nothing but the summary was asked for, so the message itself took no tokens.
SUMMARY_MODEL = "summary"
SUMMARY_USAGE = {
    "input_tokens": 144,
    "output_tokens": 276,
    "cache_read_input_tokens": 30,
    "cache_creation_input_tokens": 20,
    "cache_creation": {"ephemeral_5m_input_tokens": 15, "ephemeral_1h_input_tokens": 5},
}
# It asks for a tool once, and answers when it has the result.
TOOL_RUN_MODEL = "tool-run"

# The model of every request, in the order they came.
requested: list[str] = []

# How many requests asked for FLAKY_MODEL so far.
_flaky_requests = itertools.count(1)


def _openai_body(model: str) -> dict[str, Any]:
    message: dict[str, Any] = {"role": "assistant", "content": OPENAI_ANSWER}
    if model == TOOL_MODEL:
        call = {"name": "look_up", "arguments": '{"what":"p99"}'}
        message = {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {"id": "call_obstack_fake", "type": "function", "function": call}
            ],
        }
    if model == JSON_MODEL:
        message["content"] = JSON_ANSWER
    body: dict[str, Any] = {
        "id": "chatcmpl-obstack-fake",
        "object": "chat.completion",
        "created": 1700000000,
        "model": OPENAI_MODEL,
        "choices": [
            {
                "index": 0,
                "message": message,
                "finish_reason": "tool_calls"
                if model == TOOL_MODEL
                else OPENAI_FINISH_REASON,
            }
        ],
        "usage": {
            "prompt_tokens": OPENAI_INPUT_TOKENS,
            "completion_tokens": OPENAI_OUTPUT_TOKENS,
            "total_tokens": OPENAI_INPUT_TOKENS + OPENAI_OUTPUT_TOKENS,
        },
    }
    if model == LONG_MODEL:
        body["choices"][0]["finish_reason"] = "length"
    if model == CACHED_MODEL:
        body["usage"]["prompt_tokens"] += CACHE_READ_TOKENS + CACHE_WRITE_TOKENS
        body["usage"]["prompt_tokens_details"] = {
            "cached_tokens": CACHE_READ_TOKENS,
            "cache_write_tokens": CACHE_WRITE_TOKENS,
        }
    return body


def _openai_stream(model: str, options: dict[str, Any]) -> bytes:
    """The same answer as server-sent events, the tokens last and only on request."""
    final = _openai_body(model)
    (choice,) = final["choices"]
    message = choice["message"]
    if message["content"] is None:
        deltas = [
            {"tool_calls": [{"index": 0, **call} for call in message["tool_calls"]]}
        ]
    else:
        deltas = [{"content": text} for text in STREAMED_TEXT]
    deltas[0] = {"role": "assistant", **deltas[0]}
    broken = model in (CUT_MODEL, ERROR_EVENT_MODEL)
    choices = [
        *([{"index": 0, "delta": delta, "finish_reason": None}] for delta in deltas),
        [{"index": 0, "delta": {}, "finish_reason": choice["finish_reason"]}],
    ]
    if broken:
        del choices[-1]
    chunk = {**final, "object": "chat.completion.chunk"}
    del chunk["usage"]
    chunks: list[dict[str, Any]] = [{**chunk, "choices": c} for c in choices]
    if options.get("include_usage"):
        chunks = [{**c, "usage": None} for c in chunks]
        chunks.append({**chunk, "choices": [], "usage": final["usage"]})
        if broken:
            del chunks[-1]
    if model == RUNNING_MODEL:
        so_far = {**final["usage"], "completion_tokens": 1}
        chunks = [{**c, "usage": so_far} for c in chunks if c["choices"]]
        chunks[-1]["usage"] = final["usage"]
    if model == UNCOUNTED_MODEL:
        chunks[-1]["usage"] = dict.fromkeys(final["usage"], 0)
    if model == ERROR_EVENT_MODEL:
        chunks.append({"error": {"message": STREAM_ERROR}})
    lines = [f"data: {json.dumps(chunk)}\n\n" for chunk in chunks]
    if not broken:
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


_BLOCKS: list[dict[str, Any]] = [
    {"type": "thinking", "thinking": "Hm.", "signature": "obstack-fake"},
    {"type": "redacted_thinking", "data": "obstack-fake"},
    {
        "type": "server_tool_use",
        "id": "srvtoolu_obstack_fake",
        "name": "bash_code_execution",
        "input": {"command": "date"},
    },
    {
        "type": "bash_code_execution_tool_result",
        "tool_use_id": "srvtoolu_obstack_fake",
        "content": {
            "type": "bash_code_execution_result",
            "stdout": "today",
            "stderr": "",
            "return_code": 0,
            "content": [],
        },
    },
    {"type": "container_upload", "file_id": "file_obstack_fake"},
    {"type": "compaction", "content": "They talked about p99."},
    {"type": "hologram", "text": None, "shape": {"sides": 3}},
]


_FALLBACK: dict[str, Any] = {
    "type": "fallback",
    "from": {"model": ANTHROPIC_MODEL},
    "to": {"model": FALLBACK_ANSWERED_BY},
    "trigger": {"type": "refusal", "category": None},
}


def _anthropic_body(model: str) -> dict[str, Any]:
    content: dict[str, Any] = {"type": "text", "text": ANTHROPIC_ANSWER}
    if model == TOOL_MODEL:
        content = {
            "type": "tool_use",
            "id": "toolu_obstack_fake",
            "name": "look_up",
            "input": {"what": "p99"},
        }
    if model == JSON_MODEL:
        content["text"] = JSON_ANSWER
    search = {
        "type": "server_tool_use",
        "id": "srvtoolu_obstack_fake",
        "name": "web_search",
        "input": {},
    }
    body: dict[str, Any] = {
        "id": "msg_obstack_fake",
        "type": "message",
        "role": "assistant",
        "model": ANTHROPIC_MODEL,
        "content": [
            *([search] if model == SEARCH_MODEL else []),
            *(_BLOCKS if model == BLOCKS_MODEL else []),
            *([_FALLBACK] if model == FALLBACK_MODEL else []),
            content,
        ],
        "stop_reason": "tool_use" if model == TOOL_MODEL else ANTHROPIC_STOP_REASON,
        "stop_sequence": None,
        "usage": {
            "input_tokens": ANTHROPIC_INPUT_TOKENS,
            "output_tokens": ANTHROPIC_OUTPUT_TOKENS,
        },
    }
    if model == FALLBACK_MODEL:
        body["model"] = FALLBACK_ANSWERED_BY
    if model == SUMMARY_MODEL:
        body["usage"] = {"input_tokens": 0, "output_tokens": 0}
    if model in (COMPACTED_MODEL, SUMMARY_MODEL):
        answer = {"type": "message", **body["usage"]}
        # Another model's tokens, at another price.
        advice = {"type": "advisor_message", "model": "claude-advisor", **SUMMARY_USAGE}
        summary = {"type": "compaction", **SUMMARY_USAGE}
        body["usage"]["iterations"] = [summary, answer, advice]
    if model in (CACHED_MODEL, SEARCH_MODEL):
        body["usage"].update(
            cache_read_input_tokens=CACHE_READ_TOKENS,
            cache_creation_input_tokens=CACHE_WRITE_TOKENS,
            cache_creation={
                "ephemeral_5m_input_tokens": CACHE_WRITE_TOKENS - CACHE_WRITE_1H_TOKENS,
                "ephemeral_1h_input_tokens": CACHE_WRITE_1H_TOKENS,
            },
        )
    if model == SEARCH_MODEL:
        body["usage"]["input_tokens"] += FOUND_TOKENS
        body["usage"]["cache_creation_input_tokens"] += FOUND_CACHED_TOKENS
        kept = body["usage"]["cache_creation"]
        kept["ephemeral_5m_input_tokens"] += FOUND_CACHED_TOKENS
    return body


def message_usage(model: str) -> dict[str, Any]:
    return _anthropic_body(model)["usage"]


def _anthropic_stream(model: str) -> bytes:
    """The same message as server-sent events, tokens where Anthropic puts them."""
    final = _anthropic_body(model)
    *searches, content = final["content"]
    index = len(searches)
    opening = {**final, "content": [], "stop_reason": None, "model": ANTHROPIC_MODEL}
    before = _anthropic_body(CACHED_MODEL if model == SEARCH_MODEL else model)
    # The output count here is no count yet.
    opening["usage"] = {**before["usage"], "output_tokens": 1, "iterations": None}
    # Totals for the whole message, not what came on top of the first event. The
    # lifetimes of what was cached are in the first event only.
    usage = {k: v for k, v in final["usage"].items() if k != "cache_creation"}
    if model not in (CACHED_MODEL, SEARCH_MODEL):
        # All there is without a cache or a search.
        usage = {k: usage[k] for k in ("output_tokens", "iterations") if k in usage}
    if model == TOOL_MODEL:
        empty = {**content, "input": {}}
        deltas = [
            {"type": "input_json_delta", "partial_json": json.dumps(content["input"])}
        ]
    else:
        empty = {**content, "text": ""}
        deltas = [
            {"type": "text_delta", "text": text}
            for text in (content["text"][:20], content["text"][20:])
        ]
    events: list[dict[str, Any]] = [
        {"type": "message_start", "message": opening},
        *(
            {"type": f"content_block_{edge}", "index": at, "content_block": search}
            for at, search in enumerate(searches)
            for edge in ("start", "stop")
        ),
        {"type": "content_block_start", "index": index, "content_block": empty},
        *(
            {"type": "content_block_delta", "index": index, "delta": delta}
            for delta in deltas
        ),
    ]
    if model == ERROR_EVENT_MODEL:
        error = {"type": "overloaded_error", "message": STREAM_ERROR}
        events.append({"type": "error", "error": error})
    elif model != CUT_MODEL:
        events += [
            {"type": "content_block_stop", "index": index},
            {
                "type": "message_delta",
                "delta": {"stop_reason": final["stop_reason"], "stop_sequence": None},
                "usage": usage,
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
        model = request.get("model")
        requested.append(model)
        # The beta API is the same address with `?beta=true`.
        self.path = self.path.partition("?")[0]
        if model == TOOL_RUN_MODEL:
            has_result = "tool_result" in json.dumps(request["messages"])
            model = ANTHROPIC_MODEL if has_result else TOOL_MODEL
        flaky = model == FLAKY_MODEL and next(_flaky_requests) % 2

        if model == FAILING_MODEL or flaky:
            self._send(500, b'{"error":{"message":"the model is on fire"}}')
        elif self.path == "/v1/chat/completions" and request.get("stream"):
            options = request.get("stream_options") or {}
            self._stream(model, _openai_stream(model, options))
        elif self.path == "/v1/chat/completions":
            self._send(200, json.dumps(_openai_body(model)).encode())
        elif self.path == "/v1/responses" and request.get("stream"):
            self._stream(model, _response_stream(model))
        elif self.path == "/v1/responses":
            self._send(200, json.dumps(_response_body(model)).encode())
        elif self.path == "/v1/messages" and request.get("stream"):
            self._stream(model, _anthropic_stream(model))
        elif self.path == "/v1/messages":
            self._send(200, json.dumps(_anthropic_body(model)).encode())
        else:
            self._send(404, b'{"error":{"message":"no such route"}}')

    def _stream(self, model: str, body: bytes) -> None:
        self._send(200, body, "text/event-stream", cut=model == CUT_MODEL)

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
