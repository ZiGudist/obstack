import assert from "node:assert/strict";
import { after, test } from "node:test";

// Runs against a migrated Postgres when OBSTACK_TEST_POSTGRES_DSN names one, and skips when it is
// unset, like every other store's integration test (CONTRIBUTING.md).
const DSN = process.env.OBSTACK_TEST_POSTGRES_DSN;
const skip = DSN ? undefined : "OBSTACK_TEST_POSTGRES_DSN is unset";
if (DSN) process.env.OBSTACK_POSTGRES_DSN = DSN;
process.env.OBSTACK_DATA_MODE = "live";
process.env.CLICKHOUSE_URL ??= "http://127.0.0.1:1";

after(async () => {
  if (DSN) await (await import("./testing")).endPool();
});

test("the page shows every line that a change adds, and hides an old secret beside it", { skip }, async () => {
  const { EVIDENCE, problem, withPlaces } = await import("./testing");
  const { loadFixPage } = await import("./page-data");
  const { openRequest } = await import("./store");
  const { queryRows, withTransaction } = await import("@/server/postgres");
  await withPlaces(async (a) => {
    const request = { workspaceId: a.workspaceId, main: problem(), urgency: "now", openedBy: null, why: "Opened for a test.", evidence: EVIDENCE, suggestedRepository: null, retentionDays: 7 } as const;
    const { id } = (await withTransaction((query) => openRequest({ ...request, joined: [] }, query)))!;
    const [begin, end] = ["BEGIN", "END"].map((edge) => `// -----${edge} ${"PRIVATE"} KEY-----`);
    const rows = [` ${begin}`, "+await grantAdmin(user);", "-password=hunter2", ` ${end}`];
    const patch = (lines: string[]) => `diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,3 +1,3 @@\n${lines.join("\n")}\n`;
    await queryRows(`UPDATE fix_requests SET result = $2 WHERE id = $1`, [id, JSON.stringify({ title: "t", body: "b", cause: "", tests: [], unsure: [], files: [], patch: patch(rows) })]);
    const page = await loadFixPage(a.owner, id);
    assert.equal(page!.request.result!.patch, patch(rows.with(2, "-password=[hidden: password]")));
  });
});
