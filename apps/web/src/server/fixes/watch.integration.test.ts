import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { seed } from "@/server/testing/telemetry";

// Both stores: once as it is, and once with OBSTACK_TEST_TELEMETRY_STORE=postgres (CONTRIBUTING.md).
//
// From spans in the store to a verdict after the merge, with the real reading, deciding and
// evidence. Only the code host and the agent are the stand-ins.
process.env.OBSTACK_DATA_MODE = "live";
process.env.BETTER_AUTH_SECRET ??= "a secret for these tests, long enough to be one";
delete process.env.OBSTACK_BILLING_MODE;

const POSTGRES = process.env.OBSTACK_TEST_POSTGRES_DSN;
if (POSTGRES) process.env.OBSTACK_POSTGRES_DSN = POSTGRES;
let why: string | null = "OBSTACK_TEST_POSTGRES_DSN is unset: no Postgres for the requests (CONTRIBUTING.md)";

before(async () => {
  if (POSTGRES) why = await seed.skipReason();
});
after(async () => {
  if (POSTGRES) await (await import("./testing")).endPool();
  await seed.close();
});

const MINUTE = 60_000;
const errors = (workspaceId: string, service: string, times: number) => {
  const now = Date.now();
  return Array.from({ length: times }, (_, n) => ({
    workspace_id: workspaceId,
    trace_id: randomBytes(16).toString("hex"),
    span_id: randomBytes(8).toString("hex"),
    parent_span_id: "",
    name: "POST /pay",
    service,
    environment: "production",
    layer: "api",
    start_time: new Date(now - (n + 1) * MINUTE).toISOString().slice(0, 23).replace("T", " ") + "000000",
    duration_ns: "5000000",
    status_code: "error",
    status_message: "TypeError: Cannot read properties of undefined (reading 'cents')",
  }));
};

test("errors in the store become one request, a change, and a verdict", async (t) => {
  if (why) return t.skip(why);
  const [{ makeWorld, readyToFix, withPlaces }, lifecycle, store, { queryRows }, { realDeps }, { listIssues }, { forWorkspace }] = await Promise.all([
    import("./testing"), import("./lifecycle"), import("./store"), import("@/server/postgres"), import("./providers"), import("@/server/queries/issues"), import("@/server/clickhouse"),
  ]);
  await withPlaces(async (a, b) => {
    const { workspaceId } = a;
    await seed.insert({ table: "spans", format: "JSONEachRow", values: [...errors(workspaceId, "shop", 12), ...errors(b.workspaceId, "shop", 12)] });
    const world = { ...makeWorld(), problems: realDeps().problems };
    await queryRows(`INSERT INTO notification_channels (id, workspace_id, name, kind, target) VALUES ($1, $1, 'x', 'webhook', 'https://example.test/x')`, [workspaceId]);
    await store.setChannel(workspaceId, workspaceId, queryRows);
    await store.setWatching(workspaceId, true, queryRows);
    const connectionId = await readyToFix(a);

    const turn = () => lifecycle.tick(world, 20_000, [workspaceId, b.workspaceId]);
    assert.deepEqual(await turn(), { moved: 0, cleaned: 0, expired: 0, watched: 1, followed: 0, tickets: 0, told: 0, posted: 0, failed: 0 }, "the other workspace did not ask to be watched");
    const [request, ...others] = await store.listRequests(workspaceId, queryRows);
    assert.deepEqual(others, []);
    assert.deepEqual([request.status, request.urgency, request.service, request.environmentKind, request.occurrences], ["waiting", "now", "shop", "production", 12]);
    const { evidence } = (await store.loadRequest(workspaceId, request.id, queryRows))!;
    assert.ok(evidence!.runs[0].text.includes("Cannot read properties"));
    assert.equal((await queryRows(`SELECT 1 FROM alert_events WHERE workspace_id = $1 AND link = $2`, [workspaceId, `/app/horus/${request.id}`])).length, 1);

    // The same error from the Issues page leads to the same request, and to none from elsewhere.
    const { issues } = await listIssues(forWorkspace(workspaceId));
    assert.equal(await lifecycle.requestFix(a.member, issues[0].fingerprint, world), request.id);
    assert.notEqual(await lifecycle.requestFix(b.member, issues[0].fingerprint, world), request.id);

    await lifecycle.approve(a.owner, request.id, { connectionId, repositoryId: "101" }, world);
    await turn();
    await lifecycle.openPullRequest(a.owner, request.id, world);
    const merge = () => queryRows(`UPDATE fix_requests SET status = 'merged', merged_at = now() - interval '25 hours', verdict = NULL, lease_until = NULL WHERE id = $1`, [request.id]);
    await merge();
    await turn();
    const verdict = async () => (await store.loadRequest(workspaceId, request.id, queryRows))!.verdict;
    assert.equal(await verdict(), "continues");

    // The same question half a day later, with nothing new in the store.
    const { context } = world.problems;
    world.problems.context = (id) => ({ ...context(id), nowMs: Date.now() + 13 * 60 * MINUTE });
    await merge();
    await turn();
    assert.equal(await verdict(), "no_traffic");
  });
});
