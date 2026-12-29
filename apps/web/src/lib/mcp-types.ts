/**
 * The MCP contract's client-safe half (S8.1 packet §0): the key-scope
 * vocabulary (T1), and the tool registry, the prompt text and the endpoint
 * constants (T2) — ONE definition each, consumed by the settings picker, the
 * server's key module, the `/mcp` route's registration loop, the live page's
 * tools section, the docs page and the drive.
 *
 * CLIENT-SAFE by the `metrics-types.ts` rule (D366) and, like `change-types.ts`,
 * `slo-types.ts` and `incident-types.ts`, with ZERO imports: a client component
 * cannot import a `server-only` module for a type alone (S1.5/D10). The
 * enforcement is machine — `mcp-types.test.ts` asserts
 * `/^import /m.test(source) === false` over this file's own bytes.
 *
 * The scope vocabulary is NOT its own authority (D644): the CHECK clause of
 * `services/ingest/pgmigrations/0014_api_key_scope.sql` is, and the test PARSES
 * the members and the DEFAULT out of that file (the `landing-fence.test.ts`
 * idiom) rather than restating them. The tool list is the only one: the demo's
 * MCP page renders it too. It is coupled to the two things it must agree with —
 * the surfaces that exist (D647: `get_pipeline_runs` stays out while
 * `/app/pipelines` is unwired) and the recipe sources the setup tool reads
 * (D665: every target below is a quickstart tab or an available connector).
 */

// ---------------------------------------------------------------- scopes (T1)

/** Which door a key opens (D644): `ingest` sends telemetry; `read` reads the workspace through MCP; `setup` is `read` plus minting `ingest` keys through MCP (D666). */
export type ApiKeyScope = "ingest" | "read" | "setup";

/** The runtime list, in the DDL's order. */
export const API_KEY_SCOPES: readonly ApiKeyScope[] = ["ingest", "read", "setup"];

/** What a key is when nobody says (the column's DEFAULT — every key issued before 0014 is one). */
export const DEFAULT_API_KEY_SCOPE: ApiKeyScope = "ingest";

/** The two scopes the MCP endpoint lets in (D642); only `setup` unlocks the mint (D666). */
export type McpKeyScope = "read" | "setup";
export const MCP_ADMITTED_SCOPES: readonly McpKeyScope[] = ["read", "setup"];

/** One line per scope for the picker and the docs — the same words in both places. */
export const API_KEY_SCOPE_LABELS: Readonly<Record<ApiKeyScope, string>> = {
  ingest: "ingest — sends telemetry (exporters, the collector, the SDKs)",
  read: "read — an agent reads this workspace through MCP",
  setup: "setup — read, plus minting ingest keys through MCP",
};

// -------------------------------------------------------- the endpoint (T2)

/** The path the mock has promised since S3.4 (`<host>/mcp`), served outside the `/app` shell (D640). */
export const MCP_PATH = "/mcp";

/**
 * The address the product prints when no operator override is set (D653): true
 * under `next dev`, the compose stack and a `kubectl port-forward`. The chart's
 * Ingress path sets `OBSTACK_PUBLIC_MCP_ENDPOINT` (chart 0.7.0)
 * and `server/mcp-endpoint.ts` prefers it — the `ingest-endpoint.ts` D277
 * shape, never `NEXT_PUBLIC_`, never read at build time.
 */
export const MCP_LOOPBACK_ENDPOINT = "http://localhost:3000/mcp";

/** What the server calls itself in `initialize`; the version is pinned to the web package's own by a test. */
export const MCP_SERVER_NAME = "obstack";
export const MCP_SERVER_VERSION = "0.1.0";

/** D645: per KEY, at the HTTP layer, before the transport — 429 with Retry-After over the line. */
export const MCP_RATE_LIMIT = { max: 120, windowMs: 60_000 } as const;

/** D666: a key minted through MCP is named so the settings list shows where it came from. */
export const MCP_KEY_NAME_PREFIX = "mcp:";

// ------------------------------------------------------------ the tools (T2)

/** Thirteen reads over the frozen query contracts (D648) and three setup tools (D665–D667). */
export type McpToolName =
  | "query_traces"
  | "get_trace"
  | "search_logs"
  | "get_service_map"
  | "get_infrastructure"
  | "list_issues"
  | "list_metrics"
  | "get_metric_series"
  | "get_slo_status"
  | "list_incidents"
  | "get_incident"
  | "list_alerts"
  | "list_changes"
  | "get_setup_recipe"
  | "issue_ingest_key"
  | "check_arrival";

