"use server";

import { headers } from "next/headers";
import { redirect, unstable_rethrow } from "next/navigation";
import { afterSignIn, NEXT_PARAM, pageAfterSignIn, withNext, type AfterSignIn } from "@/lib/after-sign-in";
import { startCompanySignIn } from "@/ee/sso";
import { getAuth } from "@/server/auth";
import { dataMode } from "@/server/data";
import { queryRows } from "@/server/postgres";
import { checkRateLimit, getClientIp } from "@/server/rate-limit";
import { parseAddress } from "@/server/sso/domains";
import { companyRequired } from "@/server/sso/rules";
import { companyOf } from "@/server/sso/store";
import { ssoOn } from "@/server/sso/switch";
import { loginErrorCode, type LoginErrorCode } from "./errors";

/** Same split as signup's: `errors.ts` names the failure, this surface logs the ones it could not name. */
function codeFor(error: unknown): LoginErrorCode {
  const code = loginErrorCode(error);
  if (code === "login-failed") console.error("[login]", error);
  return code;
}

/** `code` and `next` are literal unions — nothing a caller supplies can reach the query string. */
const back: (code: LoginErrorCode, next: AfterSignIn | null) => never = (code, next) => redirect(withNext("/login", next, code));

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

  // Asked before the password is tried, and the same is said after any failure: an owner, whose
  // password still counts, is not told apart from the others.
  const required = await companyRequired(email, queryRows).catch((error: unknown) => back(codeFor(error), next));
  try {
    // The headers are for the list of sessions: from where, and with which browser.
    await getAuth().api.signInEmail({ body: { email, password }, headers: await headers() });
  } catch (error) {
    back(required ? "company-required" : codeFor(error), next);
  }

  redirect(pageAfterSignIn(next));
}

/** The second button: to the sign-in of the company that the address belongs to. */
export async function signInWithCompany(formData: FormData): Promise<void> {
  if (dataMode === "mock" || !ssoOn()) {
    console.error("[login] a company sign-in was posted, and this deployment has none");
    return;
  }
  const next = afterSignIn(formData.get(NEXT_PARAM));
  const typed = String(formData.get("email") ?? "").trim();
  if (!typed) back("missing-email", next);
  const address = parseAddress(typed);
  if (!address) back("invalid-email", next);

  let url: string;
  try {
    const { allowed } = await checkRateLimit("company-login", await getClientIp(), queryRows);
    if (!allowed) back("rate_limited", next);
    const company = await companyOf(address.domain, queryRows);
    if (!company?.enabledAt) back("company-no-company", next);
    url = await startCompanySignIn(getAuth(), { orgId: company.orgId, email: address.email }, pageAfterSignIn(next), await headers());
  } catch (error) {
    unstable_rethrow(error);
    console.error("[login] a company sign-in could not start:", error);
    back("company-provider-failed", next);
  }
  redirect(url);
}
