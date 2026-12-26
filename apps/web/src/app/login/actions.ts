"use server";

import { redirect } from "next/navigation";
import { afterSignIn, NEXT_PARAM, pageAfterSignIn, withNext, type AfterSignIn } from "@/lib/after-sign-in";
import { getAuth } from "@/server/auth";
import { dataMode } from "@/server/data";
import { queryRows } from "@/server/postgres";
import { checkRateLimit, getClientIp } from "@/server/rate-limit";
import { loginErrorCode, type LoginErrorCode } from "./errors";

/** Same split as signup's: `errors.ts` names the failure, this surface logs the ones it could not name. */
function codeFor(error: unknown): LoginErrorCode {
  const code = loginErrorCode(error);
  if (code === "login-failed") console.error("[login]", error);
  return code;
}

/** `code` and `next` are literal unions — nothing a caller supplies can reach the query string. */
const back = (code: LoginErrorCode, next: AfterSignIn | null) => redirect(withNext("/login", next, code));

export async function logIn(formData: FormData): Promise<void> {
  // Signup's tripwire, exactly (D150): mock mode offers no form, so this
  // returns without building the auth instance — the only line here that would
  // read BETTER_AUTH_SECRET — and without an error code, because there is no
  // form for one to land on.
  if (dataMode === "mock") {
    console.error("[login] posted in mock mode — this deployment keeps no accounts");
    return;
  }

  const email = String(formData.get("email") ?? "").trim();
  const password = String(formData.get("password") ?? "");
  const next = afterSignIn(formData.get(NEXT_PARAM));

  if (!email || !password) back("missing-fields", next);

  // D339: obstack's own abuse control ahead of the in-process sign-in call —
  // better-auth's own limiter never runs for it (`server/rate-limit.ts`'s
  // header comment). Refused here, before better-auth is ever called, so its
  // own vocabulary member renders (F1) rather than the generic `login-failed`
  // that a real sign-in failure would produce. A limiter that cannot reach its
  // store refuses too, as the ordinary failure it is.
  const ip = await getClientIp();
  const { allowed } = await checkRateLimit("login", ip, queryRows).catch((error: unknown) =>
    back(codeFor(error), next),
  );
  if (!allowed) back("rate_limited", next);

  try {
    await getAuth().api.signInEmail({ body: { email, password } });
  } catch (error) {
    back(codeFor(error), next);
  }

  redirect(pageAfterSignIn(next));
}
