/**
 * THE docs manifest (D320) — the source of truth for what pages exist, what
 * order they are in, and which section they belong to.
 *
 * Why a hand-written list rather than a filesystem walk: `/app/docs/*` renders
 * PER REQUEST in the live image, because `app/app/layout.tsx:110-112` calls
 * `connection()` and resolves a session before the shell renders. A page that
 * discovered its siblings with `fs` would therefore be doing a directory walk
 * on every request inside a container whose working tree is a traced
 * `.next/standalone` copy — the one shape NX3 never measured. So no module
 * that ships reads the filesystem: this array is the whole index, it compiles
 * into the bundle, and `src/lib/docs/docs.test.ts` walks the tree with `fs` at
 * TEST time and fails if the two ever disagree in either direction (D206
 * mirror shape).
 *
 * NAV ORDER IS ARRAY ORDER. Sections are grouped in first-appearance order,
 * and the entries inside a section keep the order they have here — there is no
 * `order:` field to drift out of sync with the list it sorts.
 *
 * ADDING A PAGE (the whole procedure):
 *   1. create `src/content/docs/<slug>/index.mdx` — see `README.md` beside this
 *      file for the frontmatter contract;
 *   2. add one entry here, in the position it should appear in the nav.
 * Doing either half alone turns `docs.test.ts` red, which is the point.
 */

/** A page's address: the URL segments after the mount, `[]` for the index. */
export interface DocsManifestEntry {
  /** `[]` → `/docs`; `["quickstart"]` → `/docs/quickstart`. */
  readonly slug: readonly string[];
  /** The nav heading this page files under. Grouped in first-appearance order. */
  readonly section: string;
}

export const docsManifest: readonly DocsManifestEntry[] = [
  { slug: [], section: "Start here" },
  { slug: ["quickstart"], section: "Quickstart" },
  { slug: ["sdks", "typescript"], section: "SDKs" },
  { slug: ["sdks", "python"], section: "SDKs" },
  { slug: ["sdks", "bring-your-own-otel"], section: "SDKs" },
  { slug: ["self-hosting", "install"], section: "Self-hosting" },
  { slug: ["self-hosting", "docker-compose"], section: "Self-hosting" },
  { slug: ["self-hosting", "helm-chart"], section: "Self-hosting" },
  { slug: ["connectors", "overview"], section: "Connectors" },
  { slug: ["connectors", "nginx"], section: "Connectors" },
  { slug: ["connectors", "redis"], section: "Connectors" },
  { slug: ["connectors", "postgres"], section: "Connectors" },
  { slug: ["connectors", "mysql"], section: "Connectors" },
  { slug: ["connectors", "mongodb"], section: "Connectors" },
  { slug: ["connectors", "kafka"], section: "Connectors" },
  { slug: ["connectors", "github-actions"], section: "Connectors" },
  { slug: ["connectors", "claude-code"], section: "Connectors" },
  { slug: ["connectors", "codex"], section: "Connectors" },
  { slug: ["connectors", "vercel-log-drains"], section: "Connectors" },
  { slug: ["connectors", "aws-cloudwatch"], section: "Connectors" },
  { slug: ["connectors", "gcp-logging"], section: "Connectors" },
  { slug: ["connectors", "azure-monitor"], section: "Connectors" },
  { slug: ["connectors", "railway"], section: "Connectors" },
  { slug: ["connectors", "flyio"], section: "Connectors" },
  { slug: ["connectors", "render"], section: "Connectors" },
  { slug: ["connectors", "heroku"], section: "Connectors" },
  { slug: ["connectors", "supabase"], section: "Connectors" },
  { slug: ["connectors", "cloudflare-workers"], section: "Connectors" },
  { slug: ["frameworks", "langchain"], section: "AI frameworks" },
  { slug: ["frameworks", "llamaindex"], section: "AI frameworks" },
  { slug: ["frameworks", "openai-agents"], section: "AI frameworks" },
  { slug: ["frameworks", "crewai"], section: "AI frameworks" },
  { slug: ["frameworks", "vercel-ai-sdk"], section: "AI frameworks" },
  { slug: ["frameworks", "mastra"], section: "AI frameworks" },
  { slug: ["frameworks", "pydantic-ai"], section: "AI frameworks" },
  { slug: ["frameworks", "google-adk"], section: "AI frameworks" },
  { slug: ["gateways", "openrouter"], section: "AI gateways" },
  { slug: ["gateways", "aws-bedrock"], section: "AI gateways" },
  { slug: ["gateways", "azure-ai-foundry"], section: "AI gateways" },
  { slug: ["gateways", "litellm"], section: "AI gateways" },
  { slug: ["gateways", "vercel-ai-gateway"], section: "AI gateways" },
  { slug: ["coding-agents"], section: "Agents" },
  { slug: ["mcp"], section: "Agents" },
  { slug: ["agent"], section: "Features" },
  { slug: ["horus"], section: "Features" },
  { slug: ["explain"], section: "Features" },
  { slug: ["retention"], section: "Features" },
  { slug: ["guides", "trace-ai-agents"], section: "Guides" },
  { slug: ["guides", "failed-agent-run"], section: "Guides" },
  { slug: ["guides", "llm-cost-per-request"], section: "Guides" },
  { slug: ["guides", "find-traces-by-user"], section: "Guides" },
  { slug: ["guides", "sessions"], section: "Guides" },
  { slug: ["guides", "n8n"], section: "Guides" },
  { slug: ["guides", "cron-jobs"], section: "Guides" },
  { slug: ["guides", "monitor-kubernetes"], section: "Guides" },
  { slug: ["guides", "docker-logs"], section: "Guides" },
  { slug: ["guides", "linux-server"], section: "Guides" },
  { slug: ["guides", "systemd-journal"], section: "Guides" },
  { slug: ["guides", "docker-containers"], section: "Guides" },
  { slug: ["guides", "exit-code-137"], section: "Guides" },
  { slug: ["guides", "linux-memory"], section: "Guides" },
  { slug: ["guides", "disk-full"], section: "Guides" },
  { slug: ["guides", "prometheus-exporters"], section: "Guides" },
  { slug: ["guides", "loki-agents"], section: "Guides" },
  { slug: ["guides", "syslog"], section: "Guides" },
  { slug: ["guides", "opentelemetry-postgres"], section: "Guides" },
  { slug: ["compare", "langfuse"], section: "Compare" },
  { slug: ["compare", "langsmith"], section: "Compare" },
  { slug: ["compare", "arize-phoenix"], section: "Compare" },
  { slug: ["compare", "datadog"], section: "Compare" },
  { slug: ["compare", "grafana"], section: "Compare" },
  { slug: ["compare", "signoz"], section: "Compare" },
  { slug: ["compare", "helicone"], section: "Compare" },
  { slug: ["billing-and-plans"], section: "Plans" },
  { slug: ["accounts-and-access"], section: "Account" },
  { slug: ["single-sign-on"], section: "Account" },
  { slug: ["what-obstack-does-not-do"], section: "Absences" },
];
