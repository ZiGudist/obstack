// Under the obstack Commercial Licence, not the MIT licence: see ee/LICENSE at the root of the repository.
import "server-only";
import { lock, unlock } from "@/server/sealed";

/** What the plugin reads from `ssoProvider.oidcConfig`. The secret in it is sealed while it is stored. */
export interface ProviderConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  tokenEndpointAuthentication: "client_secret_basic" | "client_secret_post";
  jwksEndpoint: string;
  userInfoEndpoint?: string;
  discoveryEndpoint: string;
  scopes: string[];
  pkce: true;
}

const AT = { feature: "obstack company sign-in", use: "client secret" };

/**
 * The secret is sealed for the provider it was entered for. If somebody changes the token
 * address in the database, the secret no longer opens, and is not sent to the new place.
 */
const ownerOf = ({ issuer, clientId, tokenEndpoint }: Omit<ProviderConfig, "clientSecret">) => JSON.stringify([issuer, clientId, tokenEndpoint]);

export const closeConfig = (config: ProviderConfig): string =>
  JSON.stringify({ ...config, clientSecret: lock(AT, Buffer.from(config.clientSecret), ownerOf(config)) });

/** Without the secret when it does not open, so that the provider refuses us and nothing worse happens. */
export function openConfig(stored: unknown): unknown {
  if (typeof stored !== "string") return stored;
  const config = JSON.parse(stored) as ProviderConfig;
  const secret = unlock(AT, config.clientSecret ?? "", ownerOf(config));
  if (secret === null) console.error("[sso] a client secret does not open: was BETTER_AUTH_SECRET changed? An owner has to enter it again");
  return JSON.stringify({ ...config, clientSecret: secret?.toString("utf8") ?? "" });
}
