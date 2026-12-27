/** What a plan includes, in the numbers a visitor compares. */
export interface PlanNumbers {
  priceUsd: number;
  events: number;
  series: number;
  retentionDays: number;
  explainRuns: number;
}

/**
 * The three hosted plans, for the pages that sell them. The product itself reads the
 * `plans` table in Postgres and never this file. `app/landing-fence.test.ts` (a) holds
 * these numbers, the front page and the docs page to that table's migrations.
 */
export const HOSTED_PLANS: Record<"free" | "pro" | "scale", PlanNumbers> = {
  free: { priceUsd: 0, events: 50_000, series: 3_000, retentionDays: 7, explainRuns: 20 },
  pro: { priceUsd: 49, events: 1_000_000, series: 25_000, retentionDays: 30, explainRuns: 200 },
  scale: { priceUsd: 199, events: 5_000_000, series: 50_000, retentionDays: 30, explainRuns: 1_000 },
};

/**
 * What a whole year costs when it is paid at once: ten months. So "two months free" is
 * true on every page that says it. The `plans` table has the monthly price only.
 */
export const yearlyPrice = (monthUsd: number) => 10 * monthUsd;

/** 50,000 as "50k" and 5,000,000 as "5M", where the whole number has no room. */
export const shortNumber = (value: number) =>
  value >= 1_000_000 ? `${value / 1_000_000}M` : value >= 1_000 ? `${value / 1_000}k` : String(value);

/** Where the price of a company's own agreement starts. Its limits are agreed one by one, so they are in no table. */
export const COMPANY_FROM_USD = 499;
/** How many fixes Horus prepares for a company in a month. It is the number to pass to `deploy/vercel/company-plan.sql`. */
export const COMPANY_FIXES = 20;
