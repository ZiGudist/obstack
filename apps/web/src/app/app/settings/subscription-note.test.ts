import assert from "node:assert/strict";
import test from "node:test";
import { subscriptionNote } from "./subscription-note";

// run with: npm test --workspace apps/web
//
// The sentence on the plan card. It is read by somebody who pays, so each case is
// pinned whole. None of them says month or year, because the note doesn't know which one
// was paid for.
const note = (dates: { renewsAt?: string; endsAt?: string }, retentionAfterDays: number | null = 7) =>
  subscriptionNote({
    planName: "Pro",
    renewsAt: dates.renewsAt ? new Date(dates.renewsAt) : null,
    endsAt: dates.endsAt ? new Date(dates.endsAt) : null,
    retentionAfterDays,
    now: new Date("2026-12-26T12:00:00Z"),
  });

const AFTER =
  "After you cancel, it stays until the end of the time you paid for. " +
  "Then the workspace is on Free, and the daily clean-up deletes data older than 7 days.";

test("before a cancellation it says when Pro renews", () => {
  assert.equal(
    note({ renewsAt: "2027-01-25T21:14:03Z" }),
    `Pro renews on Jan 25, 2027 (UTC), and keeps renewing until you cancel. ${AFTER}`,
  );
});

test("without a date, or with one that has passed, it names none", () => {
  for (const dates of [{}, { renewsAt: "2026-12-26T11:59:59Z" }]) {
    assert.equal(note(dates), `Pro keeps renewing until you cancel. ${AFTER}`);
  }
});

test("after a cancellation it says until when, and what then", () => {
  // The last hour of the day in UTC, which is the next day further east.
  assert.equal(
    note({ endsAt: "2027-01-25T23:30:00Z" }),
    "Pro was cancelled. It stays until Jan 25, 2027 (UTC), the end of the time you paid for. " +
      "Then the workspace is on Free, and the daily clean-up deletes data older than 7 days.",
  );
  assert.doesNotMatch(note({ endsAt: "2027-01-25T23:30:00Z" }), /renews/);
});

test("an end that has passed is not announced as one to come", () => {
  assert.equal(
    note({ endsAt: "2026-12-26T11:00:00Z" }),
    "Pro was cancelled, and the time you paid for ended on Dec 26, 2026 (UTC). " +
      "Once Polar confirms it, the workspace is on Free, and the daily clean-up deletes data older than 7 days.",
  );
});

test("a catalog without a free plan leaves out the days", () => {
  assert.match(note({ endsAt: "2027-01-25T23:30:00Z" }, null), /Then the workspace is on Free\.$/);
});
