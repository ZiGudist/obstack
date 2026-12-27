import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { LONG_TEXT } from "@/lib/attribute-names";
import { forWorkspace, type ScopedClickHouse } from "@/server/clickhouse";
import { ReadTimeout } from "@/server/telemetry-store";
import { seed } from "@/server/testing/telemetry";
import { queryAttributeNames } from "./attribute-names";

// run with: docker compose -f deploy/compose/docker-compose.yml up -d --wait clickhouse
// then:     npm test --workspace apps/web
//
// What the statements count, in the store of this run (`testing/telemetry.ts`): the rule
// itself is in `lib/attribute-names.test.ts`.

const run = randomBytes(4).toString("hex");
const WORKSPACE = `ws_it_${run}`;
const OTHER = `ws_itb_${run}`;
const BUSY = `ws_itc_${run}`;

let count = 0;
const span = (workspace_id: string, minutesAgo: number, attributes: Record<string, string>) => ({
  workspace_id,
  trace_id: randomBytes(16).toString("hex"),
  span_id: String(++count).padStart(16, "0"),
  name: "POST /chat",
  service: "shop",
  start_time: new Date(Date.now() - minutesAgo * 60_000).toISOString().slice(0, 23).replace("T", " "),
  duration_ns: "1000000",
  attributes,
});
const times = <T>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i));

test("the names that a workspace's newest spans carry", async (t) => {
  const reason = await seed.skipReason();
  if (reason) return t.skip(reason);
  t.after(() => seed.close());

  await seed.insert({
    table: "spans",
    format: "JSONEachRow",
    values: [
      ...times(30, (i) =>
        span(WORKSPACE, 5, {
          "http.route": "/chat",
          "app.step": i % 2 ? "plan" : "answer",
          "gen_ai.response.id": `resp_${i}`,
          "tool.result": i === 0 ? "é".repeat(LONG_TEXT + 1) : "short",
          "note.full": "é".repeat(LONG_TEXT),
          blank: "",
          [`${OTHER}.tag`]: "a value can name anybody",
        }),
      ),
      ...times(25, (i) => span(WORKSPACE, 5, { "user.id": `u-${i}`, "http.route": "/pay" })),
      span(WORKSPACE, 5, { "größe 🙂": "'; DROP TABLE spans; --", __proto__x: "1", [" padded"]: "1" }),
      span(WORKSPACE, 90, { "two.hours": "1" }),
      span(WORKSPACE, 60 * 24 * 3, { "three.days": "1" }),
      ...times(3, () => span(OTHER, 5, { "their.secret_name": "1", "user.id": "u-1" })),
      span(BUSY, 6, { "too.old": "1" }),
      ...times(2_000, () => span(BUSY, 5, { "on.every": "1" })),
    ],
  });

  const names = (workspace: string, hours: number) => queryAttributeNames(forWorkspace(workspace), hours);
  const lastHour = ["user.id", "http.route", "app.step", "note.full", `${OTHER}.tag`, "__proto__x", "größe 🙂"];

  await t.test("users first, then by spans; no text, no id of each span, no blank", async () => {
    assert.deepEqual(await names(WORKSPACE, 1), lastHour);
  });
  await t.test("no further back than the range", async () => {
    assert.deepEqual((await names(WORKSPACE, 24)).filter((name) => !lastHour.includes(name)), ["two.hours"]);
    assert.deepEqual((await names(WORKSPACE, 24 * 7)).filter((name) => !lastHour.includes(name)), ["three.days", "two.hours"]);
  });
  await t.test("another workspace has its own names, and one without spans has none", async () => {
    assert.deepEqual(await names(OTHER, 24), ["user.id", "their.secret_name"]);
    assert.deepEqual(await names(`ws_itd_${run}`, 24), []);
  });
  await t.test("only the newest 2,000 spans are looked at", async () => {
    assert.deepEqual(await names(BUSY, 24), ["on.every"]);
  });
});

test("a store that takes too long means no names, and any other failure is one", async () => {
  const failing = (error: Error) => ({ queryRows: async (_sql: string, _params: unknown, seconds: number) => (assert.equal(seconds, 2), Promise.reject(error)) }) as unknown as ScopedClickHouse;
  assert.deepEqual(await queryAttributeNames(failing(new ReadTimeout(null)), 24), []);
  await assert.rejects(queryAttributeNames(failing(new Error("no store")), 24), /no store/);
});
