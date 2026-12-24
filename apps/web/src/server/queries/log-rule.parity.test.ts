import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { NOT_CONTENT_CARRIER, SEVERITY_RANK, SEVERITY_RANK_PG } from "./logs";
import { splitSearchTerms } from "./traces";

// run with: npm test --workspace apps/web
//
// An alert rule on log lines counts in Go what the Logs screen shows here
// (`matching`, logs.ts). `log-rule.integration.test.ts` and Go's eval_log_test.go
// judge the same lines on a store. This half needs none, so it runs everywhere.
const ALERTING = path.resolve(import.meta.dirname, "../../../../../services/ingest/internal/alerting");

test("the evaluator reads a line's severity, and what is a line at all, as the Logs screen does", () => {
  const flat = (sql: string) => sql.replace(/\s+/g, " ");
  const go = flat(readFileSync(path.join(ALERTING, "eval_log.go"), "utf8"));
  for (const [name, sql] of Object.entries({ SEVERITY_RANK, SEVERITY_RANK_PG, NOT_CONTENT_CARRIER })) {
    assert.ok(go.includes(flat(sql)), `${name} of queries/logs.ts is not in eval_log.go: a rule would count other lines than the screen shows`);
  }
});

test("the evaluator splits a text into the same words", () => {
  const { terms } = JSON.parse(readFileSync(path.join(ALERTING, "testdata/log-fixtures.json"), "utf8")) as {
    terms: { text: string; terms: string[] }[];
  };
  assert.ok(terms.length > 0);
  for (const { text, terms: words } of terms) {
    assert.deepEqual(splitSearchTerms(text), words, JSON.stringify(text));
  }
});
