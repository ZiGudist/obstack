import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import type { Severity } from "@/lib/types";
import { forWorkspace } from "@/server/clickhouse";
import { forStore, ReadTimeout } from "@/server/telemetry-store";
import { seed } from "@/server/testing/telemetry";

// run with: docker compose -f deploy/compose/docker-compose.yml up -d --wait clickhouse ingest
// then:     npm test --workspace apps/web
//
// The web half of what an alert rule on log lines counts. The lines and the numbers
// are the ones that the evaluator's TestLogLegCountsTheLinesTheScreenShows has.
process.env.OBSTACK_DATA_MODE = "live";

type Line = { id: string; severity_number: number; severity_text: string; service: string; body: string; prompt?: string; minutes_ago?: number };
type Match = { name: string; service: string | null; minSeverity: Severity | null; text: string | null; ids: string[] };

const { lines, matches } = JSON.parse(
  readFileSync(
    path.resolve(import.meta.dirname, "../../../../../services/ingest/internal/alerting/testdata/log-fixtures.json"),
    "utf8",
  ),
) as { lines: Line[]; matches: Match[] };

test("the Logs screen lists, and the alert form counts, the lines a rule counts", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);
  t.after(() => seed.close());
  const { countLogLines, logServices, queryLogSearch } = await import("./logs");

  const own = `ws_rule_${randomBytes(4).toString("hex")}`;
  const now = Date.now();
  await seed.insert({
    table: "logs",
    format: "JSONEachRow",
    values: [own, `${own}_b`].flatMap((workspace_id) =>
      lines.map(({ id, minutes_ago = 0, ...line }) => ({
        ...line,
        workspace_id,
        // Whose line it is, for the list. Nothing filters by it.
        trace_id: id,
        timestamp: new Date(now - 10_000 - minutes_ago * 60_000).toISOString().slice(0, 23).replace("T", " "),
      })),
    ),
  });

  const ch = forWorkspace(own);
  for (const { name, service, minSeverity, text, ids } of matches) {
    const filter = { service: service ?? undefined, minSeverity: minSeverity ?? undefined, q: text ?? undefined };
    // The window of a rule, and of the link in its message.
    const window = { span: { fromMs: now - 5 * 60_000, toMs: now + 1000 } };
    const listed = (await queryLogSearch(ch, { ...filter, ...window })).logs.map((line) => line.traceId);
    assert.deepEqual(listed.sort(), [...ids].sort(), `${name}: the list`);
    assert.equal(await countLogLines(ch, { ...filter, ...window }), ids.length, `${name}: the count`);
  }

  // A window that ends before now, as an alert's link has.
  const old = { fromMs: now - 45 * 60_000, toMs: now - 5 * 60_000 };
  const linked = await queryLogSearch(ch, { minSeverity: "error", service: "nginx", span: old });
  assert.deepEqual(linked.logs.map((line) => line.traceId), ["last hour's error"]);
  assert.deepEqual(linked.services, ["nginx"], "the options come from the same window");
  assert.equal(await countLogLines(ch, { span: old }), 1);
  assert.equal(await countLogLines(ch, { span: { fromMs: old.toMs, toMs: old.toMs + 60_000 } }), 0);

  assert.deepEqual(await logServices(ch), ["agent", "checkout", "nginx", "worker"]);
});

test("a read that takes longer than it was given is told from one that failed", async (t) => {
  const skipReason = await seed.skipReason();
  if (skipReason) return t.skip(skipReason);
  const ch = forWorkspace("ws_rule_slow");
  const slow = forStore(
    "SELECT sleepEachRow(0.5) FROM numbers(6) WHERE {workspace_id:String} != '' SETTINGS max_block_size = 1",
    "SELECT pg_sleep(3) WHERE {workspace_id:String} != ''",
  );
  await assert.rejects(ch.queryRows(slow, {}, 1), ReadTimeout);
  // The store's own limit says so too, in the same code.
  const limited = forStore(`${slow}, max_execution_time = 1`, "SELECT pg_cancel_backend(pg_backend_pid()), pg_sleep(3) WHERE {workspace_id:String} != ''");
  await assert.rejects(ch.queryRows(limited), ReadTimeout);
  await assert.rejects(
    ch.queryRows("SELECT no_such_column WHERE {workspace_id:String} != ''", {}, 1),
    (error) => !(error instanceof ReadTimeout),
  );
});
