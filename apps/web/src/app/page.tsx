import Link from "next/link";
import { Check } from "lucide-react";
import { LookSwitch } from "@/components/shell/LookSwitch";
import { Wordmark } from "@/components/shell/Wordmark";
import { AgentTools } from "@/components/marketing/AgentTools";
import { CommunityLinks } from "@/components/marketing/CommunityLinks";
import { Descent, spanTags } from "@/components/marketing/Descent";
import { DescentWorld } from "@/components/marketing/DescentWorld";
import { HeroTrace } from "@/components/marketing/HeroTrace";
import { SAMPLE_COPY } from "@/components/marketing/sample-copy";
import { ScreensShowcase } from "@/components/marketing/ScreensShowcase";
import { SetupOffer } from "@/components/marketing/SetupOffer";
import { connectors } from "@/components/connections/connectors";
import { AgentPrompt } from "@/components/onboarding/AgentPrompt";
import { StructuredData } from "@/components/shell/StructuredData";
import { INTEGRATE_PATH } from "@/lib/agent-prompt";
import { appHref, appHost } from "@/lib/app-href";
import { DISCORD_URL, GITHUB_URL } from "@/lib/community";
import { legalPagesLive } from "@/lib/legal";
import { HOSTED_PLANS, shortNumber, type PlanNumbers } from "@/lib/plans";
import { MCP_HOST_PLACEHOLDER_ENDPOINT, mcpClientSetups } from "@/lib/mcp-types";
import { pageMetadata } from "@/lib/site";
import { homeStructuredData } from "@/lib/structured-data";
import { dataMode } from "@/server/data";
import "./descent.css";
import "./descent-looks.css";

const { free, pro, scale } = HOSTED_PLANS;

/** What the card of a hosted plan lists. Explain runs are left out: see the comment at the prices. */
const included = (plan: PlanNumbers) => [
  `${shortNumber(plan.events)} events/mo`,
  `${plan.series.toLocaleString("en-US")} active metric series`,
  `${plan.retentionDays}-day retention`,
];

const DESCRIPTION =
  "Logs, metrics, traces and alerts for your servers, containers and Kubernetes, and for your AI agents: from the " +
  "request to the prompt to the pod. Open source, on OpenTelemetry.";

export const metadata = pageMetadata({
  title: "obstack — open-source observability for infrastructure and AI agents",
  description: DESCRIPTION,
  path: "/",
});

/**
 * What obstack does, as nine sentences a reader can check against the product.
 *
 * D325 - this used to be a comparison table: the same nine rows, plus two
 * columns of ticks and dashes headed "Infra APM (Datadog / Grafana)" and "LLM
 * obs tool (Langfuse / Helicone)". Eighteen cells of believed-but-never-measured
 * claims about four named vendors, at least one of them false on its face, on
 * the most public page this product has. Nothing measured them and nothing
 * could keep them true, so the columns are cut rather than hedged and the rows
 * stay as what they always were on obstack's side: a capability list.
 *
 * Three of the nine were false about obstack too and are repaired here - no
 * retry concept exists anywhere in the schema, cost has no feature dimension,
 * and Kubernetes events are set only by the mock generator
 * (`mock/generate.ts:69`), never by the real adapters.
 * `app/landing-fence.test.ts` sweeps this file for the phrasings that went.
 */
const capabilityRows: string[] = [
  "One trace across API, agents, LLM calls and pods",
  "Prompts & completions inline in the trace",
  "Container logs joined to the exact request",
  "Agent steps and tool calls as first-class spans",
  "Async queue hops inside the same trace",
  "Token cost attribution per request and model",
  // What the wire actually carries: `0001_spans.sql:34-37` and
  // `0002_logs.sql:23-25` give every span and log line pod, namespace and
  // container identity. Cluster events were never ingested at all.
  "Pod and container identity on every span and log line",
  // True as of this sprint, and verified against what ships rather than left
  // as the promise it used to be: Explain assembles a failed trace's spans and
  // its correlated logs into a structured summary whose evidence items link
  // back to the span or log line each one came from (D229/D232 — the row went
  // true only once the surface landed).
  "Root-cause explanation from correlated evidence",
  // `connectors.ts:83` is the count: endpoint, protocol, headers.
  "Three OTEL_* variables to try with existing OTel",
];

const [claudeCode] = mcpClientSetups(MCP_HOST_PLACEHOLDER_ENDPOINT);

