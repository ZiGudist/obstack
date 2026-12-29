# obstack on Vercel, with no server

| part | runs on | public name |
|---|---|---|
| web app and website | two Vercel projects, root `apps/web` | `app.obstack.dev`, `obstack.dev` |
| ingest | a third Vercel project, root `services/ingest` | `ingest.obstack.dev` |
| everything stored: accounts, keys, usage, traces, logs, metrics | Neon Postgres | none of ours |

Ingest runs here with `OBSTACK_INGEST_MODE=serverless`. In that mode it stores
rows and usage counts before it answers, and its background loops are routes that
Vercel's scheduler calls. `OBSTACK_TELEMETRY_STORE=postgres` keeps the telemetry
in the same Postgres as the accounts, so there is no ClickHouse to pay for.
Everywhere else both variables are unset and nothing changes. To run ClickHouse
and ingest on a server instead, use `deploy/server`; do not run both against the
same databases.

Ours ran this way from 23 to 29 December 2026. Before that it was rehearsed
on one machine, with the real ingest program and Postgres 17 behind PgBouncer.

Postgres is the choice for a start: it is measured to a million spans, and its
size below is per million. For much more than that, or for searches over weeks of
data, use [ClickHouse Cloud](#optional-clickhouse-cloud).

## What you need

- Vercel **Pro**. Hobby allows a scheduled job once a day at most and refuses to
  deploy the app and the ingest. The website alone needs no jobs and deploys on Hobby.
- A Neon project with Postgres 17 in **AWS Frankfurt (eu-central-1)**, next to
  Vercel's `fra1`, and its **two** connection strings for the same database: the
  direct one for migrations, and the pooled one (its host contains `-pooler`) for
  everything that runs on Vercel. No extension has to be installed.
- Docker on your computer, for the migrations.

## Go live

Keep the order. Ingest must not be reachable before step 3 is done.

**1. Neon.** In the compute settings, set autoscaling from **0.25 to 2 CU**. The
pages were measured on one CU, and so was a workspace with the 25,000 active metric
series of Pro. The 50,000 of Scale need two. The limit also caps what a busy day can
cost.

The compute runs day and night: the scheduled jobs ask Postgres for due alert
rules every minute, even when there are none, so Neon never suspends it. At 0.25
CU that is about 183 CU-hours a month, more than the 100 of Neon's Free plan (its
pricing page, December 2026), so this needs a paid plan. Check the storage too: a
million spans and a million log lines take about 1.7 GB, metrics come on top, and
rows stay for as many days as the workspace's plan keeps them. Of a metric that is a
value for each quarter of an hour. Its minutes stay for 7 days on every plan, or fewer
where the plan has fewer.

**2. Migrations.** Nothing on Vercel applies them. Put these names, with their
values, in a file outside the repo that only you can read, here
`~/.config/obstack/migrate.env`:

| name | value |
|---|---|
| `OBSTACK_POSTGRES_DSN` | Neon's **direct** string, never the pooled one |
| `OBSTACK_TELEMETRY_STORE` | `postgres` |

Write the values without quotes: Docker would keep them.

```bash
chmod 600 ~/.config/obstack/migrate.env
docker build -t obstack-ingest services/ingest
docker run --rm --env-file ~/.config/obstack/migrate.env obstack-ingest pg-migrate
```

It logs two sets, `postgres` and `postgres telemetry`. If the second is missing,
`OBSTACK_TELEMETRY_STORE` did not reach it.

Then lower the series limit of the free plan, once. On a site that is live already,
do it after ingest and the web app of the same release are out:

```bash
docker run --rm --env-file ~/.config/obstack/migrate.env postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325 sh -c \
  'psql "$OBSTACK_POSTGRES_DSN" -c "UPDATE plans SET series_limit = 3000 WHERE id = '"'free'"' RETURNING id, series_limit"'
```

It must print `free | 3000`, and is in force within a minute, without a restart.
Metrics have no monthly quota, so this number is all that bounds what a free workspace
stores: 25,000 series with a point a minute are about 68 GB in its 7 days, and what the
charts of longer times read adds about 10 GB. No migration sets it, because an install
of your own can have a `free` plan as well and keeps 25,000. The website says 3,000, and
a test reads the number from here.

