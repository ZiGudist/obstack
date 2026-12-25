import "server-only";

/**
 * Do plans limit anything here? `OBSTACK_BILLING_MODE=off` is the self-hosted
 * answer, no: there is nothing to buy, so no quota, no meter, no banner and no
 * checkout, and one retention for every workspace. Ingest reads the same two
 * variables (`services/ingest/internal/config`), because it is what samples and
 * deletes.
 *
 * It is not in `billing/` because the usage and Explain readers ask it on every
 * page, and that barrel brings the Polar SDK with it.
 */
export function plansApply(): boolean {
  return process.env.OBSTACK_BILLING_MODE !== "off";
}

/**
 * What a surface says where it would name the plan: "30d retained on this
 * install", "older than the 30 days this install retains".
 */
export const NO_PLAN_NAME = "this install";

/**
 * How many active metric series a workspace may have where no plan applies, mirrored
 * from `DefaultSeriesCap` in `services/ingest/internal/mapping/metrics.go`, which
 * enforces it. Two languages, one number, stated in both because a Go constant cannot
 * be imported (series-cap.parity.test.ts holds them together). Where plans apply it is
 * the plan's `series_limit`, which both read from Postgres.
 */
export const SERIES_CAP = 25_000;

const DEFAULT_RETENTION_DAYS = 30;
/** The outer bound the storage itself enforces, whatever the sweep is told. */
const MAX_RETENTION_DAYS = 90;

/** The install's one retention, read only where plans do not apply. */
export function installRetentionDays(): number {
  const raw = process.env.OBSTACK_RETENTION_DAYS?.trim();
  if (!raw) return DEFAULT_RETENTION_DAYS;
  const days = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (!(days >= 1 && days <= MAX_RETENTION_DAYS)) {
    throw new Error(
      `OBSTACK_RETENTION_DAYS must be a whole number of days from 1 to ${MAX_RETENTION_DAYS}, got "${raw}"`,
    );
  }
  return days;
}
