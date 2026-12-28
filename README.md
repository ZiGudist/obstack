# obstack

**Every layer. One trace.**

[Website](https://obstack.dev) · [Docs](https://obstack.dev/docs) · [Discord](https://discord.gg/A6WyXkgyWp)

obstack is open-source observability for infrastructure and AI agents. It keeps
the logs, metrics and traces of your servers, containers and clusters, and it
joins your API calls, agent steps, tool calls, LLM calls and pods into one trace.
When something fails, you can follow it from the request to the prompt to the pod
in one place, instead of matching timestamps across tools.

**Try it:** [open the demo](https://obstack.dev/app), which needs no account,
[create a free account](https://app.obstack.dev/signup), or run it on your own
machine with Git and Docker:

```bash
git clone https://github.com/ZiGudist/obstack && ./obstack/deploy/self-host/install.sh
```

The [quick start](#quick-start) has the next steps for both.

You can use either half without the other:

| If you run servers, containers or a cluster | If you build with AI agents |
|---|---|
| **Infrastructure**: servers with their disks, memory and load, and the Docker containers on them; Kubernetes nodes and pods, restarts, and use against limits | **Traces**: every agent step, tool call and model call, as a waterfall |
| **Logs** of every container, of a server's services and of NGINX, searched by text, service and level | **Prompts and answers**, where your setup sends them |
| **Metrics** of clusters, Linux servers, NGINX, Redis, PostgreSQL, MySQL, MongoDB and Kafka, in charts and dashboards | **Tokens and cost** for each call, model and service |
| **Service map** with the databases, queues and APIs your services call, and service pages, all drawn from your traces | **Issues**: failed runs with the same shape, grouped |
| **Alerts** to Slack or a webhook, on a threshold, when data stops or when a scheduled job did not run | **MCP**: your coding agent reads the same data |

When something new breaks, [Horus](https://obstack.dev/docs/horus) opens a request with the
evidence. You can copy it for your own coding agent. On a server where Horus is connected,
you can also say yes, and it prepares a draft pull request for you to review. obstack never
merges it.

To start with infrastructure, follow the guide for
[a Kubernetes cluster](https://obstack.dev/docs/guides/monitor-kubernetes),
[Docker container logs](https://obstack.dev/docs/guides/docker-logs),
[a Linux server](https://obstack.dev/docs/guides/linux-server) and
[what its containers use](https://obstack.dev/docs/guides/docker-containers). Each one adds a
collector next to what you run and leaves your apps as they are.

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

It takes a few minutes. Then create your account at <http://localhost:3000/signup>. The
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
and cuts an LLM answer short. For the servers, open
<http://localhost:3000/app/infra>.

## Add an SDK

The SDKs set up OpenTelemetry for you and record your LLM calls: the model,
prompt, answer and token counts. obstack works out the cost when the data
arrives.

Both SDKs read the standard `OTEL_*` settings. Set `OTEL_SERVICE_NAME` to your
app's name, next to the settings above.

### Python

```bash
pip install 'obstack-py[fastapi] @ https://github.com/ZiGudist/obstack/releases/download/sdk-v0.1.0/obstack_py-0.1.0-py3-none-any.whl'
```

It needs Python 3.10 or newer, and imports as `obstack`.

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
npm install --allow-remote=root https://github.com/ZiGudist/obstack/releases/download/sdk-v0.1.0/obstack-0.1.0.tgz
```

It needs Node 20 or newer, and imports as `obstack`. Install both SDKs from these
addresses, not by their names.

npm 12 installs from an address only if you allow it, and `--allow-remote=root` does that for
this one command. Put `allow-remote=root` in your project's `.npmrc` too, or `npm ci` refuses it.

```ts
// telemetry.ts
import { init } from "obstack";
init();
```

```ts
import "./telemetry.js"; // first
import OpenAI from "openai";
import { traceAgent, traceTool } from "obstack";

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
- **A streamed chat completion has no token counts** unless you ask OpenAI for them.
  The Python and TypeScript pages of the docs say how.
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

- The core is under the [MIT licence](LICENSE). Self-hosting is free, for
  companies too.
- The SDKs and the sample apps are under Apache-2.0, so you can use them in a
  closed app.
- Any folder named `ee` is under a commercial licence. Today that is
  [`apps/web/src/ee`](apps/web/src/ee): the GitHub connection and the agent behind
  Horus, and company sign-in. The rest of the product works without it.

[LICENSING.md](LICENSING.md) has the details.