**3. Revoke the public key.** The migrations create an API key, `ok_dev_local`,
that is printed in this repo.

```bash
docker run --rm --env-file ~/.config/obstack/migrate.env postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325 sh -c \
  'psql "$OBSTACK_POSTGRES_DSN" -c "UPDATE api_keys SET revoked_at = coalesce(revoked_at, now()) WHERE id = '"'key_dev_local'"' RETURNING id, revoked_at"'
```

It must print one row with a date. If it does not, stop here.

**4. The ingest project.** Create a Vercel project from this repo with root
directory `services/ingest`. `vercel.json` there sets the container preset and the
schedules. It names the region too, but Vercel ignored that for this container
project and ran it in Washington: **set the function region to Frankfurt (`fra1`)
in the project's settings yourself.** Far from the database every export is slow.
Step 7 checks it. Add these to **Production** only, then deploy:

| name | value |
|---|---|
| `OBSTACK_INGEST_MODE` | `serverless` |
| `OBSTACK_TELEMETRY_STORE` | `postgres` |
| `PORT` | `8080`. Vercel's default is 80, and this image does not run as root |
| `OBSTACK_POSTGRES_DSN` | Neon's **pooled** string |
| `CRON_SECRET` | new and random, 16 characters or more. Vercel sends it to the scheduled routes |
| `OBSTACK_APP_URL` | `https://app.obstack.dev`, for the link in an alert's message. Without it the message has none |
| `OBSTACK_VERCEL_DRAIN_SECRET` | optional: the signature secret of a Vercel log drain |

Check that the function's maximum duration is 300 seconds, the default. The
retention job and the one that fills the metrics' history may use 270.

Ingest makes a table for each day of metrics and drops it when it is over. So the user
in its string must own the tables: take the one that ran the migrations.

**5. The web app project.** Copy [`web.vercel.json`](web.vercel.json) to
`apps/web/vercel.json` in the code that you deploy: it holds the app's two scheduled jobs. The
website is built from the same folder and has none. Then set, next to what is already there:

| name | value |
|---|---|
| `OBSTACK_DATA_MODE` | `live` |
| `OBSTACK_TELEMETRY_STORE` | `postgres`, the same as ingest. Without it the app stops at boot and asks for `CLICKHOUSE_URL` |
| `OBSTACK_POSTGRES_DSN` | Neon's **pooled** string |
| `BETTER_AUTH_SECRET` | new and random: `openssl rand -base64 32`. It signs the sessions, so changing it signs everybody out |
| `BETTER_AUTH_URL`, `OBSTACK_APP_URL` | both `https://app.obstack.dev` |
| `OBSTACK_BILLING_MODE` | `polar`. Never `fake` or `polar-sandbox` in production |
| `POLAR_ACCESS_TOKEN`, `POLAR_WEBHOOK_SECRET` | from Polar, see **Payment** below |
| `POLAR_PRODUCT_PRO`, `POLAR_PRODUCT_SCALE` | the ids of the two plans' monthly products in Polar. They are not secret |
| `POLAR_PRODUCT_PRO_YEARLY`, `POLAR_PRODUCT_SCALE_YEARLY` | the same for the products that are paid by the year. Without one, its plan is sold by the month only. The four ids are all different |
| `CRON_SECRET` | another new value, for the jobs that report usage, check the plans and look for problems to fix |
| `OBSTACK_PUBLIC_OTLP_HTTP_ENDPOINT` | `https://ingest.obstack.dev` |
| `OBSTACK_PUBLIC_MCP_ENDPOINT` | `https://app.obstack.dev/mcp`, with the `/mcp`. Without it the app tells people to connect to `http://localhost:3000/mcp` |

Leave `OBSTACK_PUBLIC_OTLP_GRPC_ENDPOINT` unset: there is no gRPC here, and the
quickstart then shows HTTP only. The website project needs only
`OBSTACK_DATA_MODE=mock`, and `OBSTACK_APP_ORIGIN` where people can sign in to an app of yours. Redeploy after any change.

