import { SIGN_IN_RESULTS, type SignInResult } from "@/lib/company-sign-in";

/** How a company sign-in ended, under names of its own: they come back from another site. */
const COMPANY = Object.fromEntries(
  Object.entries(SIGN_IN_RESULTS).map(([name, sentence]) => [`company-${name}`, sentence]),
) as { [name in SignInResult as `company-${name}`]: string };

/**
 * The closed vocabulary of `/login?error=` (D121) — the signup vocabulary's
 * counterpart, kept separate because the two surfaces fail at different things
 * and neither should be able to render the other's copy.
 *
 * `invalid-credentials` covers both "no such user" and "wrong password":
 * better-auth answers `INVALID_EMAIL_OR_PASSWORD` for both (measured), and
 * splitting them here would turn this form into an account-enumeration oracle.
 *
 * `invalid-email` is NOT that: it is a malformed address, which the server
 * refuses before it can look anyone up (`INVALID_EMAIL`, measured — this is the
 * surface where better-auth actually raises that code). It reveals nothing about who
 * has an account, and without it the page would answer "try again" to a retry
 * that can never succeed (D129).
 *
 * `rate_limited` is F1's addition (D339): unlike the arms below, the login
 * action (`app/login/actions.ts`) never routes a rate-limit refusal through
 * `loginErrorCode` — it already knows the refusal at the call site, ahead of
 * `signInEmail`, and returns this code directly. `loginErrorCode` stays a
 * pure library-code mapping and gains no new arm for it. `company-required` is
 * chosen in the same place, from the address alone: it says what a company
 * asks for, and not whether there is an account.
 */
export const LOGIN_ERRORS = {
  "missing-fields": "Email and password are both required.",
  "invalid-email": "That email address isn't valid. Use a full address like you@example.com.",
  "invalid-credentials": "Invalid email or password.",
  rate_limited: "Too many attempts from this address. Try again later.",
  "login-failed": "Sign-in failed. Please try again.",
  "missing-email": "Enter your work email first.",
  "company-required": "Your company asks everybody to sign in with its own sign-in. Use the second button. Only an owner can still use a password.",
  ...COMPANY,
} as const;

export type LoginErrorCode = keyof typeof LOGIN_ERRORS;

/** What an unrecognised code gets — never the code itself. */
const GENERIC = LOGIN_ERRORS["login-failed"];

/** D68 totality, same contract as `signupErrorMessage`: absent → nothing, unknown → the generic sentence. */
export function loginErrorMessage(raw: string | string[] | undefined): string | null {
  if (raw === undefined) return null;
  const code = Array.isArray(raw) ? raw[0] : raw;
  if (typeof code !== "string") return GENERIC;
  return Object.hasOwn(LOGIN_ERRORS, code) ? LOGIN_ERRORS[code as LoginErrorCode] : GENERIC;
}

/**
 * Which of these codes a failed sign-in IS — `signupErrorCode`'s counterpart,
 * here for the same reason (D133): `actions.ts` is a `"use server"` module and
 * may export nothing but async functions, so a mapping left there is untestable.
 * Total by construction, and pure: the surface does the logging.
 */
export function loginErrorCode(error: unknown): LoginErrorCode {
  const api = error as { name?: string; body?: { code?: string } } | null;
  if (api?.name === "APIError") {
    switch (api.body?.code) {
      case "INVALID_EMAIL_OR_PASSWORD":
      // Since 1.7.6 sign-in refuses a password over the maximum before it looks
      // the account up. No account can have one, so it is a wrong password.
      case "PASSWORD_TOO_LONG":
        return "invalid-credentials";
      // Measured at 1.7.31: sign-in — not signup — is where a malformed address
      // raises `INVALID_EMAIL`. Signup rejects the same input a step earlier in
      // its body schema, so the two surfaces reach the one code from different
      // errors (D129).
      case "INVALID_EMAIL":
        return "invalid-email";
    }
  }
  return "login-failed";
}