/**
 * What the three links to `/app` are called, and why the page asks its mode.
 *
 * One source builds two images, and `/app` is a different place in each. In the
 * mock image it is the demo: sample data, no account, open to anyone. In the
 * live image it is the reader's own workspace, behind `/login`. "Open the app"
 * is true of both, which is why it was the label everywhere. It also hid the
 * demo: on the public site a stranger could not tell that the button needs no
 * sign-up, or that what it opens is a demo at all.
 *
 * This page is prerendered, and the mode is a build-time input (D251(b)), so it
 * can know which image it is in: it reads the one mode predicate that `/login`
 * and `/signup` read (D150). The demo's words exist on the mock arm alone, and
 * the live image still says "Open the app". `landing-fence.test.ts` (g) holds
 * both halves, in this source and in the built HTML.
 */
const demo =
  dataMode === "mock"
    ? {
        link: "Try the demo",
        note: `A workspace is free and needs no card. The demo needs no sign-up: it is the real interface, filled with ${SAMPLE_COPY}.`,
        trace: "Open this run in the demo",
        n8n: "an n8n workflow that lost a refund",
        infra: "Open Infrastructure in the demo",
        screens: "Open in the demo:",
      }
    : null;
const appLink = demo ? demo.link : "Open the app";

export default function Landing() {
  // D340: read once — this page is prerendered, so a malformed
  // OBSTACK_APP_ORIGIN refuses `next build` exactly once rather than twice.
  const host = appHost();
  // Whose obstack a signup lands on. The demo has no accounts, so it names another
  // one. The live app has its own, and "here" is true of ours and of anybody's.
  const elsewhere = host ? `on ${host}` : "on an obstack you run yourself";
  const hostingClause = dataMode === "live" ? "here" : elsewhere;
  // A demo without a host has no accounts, and nowhere to send somebody who has one.
  const signsIn = dataMode === "live" || host !== null;
  return (
    <div className="descent" data-descent data-stratum="surface">
      <StructuredData data={homeStructuredData(DESCRIPTION)} />
      <DescentWorld tags={spanTags} />

      <header className="descent-header glass">
        <Link href="/" aria-label="obstack home">
          <Wordmark mono bar />
        </Link>
        <nav aria-label="Main">
          <a href="#product">Product</a>
          <a href="#infrastructure">Infrastructure</a>
          <a href="#agents">Agents</a>
          <a href="#connections">Connections</a>
          <Link href="/pricing">Pricing</Link>
          {/* D257: the surfaces a stranger most needs - the documentation this
              build serves, and the page that says what is running. */}
          <Link href="/docs">Docs</Link>
          <Link href="/changelog">Changelog</Link>
          <Link href="/status">Status</Link>
        </nav>
        <div>
          {/* A phone has no room for these here. They are beside the hero's buttons. */}
          <CommunityLinks className="descent-community max-sm:hidden" />
          <LookSwitch className="descent-look" />
          {/* One label for all three links to `/app`; `appLink` above says which. */}
          <Link href="/app" className="descent-quiet">
            {appLink}
          </Link>
          {signsIn && (
            <Link href={appHref("/login")} className="descent-quiet">
              Sign in
            </Link>
          )}
          {/* D329/K13 — the links that must reach the RUNNING app rather than
              this deployment. `appHref` is empty by default, so this is the same
              relative path everywhere until the origin is set. */}
          <Link href={appHref("/signup")} className="descent-button glass glass-press" data-size="small">
            Create your workspace
          </Link>
        </div>
      </header>

      <main>
        {/* the surface */}
        <section data-depth="surface" className="stratum surface">
          <div className="stratum-text">
            <h1 className="pressure">
              <span>Agents run deep. </span>
              <span>Servers run deeper.</span>
            </h1>
            <p>
              Open-source observability that sees to the bottom of both. Metrics, logs and alerts for your servers,
              containers and clusters. Every step, tool call, prompt and token of your AI agents. One trace joins
              them, from the request to the prompt to the pod.
            </p>
            <div className="descent-actions">
              <Link href={appHref("/signup")} className="descent-button glass glass-press">
                Create your workspace
              </Link>
              <Link href="/app" className="descent-button glass glass-press" data-kind="quiet">
                {appLink}
              </Link>
              <CommunityLinks className="sm:hidden" />
              {/* A phone has no room for the bar's links, and the docs are the one a stranger needs. */}
              <Link href="/docs" className="descent-docs sm:hidden">
                Docs
              </Link>
              {/* Where the bar has it, this one is gone. */}
              {signsIn && (
                <Link href={appHref("/login")} className="descent-docs md:hidden">
                  Sign in
                </Link>
              )}
            </div>
            {demo && (
              <p className="demo-note">
                {demo.note} <Link href="/app/infra">{demo.infra}</Link>
              </p>
            )}
          </div>
          <div className="surface-water">
            <a href="#dive" className="descent-dive glass glass-press">
              Scroll to follow one failed run down
            </a>
            <a href="#infrastructure" className="descent-dive glass glass-press">
              No agents? Go to infrastructure
            </a>
            {/* One product, in the present tense (D106/D140): signing up is
                obstack you run - the whole thing, today. */}
            <p className="glass">
              Signing up creates your workspace {hostingClause}. Point your app&apos;s OpenTelemetry exporter or
              a collector at it, and your traces, logs and metrics land there. Or run it on your own machine, for
              free: <Link href="/docs/self-hosting/install">one command installs it</Link>. The code is{" "}
              <a href={GITHUB_URL} target="_blank" rel="noopener">
                on GitHub
              </a>
              , under the MIT licence.
            </p>
          </div>
        </section>

        <div id="dive">
          <Descent />
        </div>

        {/* dry land: the product, on solid ground */}
        <div className="ground">
          <section id="product" className="ground-section" data-ground="night">
            <h2 className="pressure">You just read a trace.</h2>
            <p className="ground-lead">
              This is the same run as obstack draws it. OpenTelemetry carries one id through every layer, and
              the container logs are joined to the exact request they belong to.
            </p>
            {/* The caption lives inside the component (D326): the fabricated
                widget and the label that says so cannot be composed apart. */}
            <HeroTrace />
            {demo && (
              <p className="demo-trace">
                <Link href="/app/traces/a3f8c1d92b6e407f">{demo.trace}</Link>, or{" "}
                <Link href="/app/traces/5e1f7c3a90d2b864">{demo.n8n}</Link>
              </p>
            )}
            <div className="ground-pair">
              <div>
                <h3>Ask why it failed</h3>
                <p>
                  Run obstack yourself with an AI model connected, and Explain reads the spans and logs of a
                  failed trace together and says what broke. On the hosted version it only restates the trace
                  for now. Every citation links to the span or log line it came from.
                </p>
              </div>
              <div>
                <h3>See what it cost</h3>
                <p>
                  Tokens and cost are counted per request and per model, on the same spans as the prompts and
                  completions that spent them.
                </p>
              </div>
              <div>
                <h3>Let Horus prepare the fix</h3>
                <p>
                  Horus is an agent that watches for new errors, once you turn it on, and asks before it does
                  anything. After a yes it prepares the change in a copy of your repository. You read it, and
                  one more yes makes it a draft pull request. It never merges or deploys. Preparing fixes is
                  part of a <Link href="/pricing#company">plan for companies</Link>.{" "}
                  <Link href="/docs/horus">Read how Horus works</Link>
                </p>
              </div>
              <div>
                <h3>Hear of it in Slack and Linear</h3>
                <p>
                  Each request from Horus can be a message in Slack and a ticket in Linear, on every plan. Both
                  say what broke, where and how often, and follow it up to the pull request.{" "}
                  <Link href="/docs/horus#horus-in-slack">Connect them</Link>
                </p>
              </div>
            </div>
          </section>

          <section id="infrastructure" className="ground-section" data-ground="infra">
            <h2 className="pressure">Run servers? Start at the bottom.</h2>
            <p className="ground-lead">
              You need no AI for this. The OpenTelemetry Collector reads your machines, containers and clusters.
              obstack shows you their numbers and their logs, and tells you in Slack or over a webhook when a
              number crosses your line, or when the data stops.
            </p>
            <ScreensShowcase set="infrastructure" />
            {demo && (
              <p className="demo-trace">
                {demo.screens} <Link href="/app/infra">Infrastructure</Link>, <Link href="/app/logs">Logs</Link>,{" "}
                <Link href="/app/alerts">Alerts</Link>
              </p>
            )}
            <div className="ground-pair">
              <div>
                <h3>A Kubernetes cluster</h3>
                <p>
                  One file, on a cluster you already have. You get its nodes, pods, restarts and limits, and the
                  logs of every container.{" "}
                  <Link href="/docs/guides/monitor-kubernetes">Watch a cluster</Link>
                </p>
              </div>
              <div>
                <h3>Docker containers</h3>
                <p>
                  One container next to yours sends all their logs. Search them by text, level and container.{" "}
                  <Link href="/docs/guides/docker-logs">Collect Docker logs</Link>
                </p>
              </div>
              <div>
                <h3>A Linux server</h3>
                <p>
                  Processor, memory, disks and network. Set one alert, and you hear it before a disk is full.{" "}
                  <Link href="/docs/guides/linux-server">Watch a server</Link>
                </p>
              </div>
              <div>
                <h3>Databases and queues</h3>
                <p>
                  Redis, PostgreSQL, MySQL, MongoDB and Kafka: their own statistics, with one small container for each.{" "}
                  <Link href="/docs/connectors/overview">See all connectors</Link>
                </p>
              </div>
            </div>
          </section>

          <section id="agents" className="ground-section" data-ground="agent">
            <div className="agents">
            <div>
              <h2 className="pressure">Your coding agent adds it.</h2>
              <p className="ground-lead">
                Paste this into Claude Code, Codex, Cursor or another coding agent, inside your project. It shows
                you a plan first, and it never needs to see your key.{" "}
                <Link href="/docs/coding-agents">Read what it does</Link>
              </p>
              <AgentPrompt
                guideUrl={appHref(INTEGRATE_PATH)}
                buttonClassName="descent-button glass glass-press"
              />
              <h3>Then it reads your traces.</h3>
              <p>
                obstack serves its telemetry over MCP. Connect the same agent with a key of its own, and it can
                open the failing trace while it fixes the code.
              </p>
              <pre>
                <code>{claudeCode.snippet}</code>
              </pre>
              <p>
                It reads and never writes. The one exception is a setup key, which can create an ingest key for
                the app you are connecting. That key then stays in the agent&apos;s chat history.{" "}
                <Link href="/docs/mcp">Read how the endpoint works</Link>
              </p>
            </div>
            <AgentTools />
            </div>
          </section>

          <section className="ground-section" data-ground="infra">
            <h2 className="pressure">The join is the product.</h2>
            <p className="ground-lead">
              A platform team can wire Grafana into something close. The links between logs, traces, metrics and
              agent runs are then theirs to set up and to keep, and a seam is what breaks.{" "}
              <Link href="/docs/compare/grafana">Read the comparison</Link>
            </p>
            <div className="ground-pair joined">
              <div>
                <h3>Assembled</h3>
                <p>Loki for logs, Tempo for traces, Mimir for metrics, Grafana as the glue.</p>
                <ul>
                  <li>Four backends to deploy, scale and upgrade</li>
                  <li>Correlation is configuration: derived fields, label matching, exemplars</li>
                  <li>It holds only while the labels match</li>
                </ul>
              </div>
              <div>
                <h3>Joined</h3>
                <p>obstack: one telemetry store, one data model.</p>
                <ul>
                  {capabilityRows.map((row) => (
                    <li key={row}>{row}</li>
                  ))}
                </ul>
              </div>
            </div>
          </section>

          <section id="connections" className="ground-section" data-ground="sun">
            <h2 className="pressure">If it speaks OTel, it plugs in today.</h2>
            <p className="ground-lead">
              {
                "Any Linux server, Kubernetes, Docker, Syslog, NGINX, Redis, PostgreSQL, MySQL, MongoDB, Kafka, GitHub Actions, Claude Code, OpenAI Codex, n8n and any OpenTelemetry source today; the rest of the catalog has a guide to follow, not yet tried with a live account."
              }
            </p>
            <ul className="connector-list">
              {connectors.map((c) => (
                <li key={c.slug} data-soon={c.status === "coming-soon" || undefined}>
                  {c.name}
                  {c.status === "coming-soon" && <span> guide</span>}
                </li>
              ))}
            </ul>
          </section>

          <section className="ground-section" data-ground="ink">
            <h2 className="pressure">Three steps to your first trace.</h2>
            <ol className="steps">
              <li>
                <h3>Point your OTel at your obstack</h3>
                <p>
                  No OpenTelemetry yet? Your coding agent adds it, or{" "}
                  <Link href="/docs/quickstart">the quickstart</Link> has a setup for Python and TypeScript.
                </p>
              </li>
              <li>
                <h3>Drop the collector</h3>
                <p>One DaemonSet or container ships Docker and Kubernetes logs with pod metadata attached.</p>
              </li>
              <li>
                <h3>Open one trace</h3>
                <p>Requests, agent decisions, prompts and the infrastructure underneath, joined and searchable.</p>
              </li>
            </ol>
            <SetupOffer className="setup-offer" link="" />
            <ScreensShowcase />
          </section>

          <section id="pricing" className="ground-section" data-ground="night">
            <h2 className="pressure">Pricing</h2>
          {/* Free, Pro and Scale are the rows of the `plans` catalog, and every
              number here is a column of it, from `lib/plans.ts` (D226: the landing
              doesn't reach across the D106 fence into Postgres; the fence test holds
              that file to the migrations). Seats were never a column, so the seat
              lines are gone rather than invented. Self-hosted is different (D236) —
              running obstack yourself is what ships today and costs nothing, as
              `/pricing` says; only the supported paid tier is unbuilt, and the note
              says that. Explain runs are a column too, and no card names them: on the
              hosted version Explain has no AI model yet, so they are no reason to buy. */}
            <p className="ground-lead">
              We host obstack for you on Free, Pro or Scale, and you can self-host it today for nothing. Scale takes
              more events than Pro and twice the metric series, and keeps data for as long.{" "}
              <Link href="/pricing">See what an event is and what happens at a limit</Link>
            </p>
            <div className="plans">
            {[
              {
                name: "Free",
                price: `$${free.priceUsd}`,
                per: "",
                items: included(free),
                button: "Create your workspace",
                to: "/signup",
              },
              {
                name: "Pro",
                price: `$${pro.priceUsd}`,
                per: "/mo",
                hot: true,
                items: included(pro),
                // As on `/pricing`, and it ends on the page with the upgrade (`lib/after-sign-in.ts`).
                button: "Sign up, then upgrade",
                to: "/signup?next=billing",
              },
              {
                name: "Scale",
                price: `$${scale.priceUsd}`,
                per: "/mo",
                items: included(scale),
                button: "Sign up, then upgrade",
                to: "/signup?next=billing",
              },
              {
                name: "Self-hosted",
                // Its price said "Planned", which read as if self-hosting did not
                // exist yet. Only the paid tier is planned: the bullets are things
                // you can do this afternoon — the same obstack the hero says signing
                // up runs, installed from the chart in this repo (docs' helm path).
                price: "$0",
                per: "",
                note: "A supported paid tier is planned.",
                items: [
                  "Self-host today — free, run it yourself",
                  "Your hardware, your data",
                  "helm install obstack deploy/helm/obstack",
                ],
              },
            ].map((t) => (
                <div key={t.name} data-hot={t.hot || undefined}>
                  <h3>{t.name}</h3>
                  <p className="plan-price">
                    {t.price}
                    {t.per && <span> {t.per}</span>}
                  </p>
                  {t.note && <p className="plan-note">{t.note}</p>}
                  <ul>
                    {t.items.map((i) => (
                      <li key={i}>
                        <Check aria-hidden />
                        {i}
                      </li>
                    ))}
                  </ul>
                  {t.to && (
                    <Link
                      href={appHref(t.to)}
                      className="descent-button glass glass-press"
                      data-size="small"
                    >
                      {t.button}
                    </Link>
                  )}
                </div>
              ))}
            </div>
          </section>
        </div>

        {/* and back up, through every layer, to where the customer is */}
        <section data-ascent className="ascent">
          <div className="ascent-end">
            <div className="stratum-text">
              <h2 className="pressure">
                <span>Come back up </span>
                <span>knowing why.</span>
              </h2>
              <p>Signing up creates your own workspace {hostingClause}.</p>
              <div className="descent-actions">
                <Link href={appHref("/signup")} className="descent-button glass glass-press">
                  Create your workspace
                </Link>
                <Link href="/app" className="descent-button glass glass-press" data-kind="quiet">
                  {appLink}
                </Link>
              </div>
              {demo && <p className="demo-note">{demo.note}</p>}
            </div>
            <footer>
              <Wordmark mono />
              <nav aria-label="Footer">
                <Link href="/pricing">Pricing</Link>
                <Link href="/docs">Docs</Link>
                <Link href="/llm-cost-calculator">LLM cost calculator</Link>
                <Link href="/docs/what-obstack-does-not-do">What obstack does not do</Link>
                <Link href="/changelog">Changelog</Link>
                <Link href="/status">Status</Link>
                <a href={GITHUB_URL} target="_blank" rel="noopener noreferrer">
                  GitHub
                </a>
                <a href={DISCORD_URL} target="_blank" rel="noopener noreferrer">
                  Discord
                </a>
                <Link href="/contact">Contact</Link>
                {legalPagesLive() && (
                  <>
                    <Link href="/terms">Terms</Link>
                    <Link href="/privacy">Privacy</Link>
                  </>
                )}
              </nav>
              <p>© 2026 obstack</p>
            </footer>
          </div>
        </section>
      </main>
    </div>
  );
}