**The AI model.** Everything it is asked goes to its provider: prompts, answers, steps and
log lines. So say first whose, and only then add the key:

| name | value |
|---|---|
| `OBSTACK_AI_WORKSPACES` | the ids of the only workspaces that get the model, separated by commas |
| `OBSTACK_EXPLAIN_API_KEY` | a key from the Anthropic console, in a workspace of its own with a spending limit. Not `ANTHROPIC_API_KEY`: Horus uses that one too when it has no key of its own |
| `OBSTACK_EXPLAIN_MODE` | leave it unset. `anthropic` connects the model for **every** workspace, unless there is a list |
| `OBSTACK_FIXES`, and the rest for Horus | see [`apps/web/src/ee/README.md`](../../apps/web/src/ee/README.md) |
| `OBSTACK_SLACK_WORKSPACES` | the ids of the only workspaces that may connect Horus to Slack. Unset means all of them, and empty means none |

Before a customer's workspace gets the model, the privacy page has to say so.

**Payment.** Until the token and the webhook secret are there, the app shows no Upgrade
button and says that the plans aren't open for payment yet. A plan whose product isn't
set has no button either, and closes no other plan. Set them, redeploy, and the buttons
appear. In [Polar](https://polar.sh), in the organisation's own dashboard:

1. Two products for each paid plan, each with one fixed price: one recurring every month,
   for what `plans` says that plan costs, and one recurring every year, for ten times
   that. The app and the website work out the yearly price themselves, and what is charged
   is Polar's, so look at both. The product of a live subscription decides the plan, so a
   workspace that pays for any other product gets none: its plan stays as it is and the
   log says so.

   All of them need the visibility `public`, because the customer's page offers no others
   to change to.

   In the organisation's settings, one subscription per customer (no multiple
   subscriptions), and customers may change their plan themselves. That is how a workspace
   goes from Pro to Scale and back, and between monthly and yearly: the app sends the owner
   to that page and never opens a second checkout. Under **Proration** choose "Prorate &
   charge now". With "on next invoice", somebody who goes from yearly Pro to yearly Scale
   would have Scale at once, and would pay the difference up to a year later. The website,
   the docs and `/terms` say how a change is paid, so change these settings and those pages
   together.
2. An organisation access token with these scopes and no others:

   | scope | what for |
   |---|---|
   | `checkouts:write` | open a checkout and read it back |
   | `subscriptions:read` | which plan a workspace is on, and the plan check |
   | `customer_sessions:write` | **Manage subscription** in the settings |
   | `events:write` | the usage report |

   Creating the webhook below through Polar's API needs `webhooks:write` as well. The
   app never uses it: take it off the token afterwards.
3. A webhook endpoint:

   | setting | value |
   |---|---|
   | URL | `https://app.obstack.dev/api/billing/webhook` |
   | API version | `2026-10`, the one the code speaks |
   | format | `raw` |
   | events | `checkout.updated`, `subscription.created`, `subscription.updated`, `subscription.active`, `subscription.uncanceled`, `subscription.canceled`, `subscription.revoked` |

   Polar shows its secret once, when the endpoint is made or its secret is reset. A
   reset stops the old secret at once, so set the new one and redeploy straight away.

Polar's SDK needs Node 24 or newer: check the project's Node.js version. Polar removes
API version `2026-10` in April 2027. Before then, change the import in
`apps/web/src/server/billing/polar.ts` and the endpoint's API version together.

Webhooks can stop: Polar switches an endpoint off after ten failures in a row. So the
job that reports usage also compares every plan with Polar's list of live subscriptions,
at minute 0 and minute 30 of each hour, and puts right what differs. While nothing
differs that is one request to Polar per hundred subscriptions, and no line in the log.
It finds a change between Pro and Scale too. It takes a paid plan away only when Polar
says that the very subscription has ended. So a wrong
or expired token changes nobody's plan, and neither does an outage. A plan that you gave by
hand, without a subscription, is left alone. `should be cancelled` in the log means that a
company with limits of its own still pays for the plan it had before.

A refund does not end a subscription. To take the plan away with it, cancel the subscription
in Polar as well, immediately and not at the end of the period.

