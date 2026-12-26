import "server-only";
import type { WebhookEvent } from "./types";

/**
 * D169's consumed set, as one table and one total function. Both
 * implementations verify a signature and then hand the payload here, so the
 * question "what does obstack do with a `subscription.past_due`?" has exactly
 * one answer and it is readable in one place.
 *
 * The rule that shapes everything below: a signature we accepted is a delivery
 * we ACK. An event we have no work for is `none` and gets a 200 — not a 4xx,
 * because Polar retries an unACKed delivery ten times with backoff, and there
 * is nothing to retry.
 *
 * Total over hostile input by construction (D68): the payload arrives as parsed
 * JSON of a shape we did not author, so every field read below is guarded and
 * anything unrecognised falls through to `none`. Nothing here trusts the body
 * for authorization either — see `workspaceOf` for where the workspace comes
 * from and why nobody outside can set it.
 *
 * The field names are Polar's own, as they arrive on the wire. The fake signs
 * bodies of the same shape.
 */

/**
 * After any of these somebody may be paying. WHAT for is not read from here: the
 * delivery is a doorbell, and the plan is the product that Polar names when it is
 * asked (`polar.ts`). A change of plan arrives as `subscription.updated`.
 */
const SUBSCRIPTION_ACTIVE = new Set([
  "subscription.created",
  "subscription.updated",
  "subscription.active",
  "subscription.uncanceled",
]);

/**
 * And these two can put a workspace back on `free`. `subscription.past_due` is deliberately
 * in NEITHER set: Polar is the merchant of record and owns dunning, so a past-due
 * subscription keeps its entitlements and the revocation that follows — if it
 * follows — is the cutoff (D169).
 */
const SUBSCRIPTION_ENDED = new Set(["subscription.canceled", "subscription.revoked"]);

/** A field read that survives any shape, including `null` prototypes and arrays. */
function field(source: unknown, name: string): unknown {
  if (!source || typeof source !== "object") return undefined;
  return (source as Record<string, unknown>)[name];
}

const stringField = (source: unknown, name: string): string | null => {
  const value = field(source, name);
  return typeof value === "string" && value ? value : null;
};

/**
 * Which workspace a checkout or a subscription belongs to.
 *
 * The checkout's own metadata decides, and Polar copies it onto the subscription
 * the checkout creates. Only our access token can write it. The customer's
 * external id is the second choice and not the first, because Polar may attach a
 * checkout to a customer it already knows by EMAIL, and that customer keeps the
 * external id it was made with. Someone who pays for a second workspace with the
 * address they used for the first is then the first workspace's customer, and
 * going by the customer would upgrade the wrong one, or none.
 */
export function workspaceOf(source: unknown): string | null {
  return (
    stringField(field(source, "metadata"), "workspace_id") ??
    stringField(source, "external_customer_id") ??
    stringField(field(source, "customer"), "external_id")
  );
}

/**
 * The validated payload → what we do about it. Callers pass whatever their
 * verifier returned; the SDK's `validateEvent` and the fake's HMAC path produce
 * the same two fields (`type`, `data`), which is the only overlap this needs.
 */
export function normalizeWebhook(payload: unknown): WebhookEvent {
  const type = stringField(payload, "type") ?? "";
  const data = field(payload, "data");

  if (type === "checkout.updated") {
    const checkoutId = stringField(data, "id");
    const workspaceId = workspaceOf(data);
    // A checkout that names no workspace is not one of ours — there is nothing
    // to write a plan onto, so it is an ACK and nothing else.
    if (checkoutId && workspaceId) {
      return {
        consumed: "checkout",
        type,
        checkoutId,
        workspaceId,
        succeeded: stringField(data, "status") === "succeeded",
      };
    }
    return { consumed: "none", type };
  }

  const active = SUBSCRIPTION_ACTIVE.has(type);
  if (active || SUBSCRIPTION_ENDED.has(type)) {
    const subscriptionId = stringField(data, "id");
    const workspaceId = workspaceOf(data);
    if (subscriptionId && workspaceId) {
      return {
        consumed: "plan",
        type,
        workspaceId,
      };
    }
    // Somebody may have paid and got nothing: a subscription sold outside the
    // app has no workspace. Retrying would not find one, so it is an ACK, and
    // this line is how anyone learns of it.
    if (active) {
      console.error(
        `[billing] webhook ${type} names no workspace — subscription ${JSON.stringify(subscriptionId)} changed no plan`,
      );
    }
    return { consumed: "none", type };
  }

  return { consumed: "none", type };
}
