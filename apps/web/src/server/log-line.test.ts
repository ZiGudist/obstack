import assert from "node:assert/strict";
import test from "node:test";
import { HOSTILE_URL_VALUES } from "@/lib/hostile-url-values";
import { lookBackMs } from "@/lib/look-back";
import { EMPTY_LOGS_FILTERS, olderLogsHref, type LogsFilters } from "@/lib/logs-filter";
import type { ScopedClickHouse } from "./clickhouse";
import type { WorkspaceData } from "./data";
import { olderLogsResponse } from "./log-line";
import { queryOlderLogs } from "./queries/logs";

// run with: npm test --workspace apps/web

const NOW_MS = Date.UTC(2026, 11, 25, 9);
const LINE = `1798189200000000001-a b&c=d-${"0f".repeat(16)}-3`;

/** The route's answer, over a store that only writes down what it is asked for. */
function route() {
  const asked: Record<string, unknown>[] = [];
  const ch = {
    async queryRows(_sql: string, params: Record<string, unknown>) {
      asked.push(params);
      return [];
    },
  } as ScopedClickHouse;
  const data = { olderLogs: (...args: Parameters<WorkspaceData["olderLogs"]>) => queryOlderLogs(ch, ...args) } as WorkspaceData;
  return { asked, get: (href: string) => olderLogsResponse(data, new URL(href, "http://x").searchParams) };
}

test("the older lines are asked for with every filter, the clock of the list and the line it ended with", async () => {
  const filters: LogsFilters = {
    ...EMPTY_LOGS_FILTERS, q: "two words", sev: "warn", service: "cart", namespace: "shop", pod: "cart-1", host: "web-1", onTrace: true, range: "24h",
  };
  const { asked, get } = route();
  assert.equal((await get(olderLogsHref(filters, NOW_MS, LINE))).status, 200);
  assert.deepEqual(asked, [{
    since_ms: NOW_MS - lookBackMs("24h"), until_ms: 0, min_rank: 2, service: "cart", namespace: "shop", pod: "cart-1", host: "web-1", on_trace_only: 1,
    fetch_limit: 201, q0: "two", q1: "words", at_ns: "1798189200000000001", trace_id: "a b&c=d", print: "0f".repeat(16), seen: 4,
  }]);

  const span = { fromMs: NOW_MS - 5_000, toMs: NOW_MS - 1_000 };
  await get(olderLogsHref({ ...EMPTY_LOGS_FILTERS, span }, NOW_MS, LINE));
  assert.deepEqual([asked[1].since_ms, asked[1].until_ms], [span.fromMs, span.toMs]);
});

test("a position or a clock that is none is a 400, and no store is asked", async () => {
  const { asked, get } = route();
  const good = olderLogsHref(EMPTY_LOGS_FILTERS, NOW_MS, LINE);
  for (const value of [...HOSTILE_URL_VALUES.flat(), "9223372036854775808", "0", " "]) {
    for (const key of ["now", "after"]) {
      const url = new URL(good, "http://x");
      url.searchParams.set(key, value);
      assert.equal((await get(url.href)).status, 400, `${key}=${value.slice(0, 40)}`);
    }
  }
  assert.equal((await get("/app/logs/older")).status, 400);
  assert.deepEqual(asked, []);
});