To prove to Google Search Console that the website is yours, choose its **HTML tag**
method and set `OBSTACK_GOOGLE_SITE_VERIFICATION` on the website project, in
**Production** only, to the value of the tag's `content`. Redeploy, then press
**Verify** there. Keep the setting: without the tag Google takes the access away.

To count visits, open the website project's **Analytics** page, press **Enable**
and redeploy. It is billed per event. Only the website's production build loads the
script: the web app, previews and self-hosted copies never do.

The website also counts six events, which need the Pro plan: a sign-up link clicked,
setup copied, a section of the landing page reached, a question asked in the demo, a
GitHub or Discord link clicked, and a look chosen. `apps/web/src/lib/website-events.ts`
lists their names and every value they carry. An event never holds what somebody
typed, asked or copied. Events and page views leave without the query string of the
page, so Vercel's UTM reports stay empty.

To leave your own browser out of both, open the website once with `?count=off` at the
end of the address, and with `?count=on` to be counted again. A short message on the
page confirms it. Automated browsers are never counted.

**6. DNS.** Add each domain to its Vercel project and create the record Vercel
shows.

**7. Smoke test.** Create an ingest key in the web app, then:

```bash
B=https://ingest.obstack.dev
curl -o /dev/null -w '%{http_code}\n' $B/healthz                 # 200
curl -sD - -o /dev/null $B/healthz | grep -i x-vercel-id         # fra1::fra1::...
curl -o /dev/null -w '%{http_code}\n' $B/metrics                 # 404
curl -o /dev/null -w '%{http_code}\n' $B/cron/evaluate-rules     # 401
send() { curl -w ' %{http_code}\n' $B/v1/logs -H "Authorization: Bearer $1" -H 'content-type: application/json' \
  -d '{"resourceLogs":[{"scopeLogs":[{"logRecords":[{"timeUnixNano":"'$(date +%s)000000000'","body":{"stringValue":"smoke test"}}]}]}]}'; }
send ok_dev_local                                                # 401
send YOUR_KEY                                                    # 200
```

`x-vercel-id` must read `fra1::fra1`. The last region is where ingest runs; if it
is not `fra1`, set the function region (step 4) and redeploy. Before it come the
regions your request passed, which can differ if you are far from Frankfurt.

The log line is in the web app the moment the `200` arrives. Then run each of the
five jobs once from the project's Cron Jobs settings. All must answer `200`.

## Limits

- **4.5 MB per request.** Vercel answers `413` above that, before ingest sees the
  request. Ingest allows 16 MiB, counted once a compressed body is unpacked, with
  at most 250,000 spans, log records or data points in it. Each quantile of a summary
  counts as one. An exporter does not retry a `413`, so keep batches small.
- **OTLP over HTTP only**, no gRPC.
- **When Postgres does not answer for 7 seconds, an export gets `503`** with
  `Retry-After`. So does one whose usage cannot be written: its rows and its usage
  counts are stored together or not at all. An OpenTelemetry Collector keeps
  retrying for minutes. An SDK that exports directly gives up after about 10
  seconds and drops that batch, and a Vercel log drain documents no retry at all.
- **Counters count right, as deltas or as running totals.** A running total, the
  default of an OpenTelemetry SDK, is compared with the one before it. That one is
  in Postgres too, so any instance can take the next export. Exports with running
  totals take turns within their workspace, and one that waits over 5 seconds gets
  `503`. Deltas need no turn and save the comparison: set
  `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta` in the sender. A
  process that sends nothing for 48 hours starts over, and what it counted in
  between is lost. If it stays away until its metrics have left the store, its
  whole total counts as new.
- **A Collector that reads a server's own counters must send deltas.** Receivers
  such as `postgresql` and `mongodb` put the Collector's start time on totals that
  are much older. The first export after each start would then count the server's
  whole history. The files in `deploy/collector/connectors` prevent it with
  `cumulative_to_delta`.
- **A chart of more than a week has a value for each quarter of an hour**, and none by
  the minute. `/cron/metric-history` makes these values every 5 minutes. If it stops,
  charts read the minutes and get slower, and no minute is deleted until it has caught
  up: watch the storage then. A point that comes late changes its quarter of an hour at
  the next run, up to 90 days back.
