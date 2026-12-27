"use server";

import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect, unstable_rethrow } from "next/navigation";
import { saveCompanySignIn, SetupRefusal, startCompanySignIn } from "@/ee/sso";
import { SETUP_PROBLEMS, type SetupProblem } from "@/lib/company-sign-in";
import { getAuth } from "@/server/auth";
import { dataMode } from "@/server/data";
import { isOwner } from "@/server/fixes/access";
import { queryRows, withTransaction } from "@/server/postgres";
import { checkRateLimit } from "@/server/rate-limit";
import { getSessionContext, type SessionContext } from "@/server/session";
import {
  hasCompanySignIn,
  letPasswordsIn,
  proveDomain,
  readCompanySignIn,
  removeCompanySignIn,
  requireCompanySignIn,
  turnOff,
  turnOn,
} from "@/server/sso/store";
import { appOrigin, ssoOn } from "@/server/sso/switch";

/**
 * How a company signs in: everything Settings writes about it. Each answers with a sentence
 * and not with a redirect, so that a refusal keeps what the owner typed. None of them takes an
 * organization from the caller, and none hands the client secret back.
 */
export interface SetupResult {
  error: string | null;
  /** Where to go next, for the test. */
  url?: string;
}

const refused = (problem: SetupProblem): SetupResult => ({ error: SETUP_PROBLEMS[problem] });

/** The one gate in front of all of them: signed in, an owner, the feature, and not too often. */
async function change(what: string, work: (session: SessionContext) => Promise<SetupProblem | { url: string } | void>): Promise<SetupResult> {
  if (dataMode === "mock" || !ssoOn() || !appOrigin()) {
    console.error(`[sso] ${what} was posted, and this server has no company sign-in`);
    return refused("failed");
  }
  const session = await getSessionContext();
  if (!session) redirect("/login");
  let result: SetupProblem | { url: string } | void;
  try {
    if (!(await isOwner(session, queryRows))) return refused("not-owner");
    if (!(await hasCompanySignIn(session.orgId, queryRows))) return refused("not-included");
    if (!(await checkRateLimit("company-setup", session.userId, queryRows)).allowed) return refused("rate-limited");
    result = await work(session);
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof SetupRefusal) return refused(error.problem);
    console.error(`[sso] ${what} failed:`, error);
    return refused("failed");
  }
  if (typeof result === "string") return refused(result);
  if (result) return { error: null, url: result.url };
  revalidatePath("/app/settings");
  return { error: null };
}

export async function saveCompany(form: FormData): Promise<SetupResult> {
  return change("saving", ({ orgId, userId }) =>
    saveCompanySignIn(orgId, userId, {
      domain: form.get("domain"),
      issuer: form.get("issuer"),
      clientId: form.get("clientId"),
      clientSecret: form.get("clientSecret"),
    }),
  );
}

export async function checkCompanyDomain(): Promise<SetupResult> {
  return change("a look at the domain", async ({ orgId }) => {
    const company = await readCompanySignIn(orgId, queryRows);
    if (!company) return "failed";
    const state = await proveDomain(company, queryRows);
    if (state === "found") return;
    return state === "taken" ? "domain-taken" : state === "missing" ? "record-missing" : "record-unknown";
  });
}

/** Goes to the provider and back. While the sign-in is off, the way back signs nobody in. */
export async function testCompany(): Promise<SetupResult> {
  return change("a test", async ({ orgId }) => {
    const company = await readCompanySignIn(orgId, queryRows);
    if (!company?.proved || company.enabledAt) return "not-ready";
    return { url: await startCompanySignIn(getAuth(), { orgId }, "/app", await headers()) };
  });
}

export async function turnCompanyOn(): Promise<SetupResult> {
  return change("turning on", async ({ orgId }) => ((await turnOn(orgId, queryRows)) ? undefined : "not-ready"));
}

export async function turnCompanyOff(): Promise<SetupResult> {
  return change("turning off", ({ orgId, userId }) => withTransaction((query) => turnOff(orgId, userId, query)));
}

export async function requireCompany(): Promise<SetupResult> {
  return change("requiring", async ({ orgId }) =>
    (await withTransaction((query) => requireCompanySignIn(orgId, query))) ? undefined : "not-ready",
  );
}

export async function allowPasswords(): Promise<SetupResult> {
  return change("allowing passwords", ({ orgId }) => letPasswordsIn(orgId, queryRows));
}

export async function removeCompany(): Promise<SetupResult> {
  return change("removing", ({ orgId, userId }) => withTransaction((query) => removeCompanySignIn(orgId, userId, query)));
}
