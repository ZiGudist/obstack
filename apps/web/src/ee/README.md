# The paid part of the web app

Everything in this folder is under the [obstack Commercial Licence](../../../../ee/LICENSE),
not the MIT licence. You can read it and change it for development and testing. Using it in
production needs a paid subscription or a written agreement.

There are two parts, each in its own folder and off until you turn it on: `fixes/` for Horus, and
[`sso/` for company sign-in](#company-sign-in).

# Horus

## What is here

`fixes/` is the part of Horus that talks to the outside: it connects GitHub, and it runs the
agent that prepares a change. Everything else about Horus is in the open core: finding
problems, asking, the yes and the no, the record, and the checks on a change. The core works
without this folder's settings. It then opens requests with their evidence, and has no agent
to work on them.

**One thing, two names:** people read "Horus". The settings, the tables, the folders and
`/api/fixes` say "fixes", and the agent at the provider is called "obstack fixes". Do not change
those: servers, databases and the setup script look for them.

**Horus is off on every server unless `OBSTACK_FIXES` is `on`.** While it is off, no page or button
shows it, nothing looks for problems and nothing new is sent anywhere.

**To turn it off again,** set `OBSTACK_FIXES` to `off` and leave the other settings of step 3 in
place. Within five minutes obstack then stops every agent that is still at work, cancels its key
and deletes its run, and it goes on emptying old evidence on its date. It can only do that with the
settings that started the work, so remove those later. A server with none of these settings asks its
database nothing. Requests that wait for an answer and pull requests that are open stay as they
are, and go on when you turn it on again.

| File | What it does |
| --- | --- |
| `fixes/github.ts` | The GitHub App: connects an account, reads files, opens a draft pull request |
| `fixes/agent.ts` | Starts a run of the agent, reads how it goes, stops it and deletes it |
| `fixes/prompt.ts` | What the agent is told |
| `fixes/setup.ts` | Makes the agent at the provider. A person runs it |
| `fixes/index.ts` | What the rest of the app imports |

No file here merges, approves, closes or deletes anything on GitHub, or writes to the branch a
fix starts from. `fixes/github.test.ts` lists every request that can be sent.

## 1. Make the GitHub App

On GitHub, open Settings, Developer settings, GitHub Apps, New GitHub App. Do it in the
organization that runs obstack, not in a person's account.

| Setting | Value |
| --- | --- |
| Homepage URL | Your obstack address |
| Callback URL | `https://<your app>/api/fixes/connected` |
| Expire user authorization tokens | On |
| Request user authorization (OAuth) during installation | Off. With it on, GitHub does not let you enter a Setup URL |
| Enable Device Flow | Off |
| Setup URL | The same address: `https://<your app>/api/fixes/connected` |
| Redirect on update | On. Somebody who chooses other repositories then comes back to obstack too |
| Webhook, Active | Off. obstack asks GitHub, GitHub does not call obstack |
| Repository permissions | Metadata: read. Contents: read and write. Pull requests: read and write. Metadata is also what lets obstack ask whether the person who connected can still write to a repository |
| All other permissions | No access |
| Where can this GitHub App be installed? | "Any account" if your customers connect their own GitHub. "Only on this account" if you run obstack for yourself |

Leave Workflows at "No access". obstack refuses to change the files that decide what CI runs,
and without that permission GitHub refuses it as well.

Then make a client secret and a private key on the app's page.

`<your app>` is the address people open obstack at. When `BETTER_AUTH_URL` is set, obstack asks
GitHub to come back to that address, so it has to be the same one. GitHub refuses any other.

**What happens when an owner clicks "Connect GitHub":** GitHub asks who they are and sends them
back. obstack asks GitHub where this person sees the app, and they choose one of those accounts.
If the app is nowhere yet, they go on to GitHub's page for installing it, and come back
connected. obstack never trusts the installation that is named in an address: GitHub has to list
it for that person. Their key for GitHub is cancelled as soon as the list is read, and obstack
does not keep it. obstack looks at 20 accounts of one person at most. Any other one can be
connected through "Another account on GitHub".

The app can be installed on an organization or on a person's account. The person who connects
it must be able to write to every repository the app may use there. Otherwise somebody who can
read one repository could reach the others through obstack. obstack reads at most 1,000
repositories of an account to check this, and does not connect one with more.

The app keeps its access when that person loses theirs. So obstack remembers who connected, by
the number of their GitHub account, and asks GitHub about them again: when an owner says yes to a
repository, and before a pull request is opened. If GitHub says no, or does not answer, nothing
happens. Another owner who can write to the repository can then connect the same account again,
and obstack goes on in their name.

An owner who says yes chooses from a list of the repositories that this person can write to. That
takes one question to GitHub for each repository of an organization, so obstack asks about 200 at
most, the ones with the newest commits. Any other one cannot be chosen.

obstack can only see the repositories that are chosen when the app is installed. Choosing a
few is better than "All repositories".

## 2. Make the agent

The agent runs on Claude Managed Agents, in a machine that the provider makes for each run and
throws away. From `apps/web`:

```sh
# Shows what would be sent. Needs no key.
npx tsx --conditions react-server src/ee/fixes/setup.ts --dry-run

# Makes the agent and its environment, and prints their ids.
OBSTACK_FIX_API_KEY=... npx tsx --conditions react-server src/ee/fixes/setup.ts
```

Run it again after a change to `fixes/setup.ts` or `fixes/prompt.ts`: it brings the same two up
to date and makes no second pair. The key must belong to the same workspace as the one the app
uses.

Make a workspace of its own for it at the provider, and set a monthly spending limit there. Do not
use the default workspace: the provider says that a limit on that one may not count or stop what
hosted agents use.

## 3. Set the environment variables

| Variable | What it is |
| --- | --- |
| `OBSTACK_FIXES` | `on`. Anything else, or nothing, leaves the whole feature off |
| `OBSTACK_GITHUB_APP_ID` | "App ID" on the app's page |
| `OBSTACK_GITHUB_APP_SLUG` | The app's name in its address: `github.com/apps/<slug>` |
| `OBSTACK_GITHUB_APP_CLIENT_ID` | "Client ID" on the app's page |
| `OBSTACK_GITHUB_APP_CLIENT_SECRET` | The client secret |
| `OBSTACK_GITHUB_APP_PRIVATE_KEY` | The whole `.pem` file. On one line, write its line ends as `\n` |
| `OBSTACK_FIX_API_KEY` | A key of the agent's own workspace at the provider, see step 2. Only Horus uses it. Where it is empty, Horus uses `ANTHROPIC_API_KEY` |
| `OBSTACK_FIX_AGENT_ID` | From the set-up script |
| `OBSTACK_FIX_ENVIRONMENT_ID` | From the set-up script |

Tickets in Linear need two more settings, Horus in Slack needs three, and neither needs anything
from this folder. The [page about Horus](https://obstack.dev/docs/horus#run-it-yourself) says which.

GitHub needs all of its five, and the agent all of its three. With one missing, obstack says
that this server has no agent. The private key, the client secret and the API key are secrets.

**To replace one of them,** or when somebody may have seen it: make a new one beside the old one
(GitHub and the provider both take several at a time), change the setting, restart obstack, and
then delete the old one there. It works until you delete it.

The agent always uses the provider's own address. It does not use `OBSTACK_EXPLAIN_API_KEY` or
`OBSTACK_EXPLAIN_BASE_URL`, because those can belong to another company.

Explain and the assistant never use `OBSTACK_FIX_API_KEY`, so a server with only that key has
neither.

**How many runs a workspace gets:** as many as it likes where plans are off
(`OBSTACK_BILLING_MODE=off`). Everywhere else none, until somebody gives it a number for each
calendar month in the database:

```sql
INSERT INTO fix_allowances (workspace_id, monthly) VALUES ('<workspace>', <number>)
ON CONFLICT (workspace_id) DO UPDATE SET monthly = EXCLUDED.monthly;
```

## What a run costs

You pay the provider for the tokens and $0.08 for each hour the agent runs. We expect most runs
to cost between $1 and $3. **That is an estimate from list prices, not a measurement.** So far
there are three measured runs, all on one very small repository: $0.13, $0.10, and $0.05 for one
that was stopped early. A larger repository gives the agent more to read, so do not plan with
those.

Each run has a limit of $5, which the provider keeps itself. It looks between two requests to
the model, so a run can end a little above the limit.

## What leaves the server

**To the provider of the agent (Anthropic):**

- the evidence of the request: the problem's title, service and environment, parts of the runs
  and log lines around it, and the changes before it. Known kinds of secrets are masked first.
  Prompts and answers of traced model calls are not in it
- a key that reads the one repository the owner chose, for an hour at most. The provider clones
  the repository with it. obstack cancels the key when the run is over
- through that key, the code of the repository

**What the provider keeps:**

- the run with everything in it: the evidence, what the agent read and what it did. The provider
  keeps this until it is deleted, and obstack deletes it when the run is over. By the provider's
  documentation, that removes the run's record, its events and its machine, and the copy of the
  code in that machine goes with it
- a cached copy of the repository. The provider says that it caches repositories, so that the next
  run starts faster. It does not say for how long, or that deleting a run empties the cache. So do
  not promise anybody that the code is gone after a run
- what goes to and from the model, for up to 30 days with the model the agent uses, and for up to
  2 years if its checks for misuse flag it. The provider stores data in the USA

Hosted agents are not covered by the provider's zero data retention or HIPAA agreements.

When the provider does not say whether a run started, obstack looks for it later by the number of
the request, and does not start a second one before it knows.

**To GitHub:** the change, the title and the text of the pull request, and nothing before an
owner clicks "Open pull request".

**What obstack asks GitHub before the yes:** which repositories an owner can choose from. For that
it makes a key that can read names and settings of repositories and no code, and cancels it as soon
as the list is read. The key that reads code is made after the yes.

**What the agent's machine can reach:** the package registries listed in `fixes/setup.ts`, and
nothing else. It has no web search and no other tools. Some registries also accept uploads, so
code that runs in the machine could in theory publish what it can read there. The agent is told
to keep install scripts off, and the provider checks each command before it runs. That makes it
hard, not impossible.

**Files the agent treats as instructions:** the provider loads `CLAUDE.md`, `AGENTS.md` and
`.claude/skills` from the repository, and has no setting to turn that off. Whoever can write
those files can influence the agent. It still has only the read key, and a person still reads
the change.

# Company sign-in

`sso/` signs people in through their company's own provider, with OpenID Connect. The page for
the people who use it, with what to enter at each provider, is
[Company sign-in](https://obstack.dev/docs/single-sign-on). Removing a member is in the open core.

| File | What it does |
| --- | --- |
| `sso/plugin.ts` | Turns on the parts of `@better-auth/sso` that are used, and no others |
| `sso/discovery.ts` | Reads what a provider says about itself. Only public https addresses are asked |
| `sso/save.ts` | Keeps what an owner entered |
| `sso/config.ts` | Encrypts the client secret before it is stored |
| `sso/resolve.ts` | Decides who gets in, and into which account |
| `sso/sign-in.ts` | The way to a provider and back |
| `sso/index.ts` | What the rest of the app imports |

The rules that hold for everybody, such as who may use an address of a proved domain, are in the
core: `server/sso/`. The core works without this folder's setting, and then reads none of its
tables.

## Turn it on

| Variable | What it is |
| --- | --- |
| `OBSTACK_SSO` | `on`. Anything else, or nothing, leaves the whole feature off |
| `BETTER_AUTH_URL` | The address people open obstack at. Providers send people back to it, so company sign-in needs it |
| `BETTER_AUTH_SECRET` | You have it already. The client secrets are encrypted with it. If it changes, every owner has to enter theirs again |

**Which organizations have it:** all of them where plans are off (`OBSTACK_BILLING_MODE=off`).
Everywhere else none, until somebody adds one in the database:

```sql
INSERT INTO sso_allowances (org_id) VALUES ('<organization>') ON CONFLICT DO NOTHING;
```

## Turn it off again

**Before you do either of these, tell the company.** People who came in with their company have no
password, and nobody can give them one.

- `OBSTACK_SSO=off` turns it off for the whole server. What owners entered stays, and works again
  when you turn it on.
- Deleting the row in `sso_allowances` turns it off for one organization.

Whoever is signed in through a company then stays in for the rest of their 24 hours.

## What leaves the server

- **To the company's provider:** the client id and secret, and the email address that somebody
  typed on the sign-in page. obstack asks for `openid`, `email` and `profile`, keeps no token and
  asks nothing later.
- **To the DNS:** the question for the TXT record of the domain, about once a day while people
  sign in.

## Before you update `@better-auth/sso`

It is held at one exact version. Read what changed, and run `sso/sso.integration.test.ts` with a
database. It has one test or more for each rule, against the installed version. `server/auth.test.ts`
lists every address that the plugin adds: only the way back from a provider is open.
