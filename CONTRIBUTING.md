# Contributing to obstack

Thank you for helping. This page takes you from a fresh clone to a pull request.

> **Right now we can't merge pull requests from outside.** They need a
> [contributor agreement](#the-contributor-agreement), and ours is still a draft.
> Bug reports, questions and ideas are welcome today. You can open a pull request
> to show an idea, but please expect it to wait.

- **A small fix** (a typo, a clear bug, a missing test): open a pull request.
- **Anything bigger** (a feature, a new dependency, a change to the database or
  to what the SDKs send): open an issue first, so we agree on the idea before
  you spend time on it.
- **A security problem**: follow [SECURITY.md](SECURITY.md) instead.

Before your first pull request, please read
[why there is a contributor agreement](#the-contributor-agreement).

## Set up

You need:

- **Node.js 24**, the version the checks use, for the web app and the
  TypeScript SDK.
- **Docker**, if you want to run it with real data or [run the checks](#the-checks).
- **Go 1.26.12**, only for `services/ingest`. If you don't have Go,
  [Docker is enough](#the-ingest-service-go).
- **Python 3.10 or newer**, only for the Python SDK. The checks use 3.14.

```bash
git clone https://github.com/ZiGudist/obstack.git
cd obstack
npm install
npm run dev
```

Open <http://localhost:3000/app>. This is sample mode: every page works with
made-up data from `apps/web/src/mock/`, with no database and no account. It is
enough for most work on the web app.

### Run it with real data

Start the databases and the ingest service. Ingest creates the tables.

```bash
docker compose -f deploy/compose/docker-compose.yml up -d --wait --wait-timeout 120 clickhouse ingest
```

Then put this in `apps/web/.env.local`. Next.js reads that folder, so a
`.env.local` in the root of the repository is ignored.

```bash
OBSTACK_DATA_MODE=live
CLICKHOUSE_URL=http://127.0.0.1:8123
CLICKHOUSE_USER=obstack_web
CLICKHOUSE_PASSWORD=obstack_web_dev
OBSTACK_POSTGRES_DSN=postgres://obstack:obstack_postgres_dev@127.0.0.1:5432/obstack
BETTER_AUTH_SECRET=any-long-random-text-for-your-own-machine
BETTER_AUTH_URL=http://localhost:3000
```

Run `npm run dev`, sign up at <http://localhost:3000/signup> and issue a key in
**Settings → API keys**. Send telemetry to `http://localhost:4318` with that
key. The apps in [`demo`](demo) are ready-made senders: where their instructions
say `ok_dev_local`, use your own key, or the traces go to a workspace you can't
see. Remove `.env.local` to go back to sample mode.

These passwords are public and only for your own computer. To stop everything
**and delete its data**:

```bash
docker compose -f deploy/compose/docker-compose.yml down -v
```

These parts use the ports 4317, 4318, 5432, 8080, 8123 and 9000, and the web app
uses 3000. If something doesn't start, check that nothing else has its port.

## How the parts fit together

1. An app sends OpenTelemetry data, with one of our SDKs or its own setup.
2. **`services/ingest`** checks the API key, gives each span a layer (`api`,
   `agent`, `tool`, `llm`, or `other`), works out the cost of LLM calls, and
   stores the rows.
3. **`apps/web`** reads those rows and draws the pages.

Accounts, keys and settings are always in Postgres. Telemetry is in ClickHouse
by default, or in Postgres when `OBSTACK_TELEMETRY_STORE=postgres`. Code that
reads or writes telemetry has to work with both.

## Test your change

Run the tests for the part you changed. All commands start from the root of the
repository.

### The web app

```bash
npm run typecheck
(cd apps/web && npx eslint src --max-warnings 0)
npm test
```

Without databases, the tests that need one are skipped, and so are the checks on
finished pages, which need a build. That is fine while you work. To run them all,
the way the `web` check does:

```bash
docker compose -f deploy/compose/docker-compose.yml up -d --wait --wait-timeout 120 clickhouse ingest
npm run build
CLICKHOUSE_URL=http://127.0.0.1:8123 \
CLICKHOUSE_USER=obstack_web \
CLICKHOUSE_PASSWORD=obstack_web_dev \
OBSTACK_TEST_POSTGRES_DSN=postgres://obstack:obstack_postgres_dev@127.0.0.1:5432/obstack \
  npm test
```

Build first: some tests read the built pages.

To run one test file:

```bash
cd apps/web
npx tsx --conditions react-server --test src/lib/format.test.ts
```

### The ingest service (Go)

With Go installed:

```bash
cd services/ingest
gofmt -l .        # prints the files that need formatting; no output is good
go vet ./...
go test ./...
```

Without Go, the same three in Docker:

```bash
docker run --rm -v "$PWD:/repo" -w /repo/services/ingest golang:1.26.12-alpine \
  sh -c 'gofmt -l . && go vet ./... && go test ./...'
```

If `gofmt` prints file names at the top, those files still need formatting.

Mount the whole repository, not only `services/ingest`: some tests check that the
Go code agrees with the web app and the SDKs. Each run downloads the
dependencies again; add `-v obstack-gomod:/go/pkg/mod` to keep them.

Tests that need a database are skipped when there is none. To include them, start
the databases and use an installed Go:

```bash
docker compose -f deploy/compose/docker-compose.yml up -d --wait --wait-timeout 120 clickhouse postgres
cd services/ingest
OBSTACK_TEST_CLICKHOUSE_DSN=clickhouse://obstack_ingest:obstack_ingest_dev@127.0.0.1:9000/obstack \
OBSTACK_TEST_CLICKHOUSE_READONLY_DSN=clickhouse://obstack_web:obstack_web_dev@127.0.0.1:9000/obstack \
OBSTACK_TEST_POSTGRES_DSN=postgres://obstack:obstack_postgres_dev@127.0.0.1:5432/obstack \
  go test -count=1 ./...
```

The `go` check runs these too, and needs no installed Go:
`npm run check -- go`.

### The TypeScript SDK

```bash
npm test --workspace packages/obstack-js
npm run typecheck --workspace packages/obstack-js
npm run build --workspace packages/obstack-js
```

### The Python SDK

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install -e './packages/obstack-py[fastapi]' -r ./packages/obstack-py/requirements-dev.txt
pytest packages/obstack-py
```

Both SDK suites call the real OpenAI and Anthropic libraries against a fake
server on your machine. You don't need an API key.

### The whole path

These are slower and need Docker. Run one when your change crosses parts. The
[`sdk-e2e` and `e2e` checks](#the-checks) run them too, without touching your own
databases.

| Command | What it proves |
| --- | --- |
| `bash deploy/compose/smoke.sh` | A trace from the demo app is stored and read back whole |
| `bash deploy/compose/sdk-evidence.sh` | Each SDK sample app produces a complete trace. **It deletes the local databases first** |
| `node deploy/compose/e2e-drive.mjs` | Two new users sign up in a real browser and can't see each other's data. Needs Chrome, and `smoke.sh` first |

## The checks

GitHub Actions is switched off for this repository, so nothing runs when you open
a pull request. You run the checks on your own computer before you push, and a
maintainer runs them again before a merge.

```bash
npm run check:quick        # before every push
npm run check              # everything, before you ask for a review
npm run check -- go web    # only these
```

Commit first. The checks look at a clean copy of your last commit, so a file you
forgot to commit fails here and not for the next person.

You need Docker, Node.js and `npm install`. For the full set, give Docker at least
6 GB of memory and have 30 GB of free disk.

| | First time | After that |
| --- | --- | --- |
| `npm run check:quick` | 6 minutes | under 2 minutes |
| `npm run check` | 19 minutes | 8 to 13 minutes |

These times are from an Apple laptop with 15 cores and 12 GB of memory for
Docker. With less memory, fewer checks run side by side and it takes longer. The
first full run downloads about 5 GB and builds the box that the checks run in.

At the end you get a table, and the command fails if any check failed. The full
output of each check is in `.checks/`.

| Check | What it does |
| --- | --- |
| `web` | Builds the web app and runs all its tests with ClickHouse, then the telemetry tests again on Postgres. Also tests the build for the hosted website and the AWS CloudWatch forwarder |
| `lint` | Runs ESLint on the web app. One warning is enough to fail |
| `go` | Formatting, `go vet` and all the Go tests with real databases, then the telemetry tests again on Postgres |
| `sdk-js` | Tests and builds the TypeScript SDK |
| `sdk-py` | Tests the Python SDK |
| `sdk-e2e` | Runs `sdk-evidence.sh` |
| `e2e` | Runs `smoke.sh` and `e2e-drive.mjs` |
| `images` | Builds the Docker images, checks that they refuse to start with the wrong settings, and starts the whole stack |
| `kind` | Runs the demo app in a small Kubernetes cluster and checks that it stays up when telemetry can't be delivered |
| `stack` | Installs the Helm chart in a small Kubernetes cluster and follows a trace through it |

The quick set is `lint`, `sdk-js`, and the parts of `go`, `web` and `sdk-py` that
are fast and need no database: formatting, `go vet`, types and unit tests.

In `web` and `go`, a **skipped test fails the check**, because a skipped test
looks like a passed one. If your test needs something, make sure the check has
it.

**On a Mac with an Apple chip**, the images are built for ARM. The images we
publish are for amd64, so a pass on such a Mac doesn't prove those.

### Run the quick set before every push

```bash
npm run check:hook             # turn it on, for this clone
npm run check:hook -- --off    # turn it off
git push --no-verify           # skip it once
```

### How it works

The files in `.github/workflows` are still the only definition of every check.
`npm run check` reads the steps from them and runs each check in a box of its
own: a throwaway Linux container with the tools of a GitHub runner and its own
Docker. So a check can't meet the ports, containers or databases on your
computer. If a workflow uses something the reader doesn't know, it stops with an
error and skips nothing. The code is in [`scripts/checks`](scripts/checks).

- **One run at a time.** Runs on one computer take turns, also when they start
  from different folders. A run that waits says which one it waits for, so
  `git push` with the hook may wait for a full run first. Ctrl-C stops waiting.
- **Memory.** Checks run side by side in up to 80% of Docker's memory. Change
  that with `npm run check -- --memory 6`, in GB. A low number runs them one
  after the other.
- **Disk.** Downloads and image layers are kept for the next run. That is 17 GB
  after the first run, and up to about 20 GB later. A run needs about 9 GB more
  while it is going. `npm run check:clean` removes everything the checks have made.
- **Another commit.** `npm run check -- --rev my-branch` checks that commit, and
  leaves your files alone.

<details>
<summary>Run the steps of a slower check by hand</summary>

The telemetry tests on Postgres, after the databases and ingest are up as in
[the web app](#the-web-app):

```bash
docker compose -f deploy/compose/docker-compose.yml run --rm --no-deps \
  -e OBSTACK_TELEMETRY_STORE=postgres ingest pg-migrate
cd apps/web
OBSTACK_TEST_TELEMETRY_STORE=postgres \
OBSTACK_TEST_POSTGRES_DSN=postgres://obstack:obstack_postgres_dev@127.0.0.1:5432/obstack \
  npx tsx --conditions react-server --test \
  $(grep -rl '@/server/testing/telemetry' src --include='*.test.ts' --include='*.test.tsx')
```

`images`, in short. A web image is built for live or for sample data
(`OBSTACK_DATA_MODE`) and refuses to start in the other mode:

```bash
docker build -t obstack-web:live -f apps/web/Dockerfile --build-arg OBSTACK_DATA_MODE=live .
docker build -t obstack-web:mock -f apps/web/Dockerfile --build-arg OBSTACK_DATA_MODE=mock .
docker build -t obstack-ingest:ci services/ingest
docker run --rm -e OBSTACK_DATA_MODE=live -e BETTER_AUTH_SECRET=probe obstack-web:mock   # must refuse
```

`kind`, with `kind` and `kubectl` installed:

```bash
docker build -t demo-agent:local demo/agent-app
kind create cluster --name kind-proof
kind load docker-image demo-agent:local --name kind-proof
sed 's#IMAGE_PLACEHOLDER#demo-agent:local#' .github/ci/kind-proof-workload.yaml | kubectl apply -f -
kubectl wait --for=condition=Ready pod/kind-proof-workload --timeout=120s
kind delete cluster --name kind-proof
```

`stack`, with `helm` as well:

```bash
kind create cluster --name obstack-stack
bash deploy/helm/obstack/acceptance.sh
kind delete cluster --name obstack-stack
```

</details>

### For maintainers

Run the checks on the pull request merged into `master`, which is the commit
GitHub makes for it:

```bash
git fetch origin pull/123/merge
git rev-parse FETCH_HEAD
git diff FETCH_HEAD^1 FETCH_HEAD
npm run check -- --rev FETCH_HEAD
npm run check:clean
```

If the pull request has conflicts with `master`, that commit is old or missing, so
ask for those to be solved first.

**Read an outside change before you run its checks.** They run its code. The
boxes of the checks that use Docker are privileged containers, and code in a
privileged container can get out of it and reach your computer.

- Read what you run: the difference above, of that one commit. A later fetch can bring
  another. Look first at `scripts/`, the `Dockerfile`s and compose files, every
  `package.json` and lock file, `go.mod` and `go.sum`, `pyproject.toml`, and at tests,
  which are code too.
- Run `npm run check:clean` afterwards. All boxes share one store for downloaded
  packages, builds and images, and what a change leaves there would run again in the
  checks of your own work.
- Don't check the branch out if `npm run check:hook` is on in that clone. The hook
  runs the script of the branch that is checked out, on your computer and in no box.

## How we write code

The best guide is the file next to the one you are changing. What to know first:

**Everywhere**

- Keep a change to one topic. Leave unrelated clean-up for another pull request.
- Put the test beside the code: `format.ts` and `format.test.ts`. A bug fix comes
  with a test that fails without it.
- Comments say *why*, not what. Older comments carry short codes such as `D122`,
  or name commits and pull requests from before the repository was public. You
  can ignore them, and please don't add new ones.
- Be honest on screen. A missing value is shown as missing, never as zero, and
  sample data is marked as sample data.
- Write documentation in short, plain sentences.

**The web app**

- This is Next.js 16.5, which differs from older versions. Its own guides are in
  `node_modules/next/dist/docs/` after `npm install`; read the one you need.
- Server-only code is in `src/server`, helpers for both sides in `src/lib`, and
  components in `src/components`.
- Every read of telemetry names the workspace it is for. Go through
  `forWorkspace` in `src/server/clickhouse.ts`, which refuses to run without one.
- Tests use Node's own runner (`node:test`). There is no browser-like test setup
  for components. A test that needs a database is named `*.integration.test.ts`.
- Documentation pages are in `src/content/docs`. Read
  [the rules there](apps/web/src/content/docs/README.md) first; tests check them.

**The ingest service**

- Migrations are numbered SQL files in `migrations` (ClickHouse), `pgmigrations`
  (Postgres) and `telemetrymigrations` (telemetry in Postgres). Always add a new
  file. A database remembers which files it has run by name, so a change to an
  old file never reaches an existing installation.
- Model prices are in `pricing/prices.json`. When you change a price, move the
  `as_of` date too, and link the provider's price page in your pull request.

**The SDKs**

- They must never break the app they are in. If something goes wrong, they warn
  and let the app carry on.
- They use only the standard `OTEL_*` settings. We don't add our own.
- The names of the attributes they send are in one file in each SDK
  (`attributes.ts`, `attributes.py`). Ingest reads the same names, so change both
  sides together.
- Say a library is supported only when a test uses the real library.

## Propose a change

1. Fork the repository and make a branch from `master`.
2. Make the change and run the tests for that part.
3. Write a commit message with the area, a colon and what changes, then the
   reason in the body if it isn't obvious.

   ```
   Web app: show token counts above a million as M
   ```

4. Run [`npm run check`](#the-checks), and put the table it prints in your pull
   request. If you can't run it, say so.
5. Open the pull request against `master` and fill in the template. For a change
   you can see, add a screenshot.

Work in progress is welcome: open it as a draft.

You may use AI tools. You are responsible for what you submit, so read it,
understand it and test it first.

## What review looks like

A maintainer reads every pull request, then runs [the checks](#the-checks) on it.
They look at:

- whether it solves the problem, and whether there is a simpler way;
- whether a test would catch it breaking again;
- whether one workspace could ever see another's data;
- whether it works with telemetry in both ClickHouse and Postgres, if it touches
  telemetry;
- whether the documentation is still true.

Expect questions and requests for changes. They are about the code, not about
you, and you can disagree. The maintainer decides, and will tell you why when the
answer is no.

obstack is a small project, so we don't promise how fast you'll hear back. If it
has gone quiet, a polite reminder on the pull request is fine.

## The contributor agreement

Before we merge a contribution, its author has to agree to [CLA.md](CLA.md). That
text is a draft until a lawyer has checked it, so for now we merge nothing from
outside. Here is why we need it, plainly.

obstack is open core. Most of it is open source under the MIT licence, and the owner,
Ziad, also sells a commercial version, which is meant to pay for the work. Your
contribution belongs to you, so without your permission he couldn't include it in
the version he sells. The agreement gives that permission.

What it means for you:

- **You keep the copyright** in your work, and you can use it anywhere else.
- **Your contribution is published** under the open-source licence of the folder
  you put it in: MIT for the core, Apache-2.0 for the SDKs and sample apps.
- **The owner may also sell it** under other terms, as part of obstack. You aren't
  paid for that.

If you aren't comfortable with this, that is a fair choice. You can still report
bugs, suggest ideas, and change your own copy under its licence.

Once the agreement is final, we'll ask you to agree in your pull request. If your
employer may own what you write, ask them first. This is a summary; [CLA.md](CLA.md) is what
counts, and [LICENSING.md](LICENSING.md) says which licence covers which folder.

## Be kind

Everyone who takes part follows the [code of conduct](CODE_OF_CONDUCT.md).
