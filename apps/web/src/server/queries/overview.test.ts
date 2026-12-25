import assert from "node:assert/strict";
import test from "node:test";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { queryOverview } from "./overview";

test("the front page says of its last point that it is not finished, and only when it is not", async () => {
  const read = async (now: string, ...times: string[]) => {
    const rows = times.map((t) => ({ t, requests: "75", errors: "0", p50: 1, p95: 2, tokens: "10", cost_usd: 0 }));
    const stats = { requests: "0", error_traces: "0", p95: 0, cost_usd: 0, prev_requests: "0", prev_error_traces: "0", prev_p95: 0, prev_cost_usd: 0 };
    const ch = { queryRows: async (sql: string) => (sql.includes("AS t,") ? rows : [stats]) } as unknown as ScopedClickHouse;
    const real = Date.now;
    Date.now = () => Date.parse(`2030-01-01T${now}Z`);
    try {
      const { points, unfinished } = await queryOverview(ch, "6h");
      assert.equal(points.length, times.length, "every point stays");
      return unfinished;
    } finally {
      Date.now = real;
    }
  };
  assert.deepEqual(await read("05:07:20", "04:45", "05:00"), { minutes: 6, of: 15 });
  assert.deepEqual(await read("05:00:20", "04:45"), { minutes: 14, of: 15 }, "its last minute is still arriving");
  assert.equal(await read("05:07:20", "04:30", "04:45"), undefined, "nothing came since a quarter of an hour that is over");
  assert.equal(await read("05:07:20"), undefined);
});
