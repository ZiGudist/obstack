import assert from "node:assert/strict";
import test from "node:test";
import { environmentKind, type NamedKind } from "./environments";

test("a usual name is known, however it is written", () => {
  const cases: [string, ReturnType<typeof environmentKind>][] = [
    ["production", "production"],
    ["Production", "production"],
    ["PROD", "production"],
    [" prd ", "production"],
    ["live", "production"],
    ["staging", "staging"],
    ["pre_prod", "staging"],
    ["Pre-Production", "staging"],
    ["qa", "staging"],
    ["dev", "development"],
    ["localhost", "development"],
  ];
  for (const [name, kind] of cases) assert.equal(environmentKind(name), kind, name);
});

test("a name that only contains a usual one is unknown, so nobody is woken by a guess", () => {
  for (const name of ["", " ", "non-prod", "prod-replay", "production-eu", "not production", "eu1", "développement", "constructor"]) {
    assert.equal(environmentKind(name), "unknown", name);
  }
});

test("what an owner said wins, for exactly that name", () => {
  const answers = new Map<string, NamedKind>([
    ["eu1", "production"],
    ["production", "staging"],
  ]);
  assert.equal(environmentKind("eu1", answers), "production");
  assert.equal(environmentKind("production", answers), "staging");
  assert.equal(environmentKind("EU1", answers), "unknown");
  assert.equal(environmentKind("prod", answers), "production");
});