- **An alert rule on 30 minutes or an hour of a metric sees a late point later.** It reads
  values of five minutes, which the same job makes, and the minutes only at both ends. A
  point that arrives 5 minutes late or more can miss the first of these, and counts from
  the job's next run on. Rules on a shorter window, and those on the last value, count it
  at once.
- **Alerts take up to two minutes** from the evaluation that fires to the
  notification: each job runs once a minute. A failed delivery is retried a
  minute later.
- A write that times out may still land, and the sender's retry then stores it
  twice. Usage counts it twice too, because it counts what is stored. Only running
  totals stay right: the second one adds nothing.
- Prometheus metrics are not served. Failures are in the project's logs.

## Security

- **Postgres accepts connections from any address.** Its password is the
  protection. The web app reads telemetry in read-only transactions, but with the
  same user that ingest writes with.
- **`ok_dev_local` must be revoked** before ingest is public (step 3).
- Without `CRON_SECRET`, or with one under 16 characters, the scheduled routes
  refuse every call. That is safe, but no alert is evaluated and nothing is
  deleted; the log says so at each start.
- Keep the values out of Preview deployments: they would write to production.

## Later

- **Upgrade.** In each project, connect the repository and turn off **Auto-assign
  Custom Production Domains** (Settings, Environments, Production). A merge to
  `master` is then built with the production values but stays off your domains, and
  `vercel promote <deployment URL>` puts that same build live. In this order:
  1. If the change adds a file to `services/ingest/pgmigrations` or
     `telemetrymigrations`, run step 2 from the merged commit. When in doubt, run it:
     it applies only what is missing. Ingest doesn't check the schema here, so
     nothing else would stop you. **This goes first.** Ingest writes the column that
     `telemetrymigrations/0006_span_environment.sql` adds, for example, and answers
     every export of spans with `503` until that has run.

     `0026_scale_plan` is the exception, and `0027_scale_series` with it: see **Adding
     Scale** below.
  2. Promote the newest finished build of ingest, then those of the web app and
     the website.

  The ingest that is still running, or that you go back to, works on the new tables. One
  from before `0005_metric_days.sql` does not fill the metrics' history, so what it
  deletes at night is only what was filled before, and minutes pile up: do not leave it
  for days. The migration reads the table of minutes once, and exports wait meanwhile: a
  fraction of a second for each GB in memory, and some 6 seconds for each GB that comes
  from a disk while metrics are arriving. An export that waits too long gets a `503`, and
  its sender tries again. If it says `lock timeout`, somebody was reading for long: run it
  again.
- **Adding Scale to a site that sells Pro already.** In this order, once:
  1. In Polar, make the product for Scale as **Payment** in step 5 says, but not
     `public` yet. The customer's page offers a public product at once, and an older web
     app takes any subscription for Pro.
  2. Set `POLAR_PRODUCT_SCALE` on the web app project. A build made before that doesn't
     have it: redeploy.
  3. Put ingest and the web app live. The app shows no Scale yet, because the plan isn't
     in the database.
  4. Make the product `public` in Polar.
  5. Apply `0026_scale_plan` and `0027_scale_series`: step 2 above, from the merged
     commit. An older web app would show "Upgrade to Scale" from the row alone and could
     not sell it, so this comes after step 3. Then look at the row:

     ```bash
     docker run --rm --env-file ~/.config/obstack/migrate.env postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325 sh -c \
       'psql "$OBSTACK_POSTGRES_DSN" -c "SELECT * FROM plans ORDER BY price_usd_month"'
     ```

     It must print three plans, `scale` with a `series_limit` of 50000 and `free` still
     with 3000. From now on the settings offer Scale.
  6. Put the website live. Its pages tell people to press "Upgrade to Scale".
