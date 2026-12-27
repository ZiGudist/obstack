import { appHref, appHost } from "./app-href";
import { SDK_INSTALL } from "@/components/onboarding/snippets";
import { INTEGRATE_PATH } from "./agent-prompt";
import { DISCORD_URL, GITHUB_URL } from "./community";
import { legalPagesLive } from "./legal";
import { PRICED_MODELS } from "./llm-prices";
import { COMPANY_FROM_USD, HOSTED_PLANS, yearlyPrice } from "./plans";
import { siteOrigin } from "./site";

/** A docs section, with what `llms.txt` says about each page. */
export interface LlmsSection {
  readonly section: string;
  readonly pages: readonly { title: string; description?: string; path: string }[];
}

/**
 * `/llms.txt` (llmstxt.org): what obstack is and where each page is, as one short
 * text for an AI assistant that would otherwise have to guess from the menus.
 *
 * The list is the docs manifest, with each page's own title and description, so it
 * cannot fall behind the docs. The words above it are the only ones written here,
 * and `landing-fence.test.ts` reads this file for claims the product cannot keep.
 *
 * Links are absolute on the website and relative on every other build, so a copy
 * that somebody runs points at its own docs and never at ours.
 */
export function llmsTxt(sections: readonly LlmsSection[], legal = legalPagesLive()): string {
  const site = siteOrigin() ?? "";
  const link = (page: { title: string; description?: string; path: string }) =>
    `- [${page.title}](${site}${page.path})${page.description ? `: ${page.description}` : ""}`;
  const host = appHost();
  // The running app serves the guide, and only it knows the address telemetry goes to.
  const guide = host ? appHref(INTEGRATE_PATH) : `${site}${INTEGRATE_PATH}`;

  return [
    "# obstack",
    "",
    "> Open-source observability for infrastructure and AI agents. obstack keeps the logs, metrics and traces of " +
      "servers, containers and Kubernetes clusters, and joins API calls, agent steps, tool calls, LLM calls and pods " +
      "into one trace. Built on OpenTelemetry.",
    "",
    "- It takes standard OpenTelemetry (OTLP) traces, logs and metrics. An app that already sends OpenTelemetry needs " +
      "three settings and no code change.",
    "- For infrastructure, with no AI involved: nodes, pods, restarts and limits of a Kubernetes cluster, container " +
      "logs, metrics of Linux servers, NGINX, Redis, PostgreSQL, MySQL, MongoDB and Kafka, a service map drawn from traces, " +
      "dashboards, and alerts to Slack or a webhook on a threshold or when data stops.",
    "- It stores prompts, completions, tokens and cost on the same trace as the request, the agent's steps, the pod it " +
      "ran on and that request's container logs.",
    "- It serves a read-only MCP endpoint, so a coding agent can read the traces.",
    "- The core is AGPL-3.0 and the SDKs are Apache-2.0. Running it yourself is free, with Docker or Kubernetes.",
    ...(host ? [`- There is a hosted version at ${host}, with a free plan.`] : []),
    `- The SDKs install from a release on GitHub, not by name from PyPI or npm. Python: \`${SDK_INSTALL.python}\`. ` +
      `Node.js: \`${SDK_INSTALL.typescript}\`. The package called obstack on PyPI is somebody else's.`,
    "",
    "## Start",
    "",
    `- [Setup guide for coding agents](${guide}): The steps an agent follows to add obstack to a project.`,
    `- [Source code](${GITHUB_URL})`,
    `- [Discord](${DISCORD_URL})`,
    ...sections.flatMap(({ section, pages }) => ["", `## ${section}`, "", ...pages.map(link)]),
    "",
    "## About obstack",
    "",
    link({
      title: "Pricing",
      description: `The hosted version costs $${HOSTED_PLANS.free.priceUsd} on Free, $${HOSTED_PLANS.pro.priceUsd} a month on Pro and $${HOSTED_PLANS.scale.priceUsd} on Scale. Paid for a whole year it is $${yearlyPrice(HOSTED_PLANS.pro.priceUsd).toLocaleString("en-US")} and $${yearlyPrice(HOSTED_PLANS.scale.priceUsd).toLocaleString("en-US")}. A company that needs more than Scale, or a licence other than the AGPL, agrees it with us, from $${COMPANY_FROM_USD} a month. What each includes, and what happens at a limit.`,
      path: "/pricing",
    }),
    link({
      title: "LLM cost calculator",
      description: `What a model call, a request, a day and a month cost, with the prices of models from ${PRICED_MODELS.map(({ name }) => name).join(", ")}.`,
      path: "/llm-cost-calculator",
    }),
    link({ title: "Contact", description: "Questions, faults and security reports.", path: "/contact" }),
    link({ title: "Changelog", path: "/changelog" }),
    link({ title: "Status", path: "/status" }),
    ...(legal
      ? [
          link({ title: "Terms", description: "The terms of the hosted version.", path: "/terms" }),
          link({ title: "Privacy", description: "What the website and the hosted version store.", path: "/privacy" }),
        ]
      : []),
    "",
  ].join("\n");
}
