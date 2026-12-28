import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { forgetOpener } from "./opened-by";

// run with: npm test --workspace apps/web

const component = (name: string) =>
  readFileSync(path.join(import.meta.dirname, "../components", name), "utf8");

/** Where `forgetOpener(...names)` sends the router from this address: nowhere, or to one other. */
function sentTo(names: string | string[], href: string): string[] {
  const before = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { href } } });
  const sent: string[] = [];
  try {
    forgetOpener({ replace: (to) => sent.push(to) }, ...[names].flat());
  } finally {
    if (before) Object.defineProperty(globalThis, "window", before);
    else Reflect.deleteProperty(globalThis, "window");
  }
  return sent;
}

test("what opened something leaves the address, and the rest of the address stays", () => {
  const alerts = "http://localhost:3000/app/alerts";
  assert.deepEqual(sentTo("slo", `${alerts}?slo=slo_1`), ["/app/alerts"]);
  assert.deepEqual(sentTo("slo", `${alerts}?slo=slo_1&range=24h#rules`), ["/app/alerts?range=24h#rules"]);
  // A server's alert is opened by two of them, which leave in one step.
  assert.deepEqual(sentTo(["slo", "host", "metric"], `${alerts}?host=db-1&metric=system.cpu.utilization&range=24h`), ["/app/alerts?range=24h"]);
  // Opened with the button: there is nothing to take out.
  assert.deepEqual(sentTo("slo", `${alerts}?range=24h`), []);
});

test("each surface that an address can open forgets it once it is closed", () => {
  const alerts = component("alerts/AlertsEditor.tsx");
  const button = alerts.slice(alerts.indexOf("export function NewRuleButton"), alerts.indexOf("export function RuleControls"));
  // One way to close, for "close", "cancel" and a rule that was made.
  assert.match(button, /const close = \(\) => \{[^}]*forgetOpener\(router, "slo", "host", "metric", "job", "service"\)/);
  assert.match(button, /onClick=\{form \? close : /);
  assert.match(button, /onDone=\{close\}/);

  const settings = component("settings/SettingsSuite.tsx");
  assert.match(settings, /const show = \(next: Tab\) => \{[^}]*forgetOpener\(router, "upgraded", "tab", "sign-in"\)/);
  assert.match(settings, /onClick=\{\(\) => show\(t\)\}/);
});
