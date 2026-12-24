import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { resolvedImports } from "@/test-utils/import-specifiers";

// run with: npm test --workspace apps/web
//
// S7.1 T6's guards for /app/alerts, read from SOURCE (the dashboards
// `page.test.ts` precedent): the mock branch pays nothing and renders
// master's page body byte for byte; the live graph never reaches back into
// the mock product; the flip itself is asserted at the registry
// (`live-routes.test.ts`), not here (S2.0 L1).
const HERE = path.dirname(fileURLToPath(import.meta.url));
const read = (file: string) => readFileSync(path.join(HERE, file), "utf8");

const PAGE = read("page.tsx");

const componentPath = (name: string) =>
  path.join(HERE, `../../../components/alerts/${name}.tsx`);
const component = (name: string) => readFileSync(componentPath(name), "utf8");
const MOCK = component("AlertsMock");
const LIVE = component("AlertsLive");
const EDITOR = component("AlertsEditor");

test("the mock branch returns before the first await (D431)", () => {
  assert.match(
    PAGE,
    /if \(dataMode !== "live"\) return <AlertsMock \/>;/,
    "the mock branch must return AlertsMock with no props, and nothing else",
  );
  const code = PAGE.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
  const branch = code.indexOf('if (dataMode !== "live")');
  const firstAwait = code.indexOf("await ");
  assert.ok(branch >= 0, "page.tsx must branch on dataMode");
  assert.ok(
    firstAwait > branch,
    "page.tsx runs an await before its mock branch — mock mode would pay for a live-only read",
  );
});

test("the demo's alerts are the product's page over sample rows, with nothing on it that would write", () => {
  // This was a byte pin on the page as it stood before alerts existed, and it
  // kept one-click remediations and rules on unmeasured signals in the demo.
  // The rule behind the pin is that the demo shows the product: so it renders
  // the live component, and what it feeds it is checked against the product's
  // own validator (`mock/corpus-honesty.test.ts`).
  assert.ok(!MOCK.includes('"use client"'), "AlertsMock must stay a server body");
  assert.match(MOCK, /export function AlertsMock\(\) \{/, "AlertsMock must take no props");
  assert.match(MOCK, /<AlertsLive\b/, "the demo draws an alerts page of its own again");
  assert.match(MOCK, /readOnlyAction=\{<DemoSignUpLink>/, "the demo's alerts page is not read-only, or has no way to sign up");
  assert.doesNotMatch(MOCK, /<button\b/, "the demo offers a control of its own");
  // Read-only means every writing control is behind the one prop.
  const live = LIVE.replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(live, /\{readOnlyAction \?\? <NewRuleButton /);
  assert.match(live, /\{readOnlyAction \? \([\s\S]*?\) : \(\s*<RuleControls /);
  assert.match(live, /\{readOnlyAction \? \([\s\S]*?\) : \(\s*<ChannelManager /);
  assert.ok(!PAGE.includes("readOnlyAction"), "the live page must never render read-only");
});

test("the live alerts graph never reaches back into the mock product (D431/D391)", () => {
  const files = [
    ["page.tsx", PAGE, path.join(HERE, "page.tsx")],
    ["AlertsLive.tsx", LIVE, componentPath("AlertsLive")],
    ["AlertsEditor.tsx", EDITOR, componentPath("AlertsEditor")],
  ] as const;

  for (const [what, source, filePath] of files) {
    // Resolved specifiers, never typed aliases (D448/S6.3-L1).
    const specifiers = resolvedImports(source, filePath);
    if (what === "page.tsx") {
      // The page imports AlertsMock BY DESIGN (it renders the mock branch);
      // what it must never do is read a mock DATA module.
      assert.equal(
        specifiers.some((spec) => /(^|\/)mock\//.test(spec)),
        false,
        "page.tsx must not import any mock data module",
      );
      continue;
    }
    assert.equal(
      specifiers.some((spec) => /(^|\/)mock\//.test(spec)),
      false,
      `${what} must not import any mock module`,
    );
    // There is no Terraform provider. The component that exported rules for one
    // is deleted; this keeps it from coming back.
    assert.equal(
      specifiers.some((spec) => spec.endsWith("/TerraformExport")),
      false,
      `${what} must not import TerraformExport — there is no provider to export for`,
    );
  }
});

test("AlertsLive is a server component fed resolved rows; AlertsEditor owns the client half", () => {
  assert.ok(!LIVE.includes('"use client"'), "AlertsLive must stay a server component (D428)");
  assert.ok(EDITOR.startsWith('"use client";'), "AlertsEditor is the client half");
  // Reads are the page's (D441): the live component receives rows, it queries
  // nothing — and the editor mutates only through the actions file.
  const liveSpecs = resolvedImports(LIVE, componentPath("AlertsLive"));
  assert.equal(
    liveSpecs.some((spec) => spec.endsWith("/server/alerts")),
    false,
    "AlertsLive must not read the store directly — the page hands it rows",
  );
});
