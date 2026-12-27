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

const choices = (asked: Partial<Parameters<typeof planChoices>[0]>) =>
  planChoices({ plans: [FREE, PRO, SCALE], planId: "free", open: BOTH, openYearly: BOTH, subscription: null, ...asked });
const shown = (asked: Partial<Parameters<typeof planChoices>[0]>) => choices(asked).map(({ button, way }) => [button, way]);
const yearly = (asked: Partial<Parameters<typeof planChoices>[0]>) => choices(asked).map(({ priceUsdYear }) => priceUsdYear);

test("on Free, both paid plans have a checkout of their own", () => {
  assert.deepEqual(shown({}), [["Upgrade to Pro", "checkout"], ["Upgrade to Scale", "checkout"]]);
});

test("a year is offered where there is a checkout, for ten times the month", () => {
  assert.deepEqual(yearly({}), [490, 1_990]);
  // Given by hand: a checkout too.
  assert.deepEqual(yearly({ planId: "pro" }), [1_990]);
  // Who has a subscription changes to yearly on Polar's page, and the others have no button at all.
  for (const canManage of [true, false]) {
    for (const cancelled of [true, false]) {
      assert.deepEqual(yearly({ planId: "pro", subscription: { canManage, cancelled } }), [null]);
    }
  }
});

test("a plan without a yearly product is sold by the month, and one that isn't open not at all", () => {
  assert.deepEqual(yearly({ openYearly: ["scale"] }), [null, 1_990]);
  assert.deepEqual(yearly({ openYearly: [] }), [null, null]);
  assert.deepEqual(shown({ openYearly: [] }), [["Upgrade to Pro", "checkout"], ["Upgrade to Scale", "checkout"]]);
  assert.deepEqual(yearly({ open: ["pro"] }), [490, null]);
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

test("a company with limits of its own is offered nothing, not even more than it has", () => {
  assert.deepEqual(shown({ planId: "agreed_ws_1", agreed: true }), []);
  assert.deepEqual(shown({ planId: "agreed_ws_1", agreed: true, subscription: paying }), []);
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
