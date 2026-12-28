// Under the obstack Commercial Licence, not the MIT licence: see ee/LICENSE at the root of the repository.
import assert from "node:assert/strict";
import { test } from "node:test";

process.env.BETTER_AUTH_SECRET = "a-made-up-secret-for-throwaway-test-databases";
import { closeConfig, openConfig, type ProviderConfig } from "./config";
import { discover } from "./discovery";
import { readAddress } from "./resolve";
import { startProviders } from "./testing";

const TENANT = "11111111-2222-3333-4444-555555555555";
const MICROSOFT = `https://login.microsoftonline.com/${TENANT}/v2.0`;

test("a provider speaks for an address only when it says that it checked it", () => {
  const judge = (issuer: string, claims: Record<string, unknown>, fromUserInfo = claims) =>
    Object.values(
      readAddress(
        { providerUser: { email: "Mia@acme.com" }, providerClaims: fromUserInfo, verifiedIdTokenClaims: claims } as never,
        { issuer, domain: "acme.com" },
      ),
    )[0];
  const other = "https://id.acme.com";
  const google = "https://accounts.google.com";
  assert.equal(judge(other, { email_verified: true }), "mia@acme.com");
  assert.equal(judge(other, { email_verified: "true" }), "mia@acme.com");
  assert.equal(judge(other, {}, { email_verified: true }), "mia@acme.com");
  for (const says of [undefined, null, false, "false", "yes", 1]) assert.equal(judge(other, { email_verified: says }), "not-verified", String(says));
  assert.equal(judge(other, { email_verified: true }, { email_verified: false }), "not-verified", "one no is a no");

  assert.equal(judge(google, { email_verified: true, hd: "acme.com" }), "mia@acme.com");
  assert.equal(judge(google, { email_verified: true, hd: "main-domain-of-acme.com" }), "mia@acme.com", "a company can have several domains there");
  assert.equal(judge(google, { email_verified: true }), "private-account");

  assert.equal(judge(MICROSOFT, {}), "mia@acme.com");
  assert.equal(judge(MICROSOFT, { idp: MICROSOFT }), "mia@acme.com");
  assert.equal(judge(MICROSOFT, { idp: `https://sts.windows.net/${TENANT}/` }), "mia@acme.com");
  assert.equal(judge(MICROSOFT, { idp: "https://sts.windows.net/99999999-2222-3333-4444-555555555555/" }), "guest");
  assert.equal(judge(MICROSOFT, { idp: "live.com", email_verified: true }), "guest");
  assert.equal(judge(MICROSOFT, { email_verified: false }), "not-verified");
  for (const issuer of ["https://login.microsoftonline.com/common/v2.0", "https://login.microsoftonline.com/organizations/v2.0", `https://login.microsoftonline.com.evil.com/${TENANT}/v2.0`, `${MICROSOFT}/x`]) {
    assert.equal(judge(issuer, {}), "not-verified", issuer);
  }
});

test("the secret opens for the provider, the client and the token address it was entered for", () => {
  const config: ProviderConfig = {
    issuer: "https://id.acme.com", clientId: "obstack", clientSecret: "the secret", authorizationEndpoint: "https://id.acme.com/a", tokenEndpoint: "https://id.acme.com/t",
    tokenEndpointAuthentication: "client_secret_basic", jwksEndpoint: "https://id.acme.com/k", discoveryEndpoint: "https://id.acme.com/d", scopes: ["openid"], pkce: true,
  };
  const stored = closeConfig(config);
  assert.doesNotMatch(stored, /the secret/);
  assert.notEqual(closeConfig(config), stored, "the same secret twice looks the same");
  assert.deepEqual(JSON.parse(openConfig(stored) as string), config);
  const silent = console.error;
  console.error = () => {};
  try {
    for (const [name, value] of [["issuer", "https://x.com"], ["clientId", "x"], ["tokenEndpoint", "https://x.com/t"], ["clientSecret", ""], ["clientSecret", "the secret"]]) {
      assert.equal(JSON.parse(openConfig(JSON.stringify({ ...JSON.parse(stored), [name]: value })) as string).clientSecret, "", name);
    }
  } finally {
    console.error = silent;
  }
});

test("what a provider says about itself is read once, and has to fit", async () => {
  const providers = await startProviders();
  const provider = providers.make();
  const options = { allow: [providers.origin] };
  const refused = (problem: string) => (error: { problem?: string }) => (assert.equal(error.problem, problem), true);
  try {
    const found = await discover(` ${provider.issuer}/ `, options);
    assert.equal(found.issuer, provider.issuer);
    assert.equal(found.tokenEndpoint, `${provider.issuer}/token`);
    assert.deepEqual(found.scopes, ["openid", "email", "profile"]);
    // The address of the settings themselves is what some providers show.
    assert.deepEqual(await discover(`${provider.issuer}/.well-known/openid-configuration`, options), found);

    provider.broken.metadata = { issuer: "https://somebody.else" };
    await assert.rejects(discover(provider.issuer, options), refused("issuer-other-name"));
    provider.broken.metadata = { issuer: `${provider.issuer}/` };
    assert.equal((await discover(provider.issuer, options)).issuer, `${provider.issuer}/`, "the slash is part of the name in its tokens");
    provider.broken.metadata = { jwks_uri: undefined };
    await assert.rejects(discover(provider.issuer, options), refused("issuer-incomplete"));
    provider.broken.metadata = { token_endpoint_auth_methods_supported: ["private_key_jwt"] };
    await assert.rejects(discover(provider.issuer, options), refused("issuer-no-secret"));
    provider.broken.metadata = { token_endpoint_auth_methods_supported: undefined };
    assert.equal((await discover(provider.issuer, options)).tokenEndpointAuthentication, "client_secret_basic");
    provider.broken.metadata = { authorization_endpoint: "javascript:alert(1)" };
    await assert.rejects(discover(provider.issuer, options), refused("issuer-not-public"));
    await assert.rejects(discover(provider.issuer), refused("issuer-not-public"));
    await assert.rejects(discover(`${providers.origin}/nobody`, options), refused("issuer-unreachable"));
  } finally {
    await providers.close();
  }
});