export interface McpToolSpec {
  name: McpToolName;
  /** `read` never writes; `setup` is the agent-driven integration surface (§6), and only `issue_ingest_key` mutates. */
  kind: "read" | "setup";
  description: string;
  example: string;
}

/**
 * THE registry (D647/D649): the server registers exactly these, the live page
 * lists exactly these, the docs page documents exactly these. Descriptions say
 * what a call returns and name no capability the tree lacks — no "root cause",
 * no pipelines (D646/D647).
 */
export const MCP_TOOLS: readonly McpToolSpec[] = [
  {
    name: "query_traces",
    kind: "read",
    description:
      "Search this workspace's traces by status, service, model, latency, cost, free text, span attributes and window — one page of 200 plus the exact filtered total. attributes finds what the app sent on its spans, such as a user or a session: the exact value, and a number as its text. The window goes back from now, at most 30 days. With free text it goes back at most 7 days where obstack keeps telemetry in Postgres: when that is less than you asked for, notes says from when to when was searched. Tokens and cost add up what was reported: callsWithoutTokens and callsWithoutCost count the calls they miss",
    example: 'query_traces({ status: "error", service: "checkout", rangeMs: 3600000 })',
  },
  {
    name: "get_trace",
    kind: "read",
    description:
      "One trace by id: spans across the api, agent, tool and llm layers, prompts and completions, tokens, cost, correlated logs and Kubernetes events. A token count or a cost that is not there was not reported or is not known: it is not 0. parentId names the span above; parentNotReceived lists the spans whose parent never arrived, so what called them is not known",
    example: 'get_trace({ id: "a3f8c1d92b6e407f" })',
  },
  {
    name: "search_logs",
    kind: "read",
    description:
      "Log lines with a severity floor, an exact namespace, server, service or pod, trace-only and a window — the newest 200, with the truncation stated; a line of more than 20,000 characters ends with [cut]. For older ones ask again with the same filters, after, the id of the last line you have, and nowMs. namespaces, hosts (the servers and devices), services and pods list who wrote a line in the window; with a namespace or a server, the services and pods are its own. hosts is null when listing them took too long: a shorter window lists them",
    example: 'search_logs({ minSeverity: "error", pod: "agent-worker-7d9f", rangeMs: 21600000 })',
  },
  {
    name: "get_service_map",
    kind: "read",
    description:
      "Current topology: services as nodes with per-edge rates and error percentages, and as peers the databases, queues, outside APIs and model providers they call, with calls, errors and p95 as each caller measured them",
    example: "get_service_map({})",
  },
  {
    name: "get_infrastructure",
    kind: "read",
    description:
      "Servers and the Kubernetes cluster as last reported: each server's processor, memory, fullest disk, load, traffic and uptime, and since when a quiet one is quiet; the Docker containers on them, the biggest by memory first, where a cpuPercent of 100 is one core and restarts are of the last 24 hours; nodes; pods with restarts and limits; right-sizing advice. Shares run from 0 to 1, and null was not reported: it is not 0. notListed counts what the caps left out, and notRead names what took too long to read this time. hasUnnamedServers means that some servers send no host.name and are in no list. With a server's name, that server's last 24 hours instead: now, lowest and highest, with the time of each, for its processor, memory, load, disks, traffic and containers",
    example: "get_infrastructure({ server: 'web-1' })",
  },
  {
    name: "list_issues",
    kind: "read",
    description: "Recurring errors grouped by fingerprint with counts and trends, and the total before the cap",
    example: "list_issues({})",
  },
  {
    name: "list_metrics",
    kind: "read",
    description: "This workspace's metric catalog — every name with its type, as ingested",
    example: "list_metrics({})",
  },
  {
    name: "get_metric_series",
    kind: "read",
    description:
      "A typed metric series over 1h, 6h or 24h with an aggregation, optionally grouped and filtered — an empty bucket is null, never zero",
    example:
      'get_metric_series({ metric: "http.server.request.duration", type: "histogram", range: "6h", agg: "p95", groupBy: null, filters: {} })',
  },
  {
    name: "get_slo_status",
    kind: "read",
    description: "Every objective's status, current percentage, budget burned, counts and last evaluation, and a note when its traces stopped",
    example: "get_slo_status({})",
  },
  {
    name: "list_incidents",
    kind: "read",
    description: "This workspace's incidents, newest first, with the ongoing count",
    example: "list_incidents({})",
  },
  {
    name: "get_incident",
    kind: "read",
    description:
      "One incident with its timeline stitched at read time from this workspace's alerts, change events and error traces",
    example: 'get_incident({ id: "inc_0f3a9c1e7b2d4e86" })',
  },
  {
    name: "list_alerts",
    kind: "read",
    description: "Alert rules and the most recent evaluated events, newest first",
    example: "list_alerts({ eventLimit: 50 })",
  },
  {
    name: "list_changes",
    kind: "read",
    description:
      "Deploy, config, flag, scale, secret and infra events this workspace's systems posted, newest first",
    example: "list_changes({ limit: 50 })",
  },
  {
    name: "get_setup_recipe",
    kind: "setup",
    description:
      "The exact install and configuration steps for a target — python, typescript, otel, curl, otlp, linux-server, kubernetes, docker, syslog, nginx, redis, postgres, mysql, mongodb, kafka, github-actions, claude-code, codex or n8n — with this deployment's real endpoints",
    example: 'get_setup_recipe({ target: "typescript" })',
  },
  {
    name: "issue_ingest_key",
    kind: "setup",
    description:
      "Mint an ingest key for the app being set up; needs a setup-scoped key; the token is returned once and never again",
    example: 'issue_ingest_key({ name: "checkout-api" })',
  },
  {
    name: "check_arrival",
    kind: "setup",
    description:
      "Whether telemetry has arrived, per key: accepted and dropped counts, the last event time, what was refused last and why, and the first trace's id",
    example: 'check_arrival({ keyId: "key_0011223344556677" })',
  },
];

