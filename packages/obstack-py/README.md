# obstack-py

Agent observability in two lines. `obstack.init()` sets up OpenTelemetry from the
standard `OTEL_*` environment and turns on what produces an
[obstack](https://obstack.dev) trace: an API span from your web framework, an LLM
span from your provider client with the prompt, completion, tokens and model on
it, and agent and tool spans from two decorators.

It is thin over the stock OpenTelemetry Python SDK: standard OTLP on the wire,
nothing proprietary. It works against obstack, against an OpenTelemetry
Collector, or against any other OTLP endpoint you point it at.

[Documentation](https://obstack.dev/docs/sdks/python) ·
[Get an API key](https://app.obstack.dev/signup)

## Install

```bash
pip install 'obstack-py[fastapi] @ https://github.com/ZiGudist/obstack/releases/download/sdk-v0.1.0/obstack_py-0.1.0-py3-none-any.whl'
```

It imports as `obstack`, and needs Python 3.10 or newer. Install it from this
address, not by its name: `obstack-py` on PyPI is an empty placeholder for now,
and `obstack` there is somebody else's. A version that is not released yet can be installed
[from the repository](#from-the-repository).

The quotes are for zsh, which reads `[fastapi]` as a pattern. The `[fastapi]`
extra adds the stock FastAPI instrumentation, which produces the API span; FastAPI
itself you install as usual. Leave the extra off if you don't use FastAPI;
everything else still works.

## Use

```python
import obstack

obstack.init()
```

Those two lines go **first, above every other import in your entry-point
module**. `init()` replaces `fastapi.FastAPI`, so a module that already ran
`from fastapi import FastAPI` holds the original class, and the app it builds has
no API spans. Nothing errors when that happens.

Your linter wants imports at the top of the file, so say why they are not:

```python
import obstack

obstack.init()  # first: everything imported below is instrumented, not before

from fastapi import FastAPI  # noqa: E402
from openai import AsyncOpenAI  # noqa: E402

app = FastAPI()
client = AsyncOpenAI()


@obstack.trace_tool
async def knowledge_lookup(question: str) -> list[str]:
    return ["Refunds take five working days."]


@obstack.trace_agent
async def answer_question(question: str) -> str:
    facts = await knowledge_lookup(question)
    completion = await client.chat.completions.create(
        model="gpt-4o-mini",
        messages=[{"role": "user", "content": f"{facts}\n\n{question}"}],
    )
    return completion.choices[0].message.content


@app.get("/answer")
async def answer(question: str) -> str:
    return await answer_question(question)
```

One request to that app produces:

```
GET /answer                 api    from the FastAPI instrumentation
└─ agent.answer_question    agent  obstack.agent.step="answer_question"
   ├─ tool.knowledge_lookup tool   obstack.tool.name="knowledge_lookup"
   └─ chat gpt-4o-mini      llm    gen_ai.* attributes
```

Both decorators take an optional name, `@obstack.trace_agent("plan")`, and default
to the function's own name. Both work on `def` and `async def`. Neither records
arguments or return values: those are your customers' data, and sending them
somewhere is not this SDK's decision.

`init()` returns a handle with `shutdown()`, which sends what is still waiting and
stops. You rarely need it: the same is sent when Python exits, and
[when the process is told to stop](#when-the-process-is-told-to-stop).

Neither holds a program for long when telemetry can't be delivered. An address that
takes no connection is not tried again. One that takes it and doesn't answer has 5
seconds, or as long as `OTEL_EXPORTER_OTLP_TIMEOUT` says, in seconds, if you set that.

## What is instrumented

Exactly this, and nothing else:

| | Covered | Not covered |
|---|---|---|
| OpenAI, `openai` 1.0 and newer | `chat.completions.create` and `chat.completions.parse` (`beta.chat.completions.parse` before 1.92), sync and async; streaming too, with `stream=True` or `chat.completions.stream()`, see below for the token counts | every other way to get a chat completion, such as `chat.completions.retrieve` |
| OpenAI's Responses API, `openai` 1.66 and newer | `responses.create` and `responses.parse`, sync and async; streaming too, with `stream=True` or `responses.stream()` | every other way to get a response, such as `responses.retrieve`, `responses.compact` and WebSockets |
| Anthropic, `anthropic` 0.30 and newer | `messages.create` and `messages.parse`, sync and async; streaming too, with `stream=True` or `messages.stream()`; the same on `client.beta.messages`, and so every request of its tool runner | every other way to get a message, such as `messages.batches` |
| API layer | FastAPI, with the `[fastapi]` extra | every other framework: use the stock OpenTelemetry instrumentation for it |
| Logs | what reaches the root logger, tied to the active span | loggers with `propagate = False` |

The tests drive the real client libraries against a local server, at both ends:
`openai` 1.0.0 and 3.76.1, `anthropic` 0.30.0 and 2.25.0. For the Responses API the
lower end is `openai` 1.66.0.

**Streamed calls are recorded too.** The span ends when the stream does, and holds
what the span of a plain call holds, as far as the provider sends it:

- Anthropic and OpenAI's Responses API always send the token counts.
- For a chat completion, OpenAI sends them only if you ask:

  ```python
  stream = client.chat.completions.create(
      model="gpt-4o-mini",
      messages=messages,
      stream=True,
      stream_options={"include_usage": True},
  )
  ```

  They come in one more chunk at the end, whose `choices` list is empty, so code that
  reads `chunk.choices[0]` has to skip it. obstack does not add the option for you,
  because it changes what your app receives. Without it the span has no token counts,
  so obstack cannot know what the call cost.

**A stream your app stops reading** is recorded with what had arrived, and with the
finish reason `interrupted`. The counts come last, so they are missing. Only Anthropic
sends the input count first, and that one is recorded.

**A stream that fails** is recorded as an error, with the text so far.

**A background response** (`background=True`) is recorded when you start it, with the
status `queued` and no counts. The answer you fetch later is not recorded, unless you
stream it from the start.

**An answer you read yourself**, through `with_streaming_response`, is recorded only
with `stream=True`. Get the events from `response.parse()`: when you read the lines or
the bytes, the span has what you asked and nothing of the answer.

**When Anthropic sums up a long conversation** within a call, which it calls
compaction, the tokens of that are in the span's counts. What its advisor tool takes is
not: that is another model, with another price.

**Anthropic's own spans.** From version 1.14, `anthropic` creates OpenTelemetry
spans itself once tracing is set up. obstack keeps one model call per real call:

- For the calls in the table, obstack's span is the one you get. It carries the
  prompt and the answer; Anthropic's doesn't by default.
- For an answer you read yourself, you get Anthropic's own span, without the prompt,
  the answer and the token counts.
- With the tool runner, you also get Anthropic's spans for the run and for each tool.
  Neither counts as a model call.
- `ANTHROPIC_OPEN_TELEMETRY=false` turns all of Anthropic's spans off.
- `ANTHROPIC_OPEN_TELEMETRY=true` makes Anthropic's span the one you get for
  every call.

## GenAI attributes

| Attribute | Value |
|-----------|-------|
| `gen_ai.system` | `openai` or `anthropic` |
| `gen_ai.request.model` | the model you asked for |
| `gen_ai.response.model` | the model the provider answered with |
| `gen_ai.prompt` | the request's messages array, as JSON; for the Responses API, `instructions` as the system message and then `input` |
| `gen_ai.completion` | the assistant's text |
| `gen_ai.usage.input_tokens` / `gen_ai.usage.output_tokens` | the provider's counts, and nothing when it sent none; the input holds cached tokens too, which Anthropic itself counts apart |
| `gen_ai.usage.cache_read.input_tokens` / `gen_ai.usage.cache_creation.input_tokens` | how much of the input came from the provider's cache, and how much was written to it, when the provider says |
| `anthropic.usage.cache_creation.ephemeral_1h_input_tokens` | how much of that write Anthropic keeps for an hour, which costs more, when Anthropic says |
| `gen_ai.response.finish_reasons` | an array of one, in the provider's own words; the Responses API has no finish reason, so it is the response's `status`; `interrupted` when your app stopped reading a stream before there was one |
| `gen_ai.response.time_to_first_chunk` | for a streamed call, the seconds until the answer began: the first text, refusal, reasoning or tool call. It is with the span's attributes on the trace page |

**The whole prompt and the whole completion are sent.** There is no switch to
turn that off. If your prompts must not leave your systems, don't call `init()`
in that process.

No cost is sent. obstack works it out from the tokens and the model.

## When the process is told to stop

Docker, Kubernetes and most hosts stop a process with SIGTERM, which ends Python
without running anything that runs at exit. So `init()` sets a handler that sends
what is waiting, for 3 seconds at most. Then the process ends the way it would have:
the handler you had set runs, or the signal kills it with its usual exit status.

When the signal kills it, a streamed call that is still open is sent too, with what had
arrived and the finish reason `interrupted`. A handler of yours may still read the
stream to its end, so then the span waits for that, or for the process to exit.

- A handler you set after `init()` replaces this one. Let yours end with
  `sys.exit()`, or call `shutdown()` in it.
- Nothing is set when `init()` runs outside the main thread, or when the process
  ignores SIGTERM.
- With `uvicorn --workers`, `uvicorn --reload` and `uvicorn` before 0.47, what the app
  writes while it shuts down is not sent. To keep that too, call `shutdown()` after
  the `yield` of your lifespan.
- To do without: `signal.signal(signal.SIGTERM, signal.SIG_DFL)` after `init()`.

Python runs a signal handler when the main thread is back in Python code. A process
in the middle of a long call into a C library stops when that call returns.

## Your logging stays yours

`init()` adds no handler to your loggers and changes no level. Your warnings reach
the terminal as before, and `logging.basicConfig()` works before or after
`init()`. Records are exported at the level your loggers let through, which is
`WARNING` until you set another.

If you hide secrets in log lines, do it in a record factory
([`logging.setLogRecordFactory()`](https://docs.python.org/3/library/logging.html#logging.setLogRecordFactory)):
it sees every record before obstack and your handlers do, but not what you add with `extra`.
A filter on a logger sees that too, but only for what that logger writes itself, so one on
the root logger misses all others. And a filter or a formatter on a handler changes only
what that handler writes, not what obstack gets.

## When something is wrong

A broken telemetry setup never breaks the application:

- `init()` doesn't raise. If it can't start, it warns once and the app runs
  without telemetry.
- When telemetry can't be delivered, one line says why, once for each problem:

  ```
  obstack: telemetry is not arriving: https://ingest.obstack.dev refused the API key (HTTP 401); check OTEL_EXPORTER_OTLP_HEADERS. The application is not affected.
  ```

  It goes through the `obstack` logger, and never contains your key.
- An export timeout that can't work, such as zero, is named in a warning and
  replaced with 10 seconds.
- Your functions run whether or not a span could be started. Your exceptions come
  through as they were, recorded on the span.

## Requests

The address of each request that FastAPI gets is sent, with what follows the `?`, and with
the visitor's IP address and the name of their browser. A value that opens something is
replaced with `REDACTED`: the one of a parameter such as `token`, `code`, `key`, `password`,
`session` or `signature`, however the name is written. The same goes for an address in the
text of an error or of a log line. A login in such an address goes too, as in
`postgres://name:password@host`, as long as a `/`, `?` or `#` in the password is written as
`%2F`, `%3F` or `%23`. Everything else stays, so a search for a person's name is sent, and
so is a secret in the path of an address.

## Environment

All of it is standard OpenTelemetry. There is no obstack-specific variable, so if
you outgrow `init()` and write your own OpenTelemetry setup, you keep every
setting.

| Variable | Purpose |
|----------|---------|
| `OTEL_SERVICE_NAME` | service name on every span and log |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP/HTTP base URL, e.g. `http://127.0.0.1:4318` |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `http/protobuf` |
| `OTEL_EXPORTER_OTLP_HEADERS` | `Authorization=Bearer%20<key>` — **URL-encoded**, so the space is %20 |
| `OTEL_SEMCONV_STABILITY_OPT_IN` | `init()` defaults it to `http`, so FastAPI emits the stable `http.request.method` rather than the legacy `http.method`; the api layer does not depend on it, since `http.route` classifies the span in either mode |
| `OTEL_BSP_SCHEDULE_DELAY` / `OTEL_BLRP_SCHEDULE_DELAY` | export interval, ms |
| `OTEL_EXPORTER_OTLP_TIMEOUT` | how long an export may take, in seconds |

For obstack's cloud the endpoint is `https://ingest.obstack.dev`. For one on your
own machine:

```bash
export OTEL_SERVICE_NAME=my-agent
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318
export OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20<key>
uvicorn main:app --port 8000
```

## From the repository

To run a version that is not released, let pip build it. You need Git:

```bash
pip install 'obstack-py[fastapi] @ git+https://github.com/ZiGudist/obstack#subdirectory=packages/obstack-py'
```

In a clone, `pip install './packages/obstack-py[fastapi]'` from its root does the same.

`CONTRIBUTING.md` there says how to run the tests.

## Licence

Apache-2.0. Putting this package in your own application, open or closed, puts
your code under no other licence.
