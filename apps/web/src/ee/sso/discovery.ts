// Under the obstack Commercial Licence, not the MIT licence: see ee/LICENSE at the root of the repository.
import "server-only";
import { NotPublic, publicUrl, readPublicJson, requirePublic, type PublicOptions } from "@/server/public-request";
import type { ProviderConfig } from "./config";
import { SetupRefusal } from "./refusal";

const PATH = "/.well-known/openid-configuration";
const withoutSlash = (address: string) => address.replace(/\/+$/, "");

const MICROSOFT = /^https:\/\/login\.(?:microsoftonline\.com|microsoftonline\.us|partner\.microsoftonline\.cn)\/([0-9a-f-]{36})\/v2\.0$/i;
/** The tenant, when the issuer is one company's own at Microsoft. */
export const microsoftTenant = (issuer: string): string | null => MICROSOFT.exec(issuer)?.[1].toLowerCase() ?? null;

export type Endpoints = Omit<ProviderConfig, "clientId" | "clientSecret">;

/** The addresses that obstack's own server sends requests to. The page to sign in at is only opened by the browser. */
export const serverEndpoints = (config: Pick<Endpoints, "tokenEndpoint" | "jwksEndpoint" | "userInfoEndpoint">): string[] =>
  [config.tokenEndpoint, config.jwksEndpoint, config.userInfoEndpoint].filter((address): address is string => Boolean(address));

/**
 * Reads what a provider says about itself. It is done here and not by the plugin, which would
 * ask for each address to be on a list of trusted ones, and skip its own checks for those. All
 * the addresses are stored, so the plugin never has to look for one.
 */
export async function discover(typed: string, options: PublicOptions = {}): Promise<Endpoints> {
  const asked = withoutSlash(typed.trim().replace(new RegExp(`${PATH.replaceAll(".", "\\.")}/*$`), ""));
  const discoveryEndpoint = asked + PATH;
  let found: Record<string, unknown>;
  try {
    const { search, hash } = publicUrl(asked, options);
    if (search || hash) throw new NotPublic("it has a query");
    const answer = await readPublicJson(discoveryEndpoint, options);
    found = answer && typeof answer === "object" ? (answer as Record<string, unknown>) : {};
  } catch (error) {
    throw new SetupRefusal(error instanceof NotPublic ? "issuer-not-public" : "issuer-unreachable");
  }

  const text = (name: string) => (typeof found[name] === "string" ? (found[name] as string) : "");
  const issuer = text("issuer");
  // The exact string is what the provider signs into every token.
  if (withoutSlash(issuer) !== asked) throw new SetupRefusal("issuer-other-name");
  const authorizationEndpoint = text("authorization_endpoint");
  const tokenEndpoint = text("token_endpoint");
  const jwksEndpoint = text("jwks_uri");
  // Microsoft signs the same facts and more into the token, and says to read them there.
  const userInfoEndpoint = (!microsoftTenant(issuer) && text("userinfo_endpoint")) || undefined;
  if (!authorizationEndpoint || !tokenEndpoint || !jwksEndpoint) throw new SetupRefusal("issuer-incomplete");

  const methods = Array.isArray(found.token_endpoint_auth_methods_supported) ? found.token_endpoint_auth_methods_supported : ["client_secret_basic"];
  const method = (["client_secret_basic", "client_secret_post"] as const).find((name) => methods.includes(name));
  if (!method) throw new SetupRefusal("issuer-no-secret");

  try {
    publicUrl(authorizationEndpoint, options);
    await Promise.all(serverEndpoints({ tokenEndpoint, jwksEndpoint, userInfoEndpoint }).map((address) => requirePublic(address, options)));
  } catch {
    throw new SetupRefusal("issuer-not-public");
  }
  return {
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    tokenEndpointAuthentication: method,
    jwksEndpoint,
    ...(userInfoEndpoint ? { userInfoEndpoint } : {}),
    discoveryEndpoint,
    // No `offline_access`, which the plugin asks for otherwise: obstack never comes back later in somebody's name.
    scopes: ["openid", "email", "profile"],
    pkce: true,
  };
}
