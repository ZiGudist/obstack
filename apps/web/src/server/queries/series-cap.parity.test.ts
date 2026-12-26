import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { HOSTED_PLANS } from "@/lib/plans";
import { SERIES_CAP } from "@/server/plan-limits";

// run with: npm test --workspace apps/web
//
// D385 (S6.1 T7 round 2): SERIES_CAP is a genuinely cross-language literal —
// services/ingest/internal/mapping/metrics.go's DefaultSeriesCap is ingest's own
// ENFORCEMENT of the D363 §2 cardinality cap where no plan applies; plan-limits.ts's
// copy exists only so the pages can state the same number without importing Go. Nothing makes the two agree by
// construction — exactly the failure class `layer_contract_test.go` exists to
// catch for mapping.go's `Layer*` constants vs apps/web/src/lib/types.ts's
// `Layer` union (PR #3). This is that same shape, mirrored from the TS side:
// read the Go source's real declaration, parse it, compare it against the
// value this file actually exports — never restate the Go number as a SECOND
// TS constant to check against, which would be a third place to update.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const METRICS_GO = path.join(
  HERE,
  "../../../../../services/ingest/internal/mapping/metrics.go",
);

test("D385: SERIES_CAP is the same number as metrics.go's DefaultSeriesCap, parsed from its real source", () => {
  const source = readFileSync(METRICS_GO, "utf8");
  const match = source.match(/const DefaultSeriesCap = ([\d_]+)/);
  assert.ok(
    match,
    "metrics.go's DefaultSeriesCap constant moved or was renamed — update this test's regex, do not restate the number",
  );
  const goValue = Number(match![1].replaceAll("_", ""));
  assert.equal(
    SERIES_CAP,
    goValue,
    "plan-limits.ts's SERIES_CAP has drifted from metrics.go's DefaultSeriesCap — the two languages must agree on the D363 §2 cap",
  );
});

test("the largest cap that ingest knows is the largest plan's", () => {
  // Ingest gives it to a workspace whose plan it could not read. A smaller one would
  // refuse series that somebody pays for.
  const match = readFileSync(METRICS_GO, "utf8").match(/const LargestPlanCap = ([\d_]+)/);
  assert.ok(match, "metrics.go's LargestPlanCap constant moved or was renamed");
  assert.equal(Number(match[1].replaceAll("_", "")), Math.max(...Object.values(HOSTED_PLANS).map((plan) => plan.series)));
});
