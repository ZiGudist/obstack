# obstack

**Every layer. One trace.**

[Website](https://obstack.dev) · [Docs](https://obstack.dev/docs) · [Discord](https://discord.gg/A6WyXkgyWp)

obstack is observability for AI software: it joins your API calls, agent steps,
tool calls, LLM calls and infrastructure into one trace. When something fails,
you can follow it from the request to the prompt to the pod in one place,
instead of matching timestamps across tools.

![An obstack trace: one request drawn as a waterfall of API, tool, agent and LLM steps, with the pods they ran on underneath](apps/web/public/shots/trace-pipeline.png)

*A trace in the demo workspace. The company and its data are made up.*

It speaks standard OpenTelemetry. If your app already sends OpenTelemetry data,
you can point it at obstack without changing your code.

## Quick start

### Use obstack cloud

1. Create an account at [app.obstack.dev/signup](https://app.obstack.dev/signup).
2. Open **Settings → API keys** and issue a key. It is shown once, so copy it.
3. Send a trace. If your app already uses OpenTelemetry, set these and restart it:

   ```bash
   export OTEL_EXPORTER_OTLP_ENDPOINT=https://ingest.obstack.dev
   export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
   export OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20YOUR_KEY
   ```

   Keep the `%20`. OpenTelemetry drops a header that contains a plain space. The
   cloud accepts OTLP over HTTP, not gRPC.

   If it doesn't use OpenTelemetry yet, add [an SDK](#add-an-sdk).
4. Open **Traces** and pick the newest one.

### Host it yourself

You need only Git and Docker:

```bash
git clone https://github.com/ZiGudist/obstack && ./obstack/deploy/self-host/install.sh
```

Then open <http://localhost:3000> and sign up. The
[self-hosting guide](https://obstack.dev/docs/self-hosting/install) covers your
first trace, backups, upgrades and building from source, and there is a
[Helm chart](deploy/helm/obstack/README.md) for Kubernetes.

### Look around first

You can run the app on your computer with made-up data. You need Node.js (we use
version 24), but no account and no database.

```bash
git clone https://github.com/ZiGudist/obstack.git
cd obstack
npm install
npm run dev
```

Open <http://localhost:3000/app>. For a good first trace, open
<http://localhost:3000/app/traces/a3f8c1d92b6e407f>: a pod runs out of memory
and cuts an LLM answer short.

## Add an SDK

The SDKs set up OpenTelemetry for you and record your LLM calls: the model,
prompt, answer and token counts. obstack works out the cost when the data
arrives.

> **The SDKs aren't on PyPI or npm yet.** The `0.0.1` packages there only hold
> the names. Install from a clone of this repository, as shown below.

Both SDKs read the standard `OTEL_*` settings. Set `OTEL_SERVICE_NAME` to your
app's name, next to the settings above.

### Python

```bash
# from the root of this repository
pip install './packages/obstack-py[fastapi]'
```

```python
import obstack

obstack.init()  # first: everything imported below is instrumented, not before

from fastapi import FastAPI  # noqa: E402
from openai import AsyncOpenAI  # noqa: E402

app = FastAPI()
client = AsyncOpenAI()


@obstack.trace_tool
async def knowledge_lookup(question: str) -> list[str]:
    return await search(question)


@obstack.trace_agent
async def answer_question(question: str) -> str:
    facts = await knowledge_lookup(question)
    completion = await client.chat.completions.create(
        model="gpt-4o-mini",
        messages=[{"role": "user", "content": f"{facts}\n\n{question}"}],
    )
    return completion.choices[0].message.content
```

### TypeScript

```bash
# from the root of this repository
npm pack ./packages/obstack-js --pack-destination /path/to/your-app
# then, in your app's folder
npm install ./obstack-js-0.1.0.tgz
```

```ts
// telemetry.ts
import { init } from "obstack-js";
init();
```

```ts
import "./telemetry.js"; // first
import OpenAI from "openai";
import { traceAgent, traceTool } from "obstack-js";

const openai = new OpenAI();

export async function answer(question: string) {
  return traceAgent("answer_question", async () => {
    const facts = await traceTool("knowledge_lookup", () => lookup(question));
    const completion = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: `${question}\n\n${facts.join("\n")}` }],
    });
    return completion.choices[0]?.message.content;
  });
}
```

`search` and `lookup` stand for your own code.

### Before you rely on them

- **`init()` comes first.** In Python, a library imported before it isn't recorded,
  and nothing warns you. The TypeScript page says when the order matters in Node.
- **Prompts and answers are sent in full.** There is no switch to turn that off.
- **The Python SDK doesn't record streaming LLM calls**, except those of OpenAI's
  Responses API. Your app works as before, but the call is missing from the trace. The
  TypeScript SDK does record them; the token counts of a streamed chat completion come
  only if you ask OpenAI for them.
- If obstack can't be reached, your app keeps working. The SDKs never raise an
  error into it.

The [Python](packages/obstack-py/README.md) and
[TypeScript](packages/obstack-js/README.md) pages list which libraries and
versions are covered.

## What it doesn't do

obstack is young. Some screens still show sample data, and they are marked as
such. [What obstack does not do](https://obstack.dev/docs/what-obstack-does-not-do)
lists the gaps, so you can check before you depend on something. The rest of the
documentation is at [obstack.dev/docs](https://obstack.dev/docs).

## What's in this repository

| Folder | What it is |
| --- | --- |
| [`apps/web`](apps/web) | The web app, the website and the documentation (Next.js) |
| [`services/ingest`](services/ingest) | The service that receives telemetry, prices it and stores it (Go) |
| [`packages/obstack-py`](packages/obstack-py) | The Python SDK |
| [`packages/obstack-js`](packages/obstack-js) | The Node.js SDK |
| [`demo`](demo) | Small sample apps that send real traces |
| [`deploy`](deploy) | Docker Compose, Helm, Vercel and other ways to run it |

## Getting help

- **You have a question, or want to talk:** join us on
  [Discord](https://discord.gg/A6WyXkgyWp).
- **Something is broken, or you have an idea:**
  [open an issue](https://github.com/ZiGudist/obstack/issues/new/choose).
- **You found a security problem:** please don't open an issue. Follow
  [SECURITY.md](SECURITY.md).

## Contributing

Bug reports and ideas are welcome. Pull requests from outside have to wait until
our contributor agreement is final. [CONTRIBUTING.md](CONTRIBUTING.md) shows how
to set up, test and propose a change. Everyone who takes part follows the
[code of conduct](CODE_OF_CONDUCT.md).

## Licence

obstack is open core:

- The core is under the [GNU AGPL, version 3](LICENSE). Self-hosting is free,
  for companies too.
- The SDKs and the sample apps are under Apache-2.0, so you can use them in a
  closed app.
- Any folder named `ee` is under a commercial licence. There are no paid
  features in it today.

[LICENSING.md](LICENSING.md) has the details.
