/** Every page of the app by name: what search lists, and what can be asked for in words. */
export interface AppPage {
  label: string;
  hint: string;
  href: string;
  /** Other names people use for it. */
  also?: string[];
}

export const pages: AppPage[] = [
  { label: "Agent", hint: "page", href: "/app/agent", also: ["conversations", "my conversations"] },
  { label: "Overview", hint: "page", href: "/app", also: ["home", "home page"] },
  { label: "Dashboards", hint: "page", href: "/app/dashboards", also: ["dashboard"] },
  { label: "Service map", hint: "page", href: "/app/map", also: ["map", "topology"] },
  { label: "Service catalog", hint: "page", href: "/app/services", also: ["services", "catalog"] },
  { label: "Traces", hint: "page", href: "/app/traces", also: ["runs", "all traces"] },
  { label: "Explore metrics", hint: "page", href: "/app/explore", also: ["metrics", "explore"] },
  { label: "Trace diff", hint: "page", href: "/app/traces/diff", also: ["compare traces"] },
  { label: "Logs", hint: "page", href: "/app/logs" },
  { label: "Issues", hint: "page", href: "/app/issues" },
  { label: "Pipelines", hint: "planned", href: "/app/pipelines" },
  { label: "Alerts", hint: "page", href: "/app/alerts", also: ["alert rules"] },
  { label: "On-call", hint: "planned", href: "/app/oncall", also: ["on call schedule"] },
  { label: "Incidents", hint: "page", href: "/app/incidents" },
  { label: "Horus", hint: "page", href: "/app/horus", also: ["fixes", "fix requests", "pull requests"] },
  { label: "Changes", hint: "page", href: "/app/changes", also: ["deploys", "deployments"] },
  { label: "Infrastructure", hint: "page", href: "/app/infra", also: ["infra", "servers", "hosts", "pods", "nodes"] },
  { label: "Docs", hint: "page", href: "/app/docs", also: ["documentation"] },
  { label: "Security", hint: "planned", href: "/app/security" },
  { label: "Status page", hint: "public", href: "/status" },
  { label: "SLOs", hint: "page", href: "/app/slos", also: ["slo", "objectives", "error budgets"] },
  { label: "Costs", hint: "page", href: "/app/costs", also: ["cost", "spend"] },
  { label: "Users", hint: "page", href: "/app/users" },
  { label: "Sessions", hint: "page", href: "/app/sessions", also: ["session", "chat sessions"] },
  { label: "Connections", hint: "page", href: "/app/connections", also: ["sources"] },
  { label: "MCP server", hint: "page", href: "/app/mcp", also: ["mcp"] },
  { label: "Evals", hint: "planned", href: "/app/evals", also: ["evaluations"] },
  { label: "Quickstart", hint: "page", href: "/app/onboarding", also: ["setup", "onboarding"] },
  { label: "Settings", hint: "page", href: "/app/settings" },
  { label: "Account", hint: "page", href: "/app/account", also: ["my account", "profile"] },
  { label: "Errors only", hint: "filter", href: "/app/traces?status=error", also: ["errors", "failed traces", "failed runs"] },
  { label: "Slow traces (>5s)", hint: "filter", href: "/app/traces?minMs=5000", also: ["slow traces", "slow runs"] },
];

const plain = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

/** Whether this server has a page. Horus is the only one that can be off (`server/fixes/switch.ts`). */
export const hasPage = (href: string, fixes: boolean): boolean => fixes || href !== "/app/horus";

export const pagesOf = (fixes: boolean): AppPage[] => pages.filter(({ href }) => hasPage(href, fixes));

const byName = new Map(pages.flatMap((page) => [page.label, ...(page.also ?? [])].map((name) => [plain(name), page] as const)));

const ASKED = /^(?:(?:please|can you|could you|now) )?(?:show|open|go to|take me to|bring up|pull up|switch to)(?: me)?(?: (?:the|my|our))? (.+?)(?: (?:page|screen|please))*$/;

/**
 * The page a request names, or null when it asks for more than a page. The whole
 * name has to match: "show me costs" is a page, "show me what costs the most" is
 * a question, and a question must reach the agent.
 */
export function pageAsked(text: string, fixes: boolean): AppPage | null {
  const said = plain(text);
  const page = byName.get(ASKED.exec(said)?.[1] ?? said);
  return page && pagesOf(fixes).includes(page) ? page : null;
}
