/**
 * THE changelog manifest (D320, applied to the changelog by D323) — the source
 * of truth for which release notes exist.
 *
 * Same rule as `src/content/docs/manifest.ts`, for the same reason: no module
 * that ships reads the filesystem. `/changelog` is a static route today, but
 * "static today" is not a property anything enforces, and the docs mechanism
 * this borrows from mounts inside a layout that is dynamic in live mode. One
 * shape for both means there is no second convention to get wrong later.
 * `src/lib/docs/changelog.test.ts` walks `src/content/changelog/*.mdx` with
 * `fs` at TEST time and fails if this list and the directory ever disagree in
 * either direction (D206 mirror shape).
 *
 * ORDER HERE IS NOT RENDER ORDER, and that is deliberate. The page renders
 * newest-first by sorting on each entry's `frontmatter.date` (D323), so this
 * list is kept OLDEST-first: if it were written in render order, a broken
 * comparator would still produce the right page and no test could tell the
 * difference. Listing it the other way round means the sort is exercised
 * every time the page is built.
 *
 * ADDING AN ENTRY (the whole procedure):
 *   1. create `src/content/changelog/YYYY-MM-DD-slug.mdx`, where the date is
 *      the master merge date of the PR that made the entry TRUE — see
 *      `README.md` beside this file, which is where the date rule lives;
 *   2. add its slug here.
 * Doing either half alone turns `changelog.test.ts` red, which is the point.
 */

/** A release note's address: the file's name under `src/content/changelog/`, without `.mdx`. */
export interface ChangelogManifestEntry {
  /** `YYYY-MM-DD-slug` — the date prefix must equal the file's `frontmatter.date`. */
  readonly slug: string;
}

export const changelogManifest: readonly ChangelogManifestEntry[] = [
  { slug: "2026-08-16-traces-carry-their-logs" },
  { slug: "2026-08-17-logs-explorer" },
  { slug: "2026-08-20-connections-hub" },
  { slug: "2026-08-20-explain-this-trace" },
  { slug: "2026-09-21-account-page-and-workspace-switcher" },
  { slug: "2026-12-24-alerts-when-data-stops" },
  { slug: "2026-12-24-logs-say-their-service" },
  { slug: "2026-12-24-more-connectors" },
  { slug: "2026-12-24-names-and-prices" },
  { slug: "2026-12-24-no-silent-drops" },
  { slug: "2026-12-24-prometheus-metrics" },
  { slug: "2026-12-24-python-streams" },
  { slug: "2026-12-24-slos-say-when-traces-stop" },
  { slug: "2026-12-24-three-looks" },
  { slug: "2026-12-24-typescript-streams-and-es-modules" },
  { slug: "2026-12-24-who-called-whom" },
  { slug: "2026-12-25-a-page-for-each-server" },
  { slug: "2026-12-25-alert-rules-not-checked" },
  { slug: "2026-12-25-alerts-for-each-server" },
  { slug: "2026-12-25-alerts-on-log-lines" },
  { slug: "2026-12-25-anthropic-beta-in-typescript" },
  { slug: "2026-12-25-counters-on-a-slow-database" },
  { slug: "2026-12-25-databases-on-the-map" },
  { slug: "2026-12-25-docker-containers" },
  { slug: "2026-12-25-events-that-will-not-last" },
  { slug: "2026-12-25-explain-reads-errors-first" },
  { slug: "2026-12-25-exponential-histograms" },
  { slug: "2026-12-25-faster-metric-charts" },
  { slug: "2026-12-25-filter-charts" },
  { slug: "2026-12-25-first-ten-minutes" },
  { slug: "2026-12-25-free-plan-series-limit" },
  { slug: "2026-12-25-helm-collector-rights" },
  { slug: "2026-12-25-helm-without-plans" },
  { slug: "2026-12-25-infrastructure-on-a-phone" },
  { slug: "2026-12-25-infrastructure-shows-its-list-first" },
  { slug: "2026-12-25-kubernetes-card" },
  { slug: "2026-12-25-large-fleets" },
  { slug: "2026-12-25-last-has-one-meaning" },
  { slug: "2026-12-25-logs-by-server" },
  { slug: "2026-12-25-logs-from-loki-agents" },
  { slug: "2026-12-25-map-and-users-on-postgres" },
  { slug: "2026-12-25-metric-charts-end-right" },
  { slug: "2026-12-25-namespaces-and-memory-limits" },
  { slug: "2026-12-25-nextjs-model-calls" },
  { slug: "2026-12-25-older-log-lines" },
  { slug: "2026-12-25-one-wrong-time" },
  { slug: "2026-12-25-pricing-and-contact-pages" },
  { slug: "2026-12-25-pro-pay-and-cancel" },
  { slug: "2026-12-25-programs-end-in-time" },
  { slug: "2026-12-25-prometheus-exporters" },
  { slug: "2026-12-25-prometheus-remote-write" },
  { slug: "2026-12-25-refused-records-say-why" },
  { slug: "2026-12-25-sdks-install-with-one-command" },
  { slug: "2026-12-25-servers" },
  { slug: "2026-12-25-servers-on-the-overview" },
  { slug: "2026-12-25-service-map-callers-left" },
  { slug: "2026-12-25-syslog" },
  { slug: "2026-12-25-tables-with-room" },
  { slug: "2026-12-25-vercel-ai-streams" },
  { slug: "2026-12-25-which-one-stopped" },
  { slug: "2026-12-26-long-charts-are-fast" },
  { slug: "2026-12-26-scale-plan" },
  { slug: "2026-12-26-signing-in-and-first-log-line" },
  { slug: "2026-12-26-text-search-says-how-far-it-went" },
  { slug: "2026-12-26-when-pro-ends" },
  { slug: "2026-12-26-yearly-prices" },
  { slug: "2026-12-27-agent-tickets" },
  { slug: "2026-12-27-ai-framework-guides" },
  { slug: "2026-12-27-attribute-names" },
  { slug: "2026-12-27-colored-log-levels" },
  { slug: "2026-12-27-company-plan" },
  { slug: "2026-12-27-company-sign-in" },
  { slug: "2026-12-27-cost-by-user" },
  { slug: "2026-12-27-find-traces-by-user" },
  { slug: "2026-12-27-horus" },
  { slug: "2026-12-27-horus-linear" },
  { slug: "2026-12-27-horus-refused-changes" },
  { slug: "2026-12-27-linear" },
  { slug: "2026-12-27-llm-cost-calculator" },
  { slug: "2026-12-27-long-prompts-cost-more" },
  { slug: "2026-12-27-look-back" },
  { slug: "2026-12-27-memory-kills" },
  { slug: "2026-12-27-more-framework-guides" },
  { slug: "2026-12-27-n8n" },
  { slug: "2026-12-27-nginx-mysql-and-the-journal" },
  { slug: "2026-12-27-sessions" },
  { slug: "2026-12-27-stack-traces" },
  { slug: "2026-12-27-terms-and-privacy" },
  { slug: "2026-12-27-whats-new" },
  { slug: "2026-12-28-clearer-text" },
  { slug: "2026-12-28-horus-slack" },
  { slug: "2026-12-28-litellm-codex" },
  { slug: "2026-12-28-mit-licence" },
  { slug: "2026-12-28-n8n-in-the-demo" },
  { slug: "2026-12-28-scheduled-jobs" },
  { slug: "2026-12-28-several-n8n" },
  { slug: "2026-12-28-start-with-n8n" },
  { slug: "2026-12-29-install-without-a-build" },
  { slug: "2026-12-29-security-review" },
  { slug: "2026-12-29-self-hosting-first" },
];