- **Adding yearly prices to a site that sells by the month.** In this order, once:
  1. In Polar, make the two yearly products as **Payment** in step 5 says, but as `draft`.
     Nobody can buy a draft.
  2. Set `POLAR_PRODUCT_PRO_YEARLY` and `POLAR_PRODUCT_SCALE_YEARLY` on the web app
     project. A build made before that doesn't have them: redeploy.
  3. Put the web app live. Its settings offer **Pay yearly** from now on, and the button
     fails until the next step.
  4. In Polar, set **Proration** to "Prorate & charge now", see **Payment**, and then make
     both products `public`. In this order: the customer's page offers them from that moment.
  5. Put the website live. Its pages tell people to press **Pay yearly**.

  To go back, make both products `draft` first. If somebody pays yearly already, keep an
  app that knows the two settings: for an older one that is an unknown product, and the
  workspace keeps the plan it has at that moment until the subscription ends.
- **A company with limits of its own.** Agree the numbers in writing first. Scale's, 5,000,000
  events and 50,000 series a month, are the most that has been tried: test more before you
  promise it. Then run `company-plan.sql`, which stands beside this file, with the workspace's
  id from its settings:

  ```bash
  docker run --rm -i --env-file ~/.config/obstack/migrate.env postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325 sh -c \
    'psql "$OBSTACK_POSTGRES_DSN" -v workspace=ws_... -v events=20000000 -v series=50000 \
      -v days=90 -v explain=5000 -v price=499 -v fixes=20' < deploy/vercel/company-plan.sql
  ```

  It prints what the workspace has now. `days` is how long the data is kept, never more
  than 90, and `fixes` is how many Horus may prepare in a month. Its organization
  gets company sign-in too (below). Run it again with other numbers to change them. Ingest
  follows within half a minute.

  - Give the limits first, and only then cancel the subscription that the company had, in
    Polar and immediately. The other way round it is on Free in between, and the next
    clean-up deletes all but a week of its data.
  - No other workspace sees these limits, and the settings offer this one no other plan.
    Polar doesn't charge for them: send the invoice yourself.
  - A web app from before `0030_agreed_plans.sql` would show the row to everybody. To go
    back to one, take the row away first.
  - To end it, put the workspace on `free` or on the plan it pays for, and delete the row.
    The next clean-up deletes what that plan doesn't keep:

    ```sql
    UPDATE workspace_plans SET plan_id = 'free' WHERE workspace_id = 'ws_...';
    DELETE FROM plans WHERE workspace_id = 'ws_...';
    DELETE FROM fix_allowances WHERE workspace_id = 'ws_...';
    ```

    Company sign-in stays until its row is taken away, as below.
- **Somebody wants to be deleted.** The privacy page promises it within 30 days of the
  request, older copies of the database included. In this order:
  1. Make sure that the account is theirs, and ask for the workspace's id from its settings.
     Ask them to press **Stop** on what Horus is working on, and **Disconnect** for GitHub,
     Linear and Slack. From step 3 on, that access can only be ended at those three.
  2. End their subscription in Polar, immediately. A refund alone doesn't end it.
  3. Delete the workspace, with everything it holds and its organization:

     ```bash
     docker run --rm -i --env-file ~/.config/obstack/migrate.env postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325 sh -c \
       'psql "$OBSTACK_POSTGRES_DSN" -v workspace=ws_... -v owner=THEIR_ADDRESS' < deploy/vercel/delete-workspace.sql
     ```

     It does nothing when the owner has another address, or while Horus is at work. Run it
     again after a minute: ingest remembers a key for half of one, and what came in since is
     deleted too. If you forget that, the nightly clean-up takes it after a week.
  4. Delete the account. Do this for one member at a time: the other members keep theirs.

     ```bash
     docker run --rm -i --env-file ~/.config/obstack/migrate.env postgres:17-alpine@sha256:84962f84a57fd2e6333de040999ad81cb6497e10bbf428579955fec06c5db325 sh -c \
       'psql "$OBSTACK_POSTGRES_DSN" -v email=THEIR_ADDRESS' < deploy/vercel/delete-account.sql
     ```

     In workspaces of others, the account's id stays beside what they did there. No name
     leads to it any more.
  5. Delete the snapshots and the copies made by hand that are older. Neon's own history ends
     by itself: with a history of 7 days, steps 3 and 4 have to be done by day 23.
