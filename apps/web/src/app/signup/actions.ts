"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { afterSignIn, NEXT_PARAM, pageAfterSignIn, withNext, type AfterSignIn } from "@/lib/after-sign-in";
import { parseDisplayName } from "@/server/account";
import { signUpWithWorkspace } from "@/server/auth";
import { dataMode } from "@/server/data";
import { signupErrorCode, type SignupErrorCode } from "./errors";

/**
 * The mapping itself lives in `errors.ts`, beside the words it selects and
 * where a test can reach it (D133). What stays here is the operational half:
 * an error the vocabulary could not name is one an operator has to see, and
 * `signup-failed` is produced by nothing but that fallback.
 */
function codeFor(error: unknown): SignupErrorCode {
  const code = signupErrorCode(error);
  if (code === "signup-failed") console.error("[signup]", error);
  return code;
}

/**
 * `code` and `next` are members of literal unions, so nothing a caller supplies can
 * reach the query string — that, and not escaping, is what keeps `?error=` inert.
 */
const back = (code: SignupErrorCode, next: AfterSignIn | null) => redirect(withNext("/signup", next, code));

export async function signUp(formData: FormData): Promise<void> {
  // A tripwire, not a path: mock mode renders no form (D150), so a post that
  // gets here came from somewhere no visitor can be. It returns before the auth
  // stack is touched — the prototype deployment has no secret and no Postgres,
  // and reaching for either would be the failure this branch exists to prevent
  // — and it emits no error code: the vocabulary answers a form, and in this
  // mode there is none (D129 stays closed). The log line is the tripwire.
  if (dataMode === "mock") {
    console.error("[signup] posted in mock mode — this deployment creates no accounts");
    return;
  }

  const given = String(formData.get("name") ?? "").trim();
  const email = String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");

  const next = afterSignIn(formData.get(NEXT_PARAM));

  if (!given || !email || !password) back("missing-fields", next);
  // It is the organization's name too, which whoever is invited reads and nobody can change.
  const name = parseDisplayName(given) ?? back("name-invalid", next);

  try {
    await signUpWithWorkspace({ name, email, password }, await headers());
  } catch (error) {
    // Nothing was left behind — the signup contract (D117) either builds the
    // user, the org and the workspace or none of them, so this is a retry, not
    // a half-finished account.
    back(codeFor(error), next);
  }

  redirect(pageAfterSignIn(next));
}
