import assert from "node:assert/strict";
import test from "node:test";
import { HOSTED_PLANS } from "@/lib/plans";
import type { Plan } from "@/server/usage";
import { planChoices } from "./plan-choices";

// run with: npm test --workspace apps/web
//
// Which plan has a button in the settings, and where it leads: ours to a checkout,
// Polar's page for somebody who pays already, and none where it would fail.
const row = (id: keyof typeof HOSTED_PLANS, name: string): Plan => {
  const { priceUsd, events, series, retentionDays } = HOSTED_PLANS[id];
  return { id, name, priceUsdMonth: priceUsd, eventQuota: events, seriesLimit: series, retentionDays };
};
const [FREE, PRO, SCALE] = [row("free", "Free"), row("pro", "Pro"), row("scale", "Scale")];
const BOTH = ["pro", "scale"] as const;
const paying = { canManage: true, cancelled: false };

const shown = (asked: Partial<Parameters<typeof planChoices>[0]>) =>
  planChoices({ plans: [FREE, PRO, SCALE], planId: "free", open: BOTH, subscription: null, ...asked }).map(
    ({ button, way }) => [button, way],
  );

test("on Free, both paid plans have a checkout of their own", () => {
  assert.deepEqual(shown({}), [["Upgrade to Pro", "checkout"], ["Upgrade to Scale", "checkout"]]);
});

test("a subscription leads to Polar's page, up and down, and never to a checkout", () => {
  assert.deepEqual(shown({ planId: "pro", subscription: paying }), [["Upgrade to Scale", "polar"]]);
  assert.deepEqual(shown({ planId: "scale", subscription: paying }), [["Change to Pro", "polar"]]);
});

test("only the owner can go there, and a cancelled plan is not changed", () => {
  assert.deepEqual(shown({ planId: "pro", subscription: { canManage: false, cancelled: false } }), [["Upgrade to Scale", "owner"]]);
  assert.deepEqual(shown({ planId: "pro", subscription: { canManage: true, cancelled: true } }), [["Upgrade to Scale", "cancelled"]]);
});

test("a plan given by hand has no subscription, so more is bought with a checkout", () => {
  assert.deepEqual(shown({ planId: "pro" }), [["Upgrade to Scale", "checkout"]]);
  assert.deepEqual(shown({ planId: "scale" }), []);
});

test("in no state between the release, its migration and its setting is there a button that fails", () => {
  // The row is there and the setting isn't.
  assert.deepEqual(shown({ open: ["pro"] }), [["Upgrade to Pro", "checkout"], ["Upgrade to Scale", "closed"]]);
  assert.deepEqual(shown({ open: ["pro"], planId: "pro", subscription: paying }), [["Upgrade to Scale", "closed"]]);
  // The setting is there and the row isn't.
  assert.deepEqual(shown({ plans: [FREE, PRO] }), [["Upgrade to Pro", "checkout"]]);
  assert.deepEqual(shown({ plans: [FREE, PRO], planId: "pro", subscription: paying }), []);
  // Nothing is connected yet.
  assert.deepEqual(shown({ open: [] }), [["Upgrade to Pro", "closed"], ["Upgrade to Scale", "closed"]]);
});
