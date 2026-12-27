import assert from "node:assert/strict";
import { test } from "node:test";
import { domainOf, isPublicMail, parseAddress, parseDomain } from "./domains";
import { newRecordValue, readRecord, recordName } from "./proof";
import { ssoOn, testDnsServer, testOrigins } from "./switch";

test("a domain is read in one way only", () => {
  for (const [typed, domain] of [
    ["acme.com", "acme.com"], [" ACME.com ", "acme.com"], ["@acme.com", "acme.com"], ["acme.com.", "acme.com"],
    ["mail.acme.co.uk", "mail.acme.co.uk"], ["bücher.example", "xn--bcher-kva.example"], ["аcme.com", "xn--cme-5cd.com"],
  ]) {
    assert.equal(parseDomain(typed), domain, typed);
  }
  for (const typed of ["", "acme", "localhost", "10.0.0.1", "[::1]", "https://acme.com", "acme.com/x", "a@acme.com", "acme .com", "-acme.com", "acme..com", ".com", "acme.com:80", "acme%2ecom", "a".repeat(64) + ".com", null, 1, {}]) {
    assert.equal(parseDomain(typed), null, String(typed));
  }
});

test("an address is of a domain when it is spelled exactly so", () => {
  assert.deepEqual(parseAddress(" Mia+x@Acme.com "), { email: "mia+x@acme.com", domain: "acme.com" });
  for (const raw of [
    "mia", "@acme.com", "mia@", "mia@acme.com@evil.com", '"mia@acme.com"@evil.com x', "mia @acme.com", "mia@acme.com,eve@evil.com", "mia@acme.com.",
    "mia@аcme.com", "miа@acme.com", "mia@ａcme.com", "mia@acme.com\u0000", "mia\n@acme.com", "x".repeat(65) + "@acme.com", null, ["mia@acme.com"],
  ]) {
    assert.equal(parseAddress(raw), null, JSON.stringify(raw));
  }
  assert.equal(parseAddress("mia@mail.acme.com")?.domain, "mail.acme.com");
  // For a rule that keeps somebody out, the odd ones count as well.
  assert.equal(domainOf("ceo@evil.com@ACME.com."), "acme.com");
  assert.equal(domainOf("x".repeat(200) + "@acme.com"), "acme.com");
  assert.equal(domainOf("nothing"), null);
});

test("nobody proves a public mail service", () => {
  for (const domain of ["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "yahoo.com", "icloud.com", "proton.me", "gmx.de", "web.de", "aol.com", "qq.com"]) {
    assert.ok(isPublicMail(domain), domain);
  }
  assert.equal(isPublicMail("acme.com"), false);
});

test("the record counts when it is there, and a broken DNS counts for nothing", async () => {
  const value = newRecordValue();
  assert.match(value, /^obstack-domain=[0-9a-f]{40}$/);
  assert.notEqual(newRecordValue(), value);
  assert.equal(recordName("acme.com"), "_obstack.acme.com");
  const asked: string[] = [];
  const answers = (values: string[]) => async (name: string) => (asked.push(name), values);
  const fails = (code: string) => () => Promise.reject(Object.assign(new Error(code), { code }));
  assert.equal(await readRecord("acme.com", value, answers(["v=spf1", ` ${value} `])), "found");
  assert.equal(await readRecord("acme.com", value, answers([value.slice(0, -1), `${value}0`, "obstack-domain="])), "missing");
  assert.equal(await readRecord("acme.com", value, answers([])), "missing");
  assert.equal(await readRecord("acme.com", value, fails("ENOTFOUND")), "missing");
  assert.equal(await readRecord("acme.com", value, fails("ENODATA")), "missing");
  for (const code of ["ESERVFAIL", "ETIMEOUT", "ECONNREFUSED", "EREFUSED", "ECANCELLED"]) {
    assert.equal(await readRecord("acme.com", value, fails(code)), "unknown", code);
  }
  assert.deepEqual([...new Set(asked)], ["_obstack.acme.com"]);
});

test("it is off unless a setting says on, and the ways for tests are shut in production", () => {
  const env = process.env as Record<string, string | undefined>;
  const before = { ...env };
  try {
    for (const value of [undefined, "", "off", "true", "1", "ON "]) {
      if (value === undefined) delete env.OBSTACK_SSO;
      else env.OBSTACK_SSO = value;
      assert.equal(ssoOn(), false, String(value));
    }
    env.OBSTACK_SSO = "on";
    assert.equal(ssoOn(), true);

    env.OBSTACK_SSO_TEST_ORIGINS = "http://localhost:1";
    env.OBSTACK_SSO_TEST_DNS = "127.0.0.1:1";
    assert.deepEqual([testOrigins(), testDnsServer()], [["http://localhost:1"], "127.0.0.1:1"]);
    env.NODE_ENV = "production";
    assert.deepEqual([testOrigins(), testDnsServer() ?? null], [[], null]);
  } finally {
    for (const name of Object.keys(env)) if (!(name in before)) delete env[name];
    Object.assign(env, before);
  }
});