- **Company sign-in.** Off until it is turned on, in this order:
  1. Run step 2 with `0029_company_sign_in.sql`, before the web app that knows it. It locks
     the tables of accounts and sessions for a moment. If it says `lock timeout`, run it again.
  2. Set `OBSTACK_SSO=on` on the web app project, and redeploy.
  3. `company-plan.sql` gives it to the organization of its workspace. To give it to another
     one, take the id that `SELECT id, name FROM "organization"` shows:

     ```sql
     INSERT INTO sso_allowances (org_id) VALUES ('<organization>') ON CONFLICT DO NOTHING;
     ```

  Its owner sets up the rest in the settings. Deleting the row, or taking the setting away, stops it
  at once: whoever signs in only through their company can then no longer get in.
- **Ingest is not built for every merge.** `ignoreCommand` in its `vercel.json`
  skips previews, which have no database, and merges that change nothing in
  `services/ingest`. When it can't tell, it builds. So the newest ingest build can
  be from an older commit than the web app's, and that is right.
- **Change the password.** Reset it in Neon, change `OBSTACK_POSTGRES_DSN` in both
  projects, redeploy. Between the two, exports get `503` and nobody can sign in.
- **Logs worth an alert:** `export not stored`, `cron tick failed`, `metric retention
  failed` (a day of metrics stayed, and the storage grows), and `usage counts not
  written` (with telemetry in Postgres, only counts that are never billed).
  In the web app: `plans cost nothing here` (`OBSTACK_BILLING_MODE` is missing, and
  anybody can take Scale), `webhook rejected` (the secret is wrong, and after ten
  failures in a row Polar switches the endpoint off), `names no workspace` (somebody
  has a subscription that changed no plan) and `plan check`. That one never logs when
  all is well: `corrected` means that a webhook didn't come, or not yet, `could not`
  that Polar or Postgres didn't answer, `left` (`stays` where a webhook asked) that
  Polar doesn't know a subscription that pays for a plan here, and `gives nobody a
  plan` that somebody pays for a workspace that is gone or was never named. `changed no plan` and `pay for something else` mean
  that a live subscription is for a product in none of the four `POLAR_PRODUCT_…`
  settings, or for a plan that isn't in the database yet: that workspace keeps the plan
  it had.
  **Search for the text, not the level:** Vercel files ingest's ERROR lines as level
  info, so a filter on errors finds none of them.

## Optional: ClickHouse Cloud

The other store, faster on large data and a second bill. Accounts, keys and usage
stay in Neon. **Nothing is copied when you switch**: the pages start empty, and
what the old store holds stays there. Change ingest and the web app together.

1. Create a service in AWS Frankfurt with automatic idling on, and allow
   connections from anywhere: Vercel has no fixed addresses. Open the SQL console
   as `default`, paste `clickhouse-users.sql`, replace the two placeholders with
   passwords you generate, and run it. Do not save the filled-in file.
2. In `migrate.env`, remove `OBSTACK_TELEMETRY_STORE` and add the two ingest values
   below. Run the image from step 2 with `migrate`, then with `pg-migrate`.
3. In both Vercel projects, remove `OBSTACK_TELEMETRY_STORE` and add:

| project | name | value |
|---|---|---|
| ingest | `CLICKHOUSE_DSN` | `clickhouse://obstack_ingest@HOST:9440/obstack?secure=true` |
| ingest | `OBSTACK_CLICKHOUSE_DSN_PASSWORD` | the ingest password from step 1 |
| web app | `CLICKHOUSE_URL` | `https://HOST:8443` |
| web app | `CLICKHOUSE_USER` | `obstack_web` |
| web app | `CLICKHOUSE_PASSWORD` | the web password from step 1 |

An enabled alert rule or SLO keeps ClickHouse awake, day and night. With none, only
the daily retention job wakes it, and exports get `503` until it has woken, which
can take longer than an SDK keeps trying. With two or more replicas, a read can
trail a write briefly. Counters count right here too, because what each stood at is
in Neon. An export whose write to ClickHouse fails halfway loses what its running
totals grew by, instead of risking to count it twice. This path was rehearsed on one
machine and has not run on ClickHouse Cloud yet.
