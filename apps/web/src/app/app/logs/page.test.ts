import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

// run with: npm test --workspace apps/web

const source = (file: string) => readFileSync(path.join(import.meta.dirname, file), "utf8");

/**
 * That the query does not wait is in `server/queries/logs.test.ts`. The page has two
 * more ways to wait: to await the promise, and to read it with `use`, which holds back
 * a filter change until the servers are there. Neither can be seen from the outside
 * without a browser and a slow store.
 */
test("neither the page nor the filter bar makes the lines wait for the servers", () => {
  const page = source("page.tsx");
  assert.ok(page.includes("late={result.late}"), "the promise is handed on as it is");
  assert.equal(page.match(/await [^;]*/g)?.some((waited) => waited.includes("late")), false);
  const bar = source("../../../components/logs/LogsExplorer.tsx");
  assert.ok(bar.includes("late.then("), "the filter bar takes the servers when they come");
  assert.doesNotMatch(bar, /\buse\(|\buse[,\s}][^;]*from "react"|<Suspense/);
});
