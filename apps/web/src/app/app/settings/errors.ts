import { WORKSPACE_CHANGED } from "@/lib/workspace-changed";
import {
  OVERRIDE_MATCH_MAX,
  OVERRIDE_MAX,
  PRICE_PER_MTOK_MAX,
} from "@/server/ingest-health";

/**
 * The closed vocabulary of `/app/settings` (D121/D127/D129, same shape as
 * `signup/errors.ts` and `invite/[id]/errors.ts`). The action emits a CODE and
 * this module owns the words; a caller's value never becomes a sentence, so
 * nothing a link author writes reaches a signed-in operator's settings screen.
 *
 * ONE vocabulary for the whole surface (D143's note, D182): settings is one page
 * and every refusal on it resolves here — keys, invites and the price overrides
 * together — with `settings-failed` as the single generic all three fall back
 * to. Two vocabularies on one page would be two definitions of the same thing.
 *
 * The codes take two ROUTES to the reader and the vocabulary does not care
 * which: an action that redirects puts the code in `?error=` and `page.tsx`
 * resolves it, and the two override writes — which must not redirect, because a
 * redirect would throw away the form the operator typed into — resolve it on the
 * server and return the sentence itself. Same map, same fallback, same D121
 * property either way. `checkout-unconfirmed` arrives by the first route from a
 * READ rather than an action: the checkout return reconciles and then redirects,
 * so a refusal there is one more `?error=` on this surface (D189) instead of a
 * second way for a page to say a thing did not happen.
 *
 * Every sentence names what the reader can do about it. The two the library
 * raises — already a member, already invited — are the ones an inviter actually
 * hits, and each says what already exists rather than "try again" about a retry
 * that would fail identically (D129).
 *
 * The three override sentences state the numbers the STORE enforces, read from
 * `server/ingest-health.ts` rather than retyped here (D164(f) asks for the cap
 * to be in the error): copy naming a limit the server does not keep is the same
 * lie D129 exists to prevent. That import makes this a server-side module — the
 * page and the actions resolve codes, the client component is handed finished
 * sentences and never a code.
 */
export const SETTINGS_ERRORS = {
  "workspace-changed":
    "You opened another workspace in another tab, so nothing was saved. This page shows that one now.",
  "workspace-changed-since": WORKSPACE_CHANGED,
  "key-name-invalid": "Give the key a name — 1 to 100 characters, so you can tell it apart later.",
  "key-scope-invalid": "Pick a scope for the key — ingest, read or setup.",
  "key-not-found": "That key isn't one of this workspace's keys. Reload the page to see the current list.",
  "invite-email-missing": "Enter the email address of the person you're inviting.",
  "invite-email-invalid":
    "That email address isn't valid. Use a full address like teammate@example.com.",
  "invite-member-exists": "That person is already a member of this organization.",
  "invite-pending": "That address already has an open invite — copy the link from the list below.",
  "invite-not-owner": "Only the organization's owner can invite teammates or cancel invitations.",
  "member-not-owner": "Only an owner can remove somebody.",
  "member-not-found": "That person isn't a member any more. Reload the page to see who is.",
  "member-last-owner": "That's the only owner. An organization always has one.",
  "member-rate-limited": "Too many removals. Wait ten minutes and try again.",
  "override-match-invalid": `Use the start of a model name — letters, digits, . _ : / - and up to ${OVERRIDE_MATCH_MAX} characters, like gpt-4o or your fine-tune's name.`,
  "override-price-invalid": `Each price is US dollars per million tokens: a number from 0 to ${PRICE_PER_MTOK_MAX.toLocaleString("en-US")}.`,
  "override-limit": `This workspace already has ${OVERRIDE_MAX} price overrides, which is the most it can hold. Remove one to add another.`,
  "override-not-found": "That override isn't one of this workspace's. The list below is the current one.",
  "checkout-not-open": "That plan isn't open for payment yet. Nothing was charged.",
  "checkout-failed": "We couldn't open the payment page. Nothing was charged. Please try again in a minute.",
  "checkout-unconfirmed":
    "We couldn't confirm that checkout, so your plan is unchanged for now. If you paid, it changes once Polar confirms it: reload this page in a minute.",
  "portal-failed":
    "We couldn't open your subscription page. Your plan hasn't changed. Try again in a minute, or use the link in the email Polar sent you.",
  "portal-not-owner": "Only the organization's owner can manage the subscription.",
  "plan-unknown":
    "This workspace already has a subscription at Polar, and we can't tell which plan it pays for. Nothing was charged now, and your plan hasn't changed.",
  "settings-failed": "That didn't work. Please try again.",
} as const;

