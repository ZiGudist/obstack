/** What a plan includes, in the numbers a visitor compares. */
export interface PlanNumbers {
  priceUsd: number;
  events: number;
  series: number;
  retentionDays: number;
  explainRuns: number;
}

/**
 * The two hosted plans, for the pages that sell them. The product itself reads the
 * `plans` table in Postgres and never this file. `app/landing-fence.test.ts` (a) holds
 * these numbers, the front page and the docs page to that table's migrations.
 */
export const HOSTED_PLANS: Record<"free" | "pro", PlanNumbers> = {
  free: { priceUsd: 0, events: 50_000, series: 3_000, retentionDays: 7, explainRuns: 20 },
  pro: { priceUsd: 49, events: 1_000_000, series: 25_000, retentionDays: 30, explainRuns: 200 },
};
