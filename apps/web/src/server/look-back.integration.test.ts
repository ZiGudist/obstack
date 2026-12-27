import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { keptLookBack, offeredLookBacks, type LookBack } from "@/lib/look-back";
import { parseLogsUrl, toLogFilter } from "@/lib/logs-filter";
import { parseTracesUrl, toTraceFilter } from "@/lib/traces-filter";
import { forWorkspace } from "@/server/clickhouse";
import { postgresTelemetry } from "@/server/telemetry-store";
import { seed } from "@/server/testing/telemetry";
import { searchedRangeMs } from "./look-back";
import { queryLogSearch } from "./queries/logs";
import { queryTraceSearch } from "./queries/traces";

// run with: npm test --workspace apps/web (against ClickHouse, or Postgres: CONTRIBUTING.md)

const DAY_MS = 24 * 3_600_000;
/** A workspace that keeps 90 days still has the last of these. No store keeps anything longer. */
const AGES = [0, 3, 25, 80];

test("both lists look back as far as the workspace keeps its data", async (t) => {
  const reason = await seed.skipReason();
  if (reason) return t.skip(reason);
  t.after(() => seed.close());

  const ws = `ws_itlb_${randomBytes(6).toString("hex")}`;
  const ch = forWorkspace(ws);
  const at = (days: number) => `${new Date(Date.now() - days * DAY_MS - 60_000).toISOString().slice(0, 23).replace("T", " ")}000000`;
  const of = (days: number) => ({ workspace_id: ws, trace_id: `${ws}_${days}`, service: "shop" });
  await seed.insert({
    table: "spans",
    format: "JSONEachRow",
    values: AGES.map((days) => ({
      ...of(days), span_id: "s0", name: `GET /${days}`, start_time: at(days), duration_ns: "1000",
      prompt: "refund the order", attributes: { "user.id": "42" },
    })),
  });
  await seed.insert({
    table: "logs",
    format: "JSONEachRow",
    values: AGES.map((days) => ({ ...of(days), timestamp: at(days), body: `refund ${days}`, severity_number: 9 })),
  });

  // What the pages do with an address, for a workspace that keeps its data this long.
  const range = (asked: LookBack, keptDays: number) => keptLookBack(asked, offeredLookBacks(keptDays));
  const traces = async (params: Record<string, string>, keptDays: number) => {
    const inAddress = parseTracesUrl(params);
    const query = toTraceFilter({ ...inAddress, range: range(inAddress.range, keptDays) });
    const { traces, total } = await queryTraceSearch(ch, { ...query, rangeMs: searchedRangeMs(query.rangeMs, inAddress.q) });
    assert.equal(total, traces.length);
    return traces.map(({ id }) => Number(id.split("_").at(-1)));
  };
  const lines = async (params: Record<string, string>, keptDays: number) => {
    const inAddress = parseLogsUrl(params);
    const { logs, services } = await queryLogSearch(ch, toLogFilter({ ...inAddress, range: range(inAddress.range, keptDays) }));
    assert.deepEqual(services, ["shop"]);
    return logs.map(({ body }) => Number(body.split(" ")[1]));
  };

  for (const read of [traces, lines]) {
    assert.deepEqual(await read({}, 30), [0], "the default is what it was");
    assert.deepEqual(await read({ range: "7d" }, 30), [0, 3]);
    assert.deepEqual(await read({ range: "30d" }, 30), [0, 3, 25]);
    assert.deepEqual(await read({ range: "30d", service: "shop" }, 30), [0, 3, 25]);
    assert.deepEqual(await read({ range: "90d" }, 90), AGES);
    assert.deepEqual(await read({ range: "30d" }, 7), [0, 3], "a range that is not kept shows what is");
  }

  const cut = postgresTelemetry() ? [0, 3] : [0, 3, 25];
  assert.deepEqual(await traces({ range: "30d", q: "refund" }, 30), cut);
  assert.deepEqual(await traces({ range: "90d", q: "refund" }, 90), postgresTelemetry() ? cut : AGES);
  assert.deepEqual(await traces({ range: "30d", "filter.user.id": "42" }, 30), [0, 3, 25], "an attribute alone is looked for in all of it");
  assert.deepEqual(await lines({ range: "30d", q: "refund" }, 30), [0, 3, 25], "so is a text in the lines");
});