export type SettingsErrorCode = keyof typeof SETTINGS_ERRORS;

/** What an unrecognised code gets — never the code itself. */
const GENERIC = SETTINGS_ERRORS["settings-failed"];

/**
 * D68 totality: `error` comes off the URL, so it may be absent, repeated (the
 * router hands an array), or any hostile string. Absent is no message at all;
 * anything present that is not a member of the vocabulary is the one generic
 * sentence.
 *
 * `Object.hasOwn` rather than `in` or a bare lookup, for the reason
 * `signup/errors.ts` states: `?error=toString` walks the prototype chain through
 * either of those and comes back with a function.
 */
export function settingsErrorMessage(raw: string | string[] | undefined): string | null {
  if (raw === undefined) return null;
  const code = Array.isArray(raw) ? raw[0] : raw;
  if (typeof code !== "string") return GENERIC;
  return Object.hasOwn(SETTINGS_ERRORS, code) ? SETTINGS_ERRORS[code as SettingsErrorCode] : GENERIC;
}

/** The refusals about money, which nobody should be left alone with. */
const BILLING_ERRORS: ReadonlySet<string> = new Set<SettingsErrorCode>([
  "checkout-not-open",
  "checkout-failed",
  "checkout-unconfirmed",
  "portal-failed",
  "portal-not-owner",
  "plan-unknown",
]);

/**
 * Is this refusal about paying? The page then opens on Billing & usage and puts
 * the way to reach us beside the sentence. A link typed by hand gets the same
 * closed answer as everything else read off the URL.
 */
export function isBillingError(raw: string | string[] | undefined): boolean {
  const code = Array.isArray(raw) ? raw[0] : raw;
  return typeof code === "string" && BILLING_ERRORS.has(code);
}

/**
 * The other half of the same vocabulary: which code a failed settings action IS.
 * Pure, and out of `actions.ts`, because a `"use server"` module may export
 * nothing but async functions and a mapping trapped there cannot be tested at
 * all (D133).
 *
 * Two families of failure reach it. better-auth's `APIError` carries a
 * machine-readable `body.code`, and the three arms below are the ones
 * `createInvitation` raises for something the inviter can act on (MEASURED at
 * 1.7.31, `crud-invites.mjs:88`, `:130`, `:135`); the permission, member-not-found
 * and organization-not-found arms are deliberately generic, because none of them
 * describes anything an owner inviting into her own org can do differently. And
 * our own four — `UnknownApiKey` (`server/api-keys.ts`), `MemberRefusal`
 * (`server/members.ts`), `OverrideLimit` and `UnknownOverride`
 * (`server/ingest-health.ts`) — matched by `name`, like the
 * `APIError` check, so no error class is imported to be matched against.
 *
 * Total by construction: anything else is `settings-failed`.
 */
export function settingsErrorCode(error: unknown): SettingsErrorCode {
  const named = error as { name?: string; body?: { code?: string } } | null;
  if (named?.name === "UnknownApiKey") return "key-not-found";
  if (named?.name === "MemberRefusal") {
    switch ((error as { problem?: string }).problem) {
      case "not-owner":
        return "member-not-owner";
      case "not-a-member":
        return "member-not-found";
      case "last-owner":
        return "member-last-owner";
    }
  }
  if (named?.name === "OverrideLimit") return "override-limit";
  if (named?.name === "UnknownOverride") return "override-not-found";
  if (named?.name === "APIError") {
    switch (named.body?.code) {
      case "INVALID_EMAIL":
        return "invite-email-invalid";
      case "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION":
        return "invite-member-exists";
      case "USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION":
        return "invite-pending";
      // D717: a member switched into someone else's organization reaches the
      // invite and cancel actions with a session the library judges by ITS
      // roles (`plugins/organization/access/statement.mjs`: `member` holds no
      // `invitation` permission; `owner` and `admin` do). The Members tab
      // hides the controls from a member; a direct POST gets the sentence. A
      // cancel is refused at the list `cancelInvite` reads first.
      case "YOU_ARE_NOT_ALLOWED_TO_INVITE_USERS_TO_THIS_ORGANIZATION":
      case "YOU_ARE_NOT_ALLOWED_TO_CANCEL_THIS_INVITATION":
      case "YOU_ARE_NOT_ALLOWED_TO_LIST_INVITATIONS":
        return "invite-not-owner";
    }
  }
  return "settings-failed";
}
