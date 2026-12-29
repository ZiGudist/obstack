import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { planChoices } from "@/app/app/settings/plan-choices";
import { HOSTED_PLANS } from "@/lib/plans";
import type { PaidPlan } from "@/server/billing";
import type { LiveSettings } from "./SettingsSuite";

// run with: npm test --workspace apps/web
//
// The buttons of "change plan": what each says, what it costs, and what its form sends.
// The tab itself has no hook, so it is called like a function and its parts are opened.
const require = createRequire(import.meta.url);
// The one thing `next/link` and the icons need that React lacks here (`signup/mock-mode.test.ts`).
const react = require("react");
react.createContext ??= () => ({});
react.useContext ??= () => "ws_drawn"; // the workspace that a form was drawn for

type Element = { type?: unknown; props?: Record<string, unknown> };

/** Every element and string, with our own components opened. Links and icons stay closed. */
function flatten(node: unknown, out: (Element | string)[] = []): (Element | string)[] {
  if (typeof node === "string" || typeof node === "number") out.push(String(node));
  else if (Array.isArray(node)) for (const child of node) flatten(child, out);
  else if (node && typeof node === "object") {
    const el = node as Element;
    if (typeof el.type === "function") return flatten(el.type(el.props), out);
    out.push(el);
    flatten(el.props?.children, out);
  }
  return out;
}
const words = (node: unknown) => flatten(node).filter((n) => typeof n === "string").join("").replace(/\s+/g, " ").trim();

const plan = (id: keyof typeof HOSTED_PLANS, name: string) => {
  const { priceUsd, events, series, retentionDays } = HOSTED_PLANS[id];
  return { id, name, priceUsdMonth: priceUsd, eventQuota: events, seriesLimit: series, retentionDays };
};

async function tab(asked: { planId?: string; openYearly: readonly PaidPlan[]; pays?: boolean; agreed?: boolean }) {
  const { LiveBillingTab } = await import("./SettingsSuite");
  const { planId = "free", openYearly, pays = false, agreed = false } = asked;
  const billing = {
    planName: planId,
    agreed,
    eventsUsed: 0,
    eventQuota: 1,
    explainUsed: 0,
    explainQuota: 1,
    seriesToday: 0,
    seriesLimit: 1,
    retentionDays: 7,
    plans: planChoices({
      plans: [plan("free", "Free"), plan("pro", "Pro"), plan("scale", "Scale")],
      planId,
      agreed,
      open: ["pro", "scale"],
      openYearly,
      subscription: pays ? { canManage: true, cancelled: false } : null,
    }),
    soldYearly: openYearly.length > 0,
    subscription: null,
  };
  const tree = LiveBillingTab({ live: { billing } as unknown as LiveSettings });
  const forms = flatten(tree).filter((n): n is Element => typeof n === "object" && n.type === "form");
  return {
    words: words(tree),
    buttons: forms.map((form) => {
      const inside = flatten(form.props?.children).filter((n): n is Element => typeof n === "object");
      return {
        says: words(form),
        label: inside.find((n) => n.type === "button")?.props?.["aria-label"],
        sends: Object.fromEntries(inside.filter((n) => n.type === "input").map((n) => [n.props?.name, n.props?.value])),
      };
    }),
  };
}

test("each plan is paid by the month or by the year, and a form sends the choice and no price", async () => {
  const { buttons, words } = await tab({ openYearly: ["pro", "scale"] });
  const workspaceId = "ws_drawn";
  assert.deepEqual(buttons, [
    // The words the pricing page tells people to press.
    { says: "Upgrade to Pro", label: undefined, sends: { workspaceId, planId: "pro" } },
    { says: "Pay yearly", label: "Pay yearly for Pro", sends: { workspaceId, planId: "pro", every: "year" } },
    { says: "Upgrade to Scale", label: undefined, sends: { workspaceId, planId: "scale" } },
    { says: "Pay yearly", label: "Pay yearly for Scale", sends: { workspaceId, planId: "scale", every: "year" } },
  ]);
  assert.match(words, /\$49\/mo.*\$490\/yr, two months free.*\$199\/mo.*\$1,990\/yr, two months free/);
});

test("without a yearly product there is no word of a year", async () => {
  const { buttons, words } = await tab({ openYearly: [] });
  assert.deepEqual(buttons.map(({ says }) => says), ["Upgrade to Pro", "Upgrade to Scale"]);
  assert.doesNotMatch(words, /year|\/yr/);
  // One plan without one hides that plan's only.
  assert.deepEqual((await tab({ openYearly: ["scale"] })).buttons.map(({ says }) => says), [
    "Upgrade to Pro",
    "Upgrade to Scale",
    "Pay yearly",
  ]);
});

test("somebody who pays has Polar's page and no yearly button, and is told how to get there", async () => {
  const sold = await tab({ planId: "pro", openYearly: ["pro", "scale"], pays: true });
  assert.deepEqual(sold.buttons, [{ says: "Upgrade to Scale", label: undefined, sends: {} }]);
  const said = /where you change the plan, or between monthly and yearly\s*\. It counts from that moment, and Polar settles the difference at once\./;
  assert.match(sold.words, said);
  const unsold = await tab({ planId: "pro", openYearly: [], pays: true });
  assert.match(unsold.words, /where you change the plan\s*\. It counts from that moment, and Polar settles the difference at once\./);
  assert.doesNotMatch(unsold.words, /yearly/);
});

test("a company with limits of its own is told who changes them, and has nothing to press", async () => {
  const { buttons, words } = await tab({ planId: "agreed_ws_1", openYearly: ["pro", "scale"], agreed: true });
  assert.deepEqual(buttons, []);
  assert.match(words, /These are the limits your company agreed with us in writing\. To change them, write to us\s*\./);
  assert.doesNotMatch(words, /change plan|Upgrade/);
  assert.doesNotMatch((await tab({ openYearly: [] })).words, /in writing/);
});