export const MCP_TOOL_NAMES: readonly McpToolName[] = MCP_TOOLS.map((t) => t.name);

/**
 * The setup targets (D665): the quickstart's three tabs, then the connectors
 * that ship steps, in the catalog's order. GitHub Actions is one of them; its
 * recipe is still the YAML from `lib/change-types.ts` (D671).
 */
export type McpSetupTarget =
  | "python"
  | "typescript"
  | "otel"
  | "curl"
  | "otlp"
  | "linux-server"
  | "kubernetes"
  | "docker"
  | "syslog"
  | "nginx"
  | "redis"
  | "postgres"
  | "mysql"
  | "mongodb"
  | "kafka"
  | "github-actions"
  | "claude-code"
  | "codex"
  | "n8n";
export const MCP_SETUP_TARGETS: readonly McpSetupTarget[] = [
  "python",
  "typescript",
  "otel",
  "curl",
  "otlp",
  "linux-server",
  "kubernetes",
  "docker",
  "syslog",
  "nginx",
  "redis",
  "postgres",
  "mysql",
  "mongodb",
  "kafka",
  "github-actions",
  "claude-code",
  "codex",
  "n8n",
];

// ------------------------------------------------- the client setups (T5)

/** The same two placeholders the mock and the hub print — pinned equal to theirs by test. */
export const MCP_HOST_PLACEHOLDER_ENDPOINT = "<YOUR_OBSTACK_HOST>/mcp";
export const MCP_API_KEY_PLACEHOLDER = "<OBSTACK_API_KEY>";

/** How Claude Code exposes the prompt (D664/D668): dynamic discovery, `/mcp__<server>__<prompt>`. */
export const MCP_SETUP_COMMAND = "/mcp__obstack__setup";

export interface McpClientSetup {
  id: "claude-code" | "claude-desktop" | "cursor";
  label: string;
  snippet: string;
}

/**
 * The three client setups (D654), rendered from a REAL endpoint on the live
 * page and from the host placeholder in the docs — the same three ids, in the
 * same order, as the mock's frozen `mcpSetup`; the token is always the
 * placeholder, because no page prints a token (D98).
 */
