// Under the obstack Commercial Licence, not the MIT licence: see ee/LICENSE at the root of the repository.
import "server-only";
import type { SignInResult } from "@/lib/company-sign-in";
import { queryRows } from "@/server/postgres";
import { requirePublic } from "@/server/public-request";
import { companyOf, hasCompanySignIn, keepTest, readCompanySignIn } from "@/server/sso/store";
import type { CompanySignIn } from "@/server/sso/types";
import { testOrigins } from "@/server/sso/switch";
import { setActiveWorkspace } from "@/server/workspaces";
import type { ProviderConfig } from "./config";
import { serverEndpoints } from "./discovery";
import { outcomes, type Outcome } from "./resolve";

/** What is used of the auth instance. Handed in, because `server/auth.ts` loads the plugin from this folder. */
export interface Auth {
  handler(request: Request): Promise<Response>;
  api: unknown;
}
interface Api {
  signInSSO(input: {
    body: { providerId: string; providerType: "oidc"; callbackURL: string; errorCallbackURL: string; loginHint?: string };
    headers: Headers;
  }): Promise<{ url: string }>;
}

/**
 * The plugin checks these addresses too, but lets a name pass that was not found. The rule is
 * ours, so it is asked first, and says no when it does not know.
 */
async function requirePublicEndpoints(orgId: string): Promise<void> {
  const [row] = await queryRows<{ oidcConfig: string }>(`SELECT "oidcConfig" FROM "ssoProvider" WHERE "providerId" = $1`, [orgId]);
  if (!row) return;
  const allow = testOrigins();
  await Promise.all(serverEndpoints(JSON.parse(row.oidcConfig) as ProviderConfig).map((address) => requirePublic(address, { allow })));
}

/** The company, if it may sign people in or test that it can. The proof of its domain is looked at again when it is old. */
async function usable(orgId: string): Promise<CompanySignIn | null> {
  const own = await readCompanySignIn(orgId, queryRows);
  if (!own || !(await hasCompanySignIn(orgId, queryRows))) return null;
  const company = await companyOf(own.domain, queryRows);
  return company?.orgId === orgId ? company : null;
}

/** The provider's page to send somebody to. `after` is where they go when they are signed in. */
export async function startCompanySignIn(auth: Auth, { orgId, email }: { orgId: string; email?: string }, after: string, headers: Headers): Promise<string> {
  await requirePublicEndpoints(orgId);
  const { url } = await (auth.api as Api).signInSSO({
    body: { providerId: orgId, providerType: "oidc", callbackURL: after, errorCallbackURL: "/login", ...(email ? { loginHint: email } : {}) },
    headers,
  });
  return url;
}

const TEST_PAGE = "/app/settings?tab=members&sign-in=";
const go = (location: string, from?: Response) => {
  const headers = new Headers({ location, "cache-control": "no-store" });
  // The plugin takes its own cookie away here.
  for (const cookie of from?.headers.getSetCookie() ?? []) headers.append("set-cookie", cookie);
  return new Response(null, { status: 303, headers });
};

/** Which sentence fits what the plugin said. What it wrote is only read: a provider can put anything there. */
function resultOf(response: Response | null): SignInResult {
  const location = response?.headers.get("location");
  const said = location ? new URL(location, "http://localhost").searchParams : new URLSearchParams();
  const [error, why] = [said.get("error") ?? "", said.get("error_description") ?? ""];
  if (error === "access_denied") return "cancelled";
  if (/^(?:invalid_state|state_|please_restart|SSO_PROVIDER_CHANGED)/.test(error) || error === "state_mismatch") return "expired";
  if (why === "missing_user_info") return "no-address";
  if (/client|secret|credential|unauthori[sz]ed|HTTP 401/i.test(why)) return "client-refused";
  return "provider-failed";
}

/**
 * The way back from a provider. Everything about it is decided by the plugin and `resolve.ts`.
 * This only chooses the page that the person sees, and writes it down when a test has passed.
 */
export async function answerCallback(auth: Auth, orgId: string, request: Request): Promise<Response> {
  const company = await usable(orgId);
  if (!company) return go("/login?error=company-no-company");
  const outcome: Outcome = {};
  let response: Response | null = null;
  try {
    await requirePublicEndpoints(orgId);
    response = await outcomes.run(outcome, () => auth.handler(request));
  } catch (error) {
    console.error("[sso] the way back from a provider failed:", error);
  }

  if (outcome.tested) {
    const kept = await keepTest(orgId, outcome.tested.configuredAt, queryRows);
    return go(TEST_PAGE + (kept ? "tested" : "expired"), response ?? undefined);
  }
  const isIn = response?.headers.getSetCookie().some((cookie) => /session_token=[^;]/.test(cookie)) ?? false;
  if (response && outcome.signedIn && isIn) {
    const { userId, isNew } = outcome.signedIn;
    // The first time, they came for the company and not for a workspace they may have already.
    if (isNew) await openCompany(orgId, userId);
    return response;
  }
  const result = outcome.refused ?? resultOf(response);
  if (result === "provider-failed" || result === "client-refused") console.error(`[sso] a sign-in at the provider of ${orgId} failed: ${result}`);
  // Until it is on, only its owner comes back here, from the test.
  return go(company.enabledAt ? `/login?error=company-${result}` : TEST_PAGE + result, response ?? undefined);
}

async function openCompany(orgId: string, userId: string): Promise<void> {
  try {
    const [first] = await queryRows<{ id: string }>(`SELECT id FROM workspaces WHERE org_id = $1 ORDER BY created_at, id LIMIT 1`, [orgId]);
    if (first) await setActiveWorkspace(userId, first.id, queryRows);
  } catch (error) {
    // They are signed in all the same, and can choose it themselves.
    console.error("[sso] the company's workspace could not be opened:", error);
  }
}
