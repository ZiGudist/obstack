import assert from "node:assert/strict";
import test from "node:test";
import { usageBannerNotice } from "@/lib/usage-notice";

// run with: npm test --workspace apps/web
//
// The usage banner's show-or-not math.

// B5-1: a zero or absent quota is degenerate — the divide is Infinity or NaN, not
// a percentage. The banner must render nothing rather than "Infinity% used" or a
// false "sampling active". Red-provable by dropping the `eventQuota > 0` guard:
// with it gone, `12_345 / 0` is Infinity, `Infinity < 70` is false, and the
// function returns a notice with `pct: Infinity` instead of null.
test("B5-1: a zero / degenerate quota suppresses the banner", () => {
  assert.equal(usageBannerNotice(12_345, 0), null, "events over a zero quota is no percentage");
  assert.equal(usageBannerNotice(0, 0), null, "a never-metered workspace raises nothing");
  assert.equal(usageBannerNotice(1, -50), null, "a negative quota is degenerate too");
  // The control: a real quota at the same usage DOES surface, so the nulls above
  // are the guard firing and not the function refusing everything.
  assert.notEqual(usageBannerNotice(12_345, 15_000), null);
});

// B5-2: the banner appears from 70.0% on, not 69.5%. The threshold is compared
// against the UNROUNDED ratio; rounding is for the printed number only.
// Red-provable by comparing the rounded percentage instead: `Math.round(69.5)` is
// 70, which is not `< 70`, so 34750/50000 would surface half a point early.
test("B5-2: the threshold reads the unrounded ratio, not the rounded percentage", () => {
  assert.equal(usageBannerNotice(34_750, 50_000), null, "69.5% is below the 70% line");
  assert.equal(usageBannerNotice(34_999, 50_000), null, "just under 70% stays hidden");
  // The boundary itself, and the control that the nulls above are a real cut-off:
  // 70.0% exactly surfaces, and its printed percentage is the honest 70.
  const at70 = usageBannerNotice(35_000, 50_000);
  assert.notEqual(at70, null, "70.0% surfaces");
  assert.equal(at70?.pct, 70);
});

// The unclamped, honest overage the copy depends on (D163): at and past the quota
// the notice reports over-quota, and the percentage is not capped at 100.
test("over quota is reported unclamped", () => {
  const atQuota = usageBannerNotice(50_000, 50_000);
  assert.equal(atQuota?.overQuota, true, "AT the quota counts as over (D163)");
  const past = usageBannerNotice(66_500, 50_000);
  assert.equal(past?.overQuota, true);
  assert.equal(past?.pct, 133, "a workspace a third over is told 133%, not a tidy 100%");
});
