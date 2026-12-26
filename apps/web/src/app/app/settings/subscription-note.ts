import type { SubscriptionDates } from "@/server/billing";
import { utcDate } from "@/server/usage";

/**
 * What the plan card says about the subscription that pays for the plan: when it
 * renews, or that it was cancelled and when it ends, and what happens then.
 *
 * It is one text for a plan that is paid by the month and one that is paid by the year,
 * because our row doesn't say which it is: the date does.
 *
 * The dates are copies of Polar's, as fresh as the last time the two were compared.
 * So a renewal date that has passed is not said, and an end that has passed is said
 * as one: the workspace is on Free once Polar confirms it, and not by this clock.
 */
export function subscriptionNote({
  planName,
  renewsAt,
  endsAt,
  retentionAfterDays,
  now,
}: SubscriptionDates & {
  planName: string;
  /** How long the free plan keeps data, from the catalog. */
  retentionAfterDays: number | null;
  now: Date;
}): string {
  const cleanUp =
    retentionAfterDays === null
      ? "."
      : `, and the daily clean-up deletes data older than ${retentionAfterDays} days.`;

  if (endsAt && endsAt <= now) {
    return (
      `${planName} was cancelled, and the time you paid for ended on ${utcDate(endsAt)} (UTC). ` +
      `Once Polar confirms it, the workspace is on Free${cleanUp}`
    );
  }
  if (endsAt) {
    return (
      `${planName} was cancelled. It stays until ${utcDate(endsAt)} (UTC), the end of the time you paid for. ` +
      `Then the workspace is on Free${cleanUp}`
    );
  }
  const renews =
    renewsAt && renewsAt > now
      ? `${planName} renews on ${utcDate(renewsAt)} (UTC), and keeps renewing until you cancel.`
      : `${planName} keeps renewing until you cancel.`;
  return `${renews} After you cancel, it stays until the end of the time you paid for. Then the workspace is on Free${cleanUp}`;
}