export function mcpClientSetups(endpoint: string): McpClientSetup[] {
  const header = `Authorization: Bearer ${MCP_API_KEY_PLACEHOLDER}`;
  const json = (indent: string) =>
    `{\n${indent}"mcpServers": {\n${indent}  "obstack": {\n${indent}    "url": "${endpoint}",\n${indent}    "headers": { "${header.split(": ")[0]}": "${header.split(": ")[1]}" }\n${indent}  }\n${indent}}\n}`;
  return [
    {
      id: "claude-code",
      label: "Claude Code",
      snippet: `claude mcp add --transport http obstack ${endpoint} \\\n  --header "${header}"`,
    },
    { id: "claude-desktop", label: "Claude Desktop", snippet: json("") },
    { id: "cursor", label: "Cursor", snippet: json("") },
  ];
}

// ----------------------------------------------------------- the prompt (T2)

export interface McpPromptArgument {
  name: string;
  description: string;
  required: boolean;
}

export interface McpPromptSpec {
  name: string;
  description: string;
  arguments: readonly McpPromptArgument[];
  /** The procedure, one step per entry — the server sends these as the prompt's message and the docs page renders the same list (D668). */
  steps: readonly string[];
}

/**
 * The one prompt (D668). Claude Code exposes it as `/mcp__obstack__setup`; the
 * agent's own file tools do the editing, obstack does none of it (D664).
 *
 * It treats the key the way `lib/integrate-guide.ts` does, the page behind the
 * other prompt: the user puts it in their env file and the agent never sees it.
 * A setup-scoped key is the one way around that, and the step says what it costs.
 */
export const MCP_PROMPTS: readonly McpPromptSpec[] = [
  {
    name: "setup",
    description:
      "Set obstack up in this repository: pick the target, get the recipe, have the user put an ingest key in their env file, apply the recipe, run the app and confirm the first trace arrived",
    arguments: [
      {
        name: "target",
        description: "python, typescript, otel, curl, otlp, linux-server, kubernetes, docker, syslog, nginx, redis, postgres, mysql, mongodb, kafka, github-actions, claude-code, codex or n8n — omit to pick from the repository",
        required: false,
      },
      {
        name: "service",
        description: "the service name to report under — omit to derive one from the repository",
        required: false,
      },
    ],
    steps: [
      "Inspect this repository yourself and pick the setup target: `python` or `typescript` when the app sends no OpenTelemetry yet, `otel` when it already does, `otlp` for a plain exporter, `linux-server`, `kubernetes` or `docker` for the collector, `github-actions` to record deploys, `curl` to send one test trace without any app. When the user asks for one of these by name, the target is `redis`, `postgres`, `mysql`, `mongodb` or `kafka` for a server's own metrics, `nginx` for its logs and metrics, `syslog` for the logs of routers, firewalls and other devices, `claude-code` or `codex` for what a coding agent costs, and `n8n` for the runs of its workflows. obstack reads none of your files.",
      "Call `get_setup_recipe` with that target. The recipe carries this deployment's real endpoints, and a placeholder where the key goes.",
      "Have the user put an ingest key in place. Ask them to issue one in Settings → API keys, with the scope `ingest`, and to write it into their env file or secret store themselves; name the file and the line. Never ask them to paste it to you, and do not open or print that file. If you are connected with a setup-scoped key you can call `issue_ingest_key` instead: tell the user that the new key then comes back into this conversation and stays in its history, and write it to the env file and nowhere else. Never commit the key: check that git ignores the env file.",
      "Apply the recipe: its set-up lines run first, after the env file is loaded and above every other import; the OTEL variables and the service name exactly as the recipe spells them; the placeholder stays in any example file.",
      "Run the app, exercise one request, then call `check_arrival` up to twelve times, five seconds apart. It lists the workspace's keys by name. When the new key's last event time moves, call `get_trace` on the first trace's id and show the layers that landed.",
      "If nothing arrives, look at the new key's last refusal in `check_arrival`. If there is one, records did arrive and obstack refused them: report its note and its reason, and correct what is sent. If there is none, check two things: the endpoint is reachable from where the app runs, and the app was started with the env file that holds the key.",
    ],
  },
];

// -------------------------------------------------------- the sentences (T2)

/** D666: what a `read`-scoped caller hears from `issue_ingest_key` — a refusal, not a 401. */
export const MCP_CANNOT_MINT_SENTENCE =
  "this key cannot issue keys — connect with a setup-scoped key from Settings → API keys";

/** D655: the one sentence the live page and the docs say about what is not kept. */
export const MCP_NO_CALL_LOG_SENTENCE = "obstack does not record agent calls";
