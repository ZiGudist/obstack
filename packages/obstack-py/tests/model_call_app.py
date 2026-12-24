"""One model call from an application with obstack's two lines in it.

Run as a subprocess by test_one_span_per_call.py: `init()` registers the process's
tracer provider, which is what makes Anthropic's SDK start tracing itself, and the
test process has a provider of its own.

    python model_call_app.py <provider url> <call> [option ...]

It prints the answer, so a test can tell that the application got one.
"""

from __future__ import annotations

import asyncio
import atexit
import gc
import inspect
import sys
import weakref

import anthropic
import fake_provider
import openai

import obstack

URL, CALL, *OPTIONS = sys.argv[1:]

MESSAGES = [{"role": "user", "content": "why did p99 jump?"}]
CLAUDE = {
    "model": fake_provider.ANTHROPIC_MODEL,
    "max_tokens": 64,
    "messages": MESSAGES,
}
GPT = {"model": fake_provider.OPENAI_MODEL, "messages": MESSAGES}
KEPT = []


# Some clients complain about a stream that is still there when Python takes itself
# apart. Registered before `init()`, so that it runs after what obstack does at exit.
@atexit.register
def let_go() -> None:
    KEPT.clear()
    gc.collect()


# As a temporary directory does. Now all finalizers run after that as well, at exit.
weakref.finalize(let_go, str)


def claude(cls=anthropic.Anthropic):
    options = {}
    if "client-options" in OPTIONS:
        # Complete as soon as it is given: the environment is not read at all.
        options["open_telemetry"] = {"traces": {"content_mode": "content"}}
    if "client-off" in OPTIONS:
        options["open_telemetry"] = False
    return cls(api_key=fake_provider.API_KEY, base_url=URL, max_retries=0, **options)


def gpt(cls=openai.OpenAI):
    return cls(api_key=fake_provider.API_KEY, base_url=f"{URL}/v1", max_retries=0)


def text(message) -> str:
    return message.content[0].text


def deltas(events) -> str:
    return "".join(e.delta.text for e in events if e.type == "content_block_delta")


def anthropic_sync(client):
    return text(client.messages.create(**CLAUDE))


def anthropic_raw(client):
    return text(client.messages.with_raw_response.create(**CLAUDE).parse())


def anthropic_parse(client):
    return text(client.messages.parse(**CLAUDE))


def anthropic_tool_runner(client):
    @anthropic.beta_tool
    def look_up(what: str) -> str:
        """Look it up."""
        return f"{what} is high"

    asked = {**CLAUDE, "model": fake_provider.TOOL_RUN_MODEL, "tools": [look_up]}
    return text(client.messages.tool_runner(**asked).until_done())


def anthropic_unread(client):
    with client.messages.with_streaming_response.create(**CLAUDE) as response:
        return text(response.parse())


def anthropic_stream(client):
    return deltas(client.messages.create(**CLAUDE, stream=True))


def anthropic_stream_helper(client):
    with client.messages.stream(**CLAUDE) as stream:
        return "".join(stream.text_stream)


def anthropic_stream_left(client):
    with client.messages.stream(**CLAUDE) as stream:
        for _ in stream.text_stream:
            return fake_provider.ANTHROPIC_ANSWER


async def anthropic_async_stream_helper(client):
    async with client.messages.stream(**CLAUDE) as stream:
        return "".join([text async for text in stream.text_stream])


async def anthropic_async(client):
    return text(await client.messages.create(**CLAUDE))


async def anthropic_async_raw(client):
    parsed = (await client.messages.with_raw_response.create(**CLAUDE)).parse()
    return text(await parsed if asyncio.iscoroutine(parsed) else parsed)


async def anthropic_async_stream(client):
    stream = await client.messages.create(**CLAUDE, stream=True)
    return deltas([event async for event in stream])


def openai_sync(client):
    return client.chat.completions.create(**GPT).choices[0].message.content


def openai_raw(client):
    response = client.chat.completions.with_raw_response.create(**GPT)
    return response.parse().choices[0].message.content


def openai_stream(client):
    chunks = client.chat.completions.create(**GPT, stream=True)
    return "".join(c.choices[0].delta.content or "" for c in chunks)


def openai_stream_counted(client):
    # In extra_body, where every version of the client takes it.
    options = {"stream_options": {"include_usage": True}}
    chunks = client.chat.completions.create(**GPT, stream=True, extra_body=options)
    return "".join(c.choices[0].delta.content or "" for c in chunks if c.choices)


def openai_stream_left(client):
    options = {"stream_options": {"include_usage": True}}
    for _ in client.chat.completions.create(**GPT, stream=True, extra_body=options):
        return fake_provider.OPENAI_ANSWER


def openai_stream_kept(client):
    KEPT.append(client.chat.completions.create(**GPT, stream=True))
    next(iter(KEPT[0]))
    return fake_provider.OPENAI_ANSWER


def openai_responses(client):
    asked = {"model": GPT["model"], "input": MESSAGES}
    return client.responses.create(**asked).output_text


def openai_responses_stream(client):
    asked = {"model": GPT["model"], "input": MESSAGES}
    events = client.responses.create(**asked, stream=True)
    return "".join(e.delta for e in events if e.type == "response.output_text.delta")


async def openai_async(client):
    completion = await client.chat.completions.create(**GPT)
    return completion.choices[0].message.content


def main() -> None:
    call = globals()[CALL]
    is_async = inspect.iscoroutinefunction(call)
    if CALL.startswith("anthropic"):
        build, cls = claude, (anthropic.AsyncAnthropic if is_async else anthropic.Anthropic)
    else:
        build, cls = gpt, (openai.AsyncOpenAI if is_async else openai.OpenAI)

    client = build(cls) if "client-first" in OPTIONS else None
    handle = obstack.init()
    client = client or build(cls)
    # Everything there is under `messages`, there is under `beta.messages`.
    client = client.beta if "beta" in OPTIONS else client

    @obstack.trace_agent("answer")
    def step() -> str:
        return asyncio.run(call(client)) if is_async else call(client)

    print(step())
    if "no-shutdown" not in OPTIONS:
        handle.shutdown()


main()
