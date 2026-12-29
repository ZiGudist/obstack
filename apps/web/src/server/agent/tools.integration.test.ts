import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { forWorkspace } from "@/server/clickhouse";
import { LEFT_OUT, MAY_REPEAT } from "@/server/fixes/model-text";
import { createIncident } from "@/server/incidents";
import { getPool, queryRows, withTransaction } from "@/server/postgres";
import { seed } from "@/server/testing/telemetry";
import type { AgentContext } from "./tools";

// Both stores: once as it is, and once with OBSTACK_TEST_TELEMETRY_STORE=postgres (CONTRIBUTING.md).
// A title is made by the store, so what the agent compares it with has to be made the same way.

const WORKSPACE = `ws_it_tools_${randomBytes(4).toString("hex")}`;
let why: string | null = null;

const LETTER = "Dear Mrs Example, your 3 parcels left the harbour on 14 May, don't wait for them at 'Old Town 7' before the 17th, they come with us";
const QUESTION = 'What does order 8c5f1d3e-0b7a-4c55-9a3e-5d1f0e2b7a61 of "Example & Sons" still need before it can leave the warehouse today?';
const start = `${new Date(Date.now() - 60_000).toISOString().slice(0, 23).replace("T", " ")}000000`;
const run = (letter: string, message: string, said: object = {}) =>
  [{ name: "answer", status_code: "error", status_message: message }, { name: "chat a-model", layer: "llm", status_code: "ok", ...said }].map((rest) => ({
    workspace_id: WORKSPACE,
    trace_id: letter.repeat(32),
    span_id: randomBytes(8).toString("hex"),
    service: "chat",
    layer: "api",
    start_time: start,
    duration_ns: "5000000",
    ...rest,
  }));

before(async () => {
  why = await seed.skipReason();
  if (why) return;
  await seed.insert({
    table: "spans",
    format: "JSONEachRow",
    values: [
      ...run("a", `could not read the answer: ${LETTER}`, { completion: LETTER }),
      ...run("b", `Can't read the answer: ${LETTER}`, { completion: LETTER }),
      ...run("c", `no tool for: ${QUESTION}`, { prompt: JSON.stringify([{ role: "user", content: QUESTION }]) }),
      ...run("d", "connect ECONNREFUSED 10.0.0.5:5432", { prompt: QUESTION }),
      ...run("e", "no stock for 12"),
      // Longer than all that is read at once. Few words, so that only the reading has a limit here.
      ...run("f", `it said: ${LETTER}`, { prompt: `tell me more ${" ".repeat(9_000_000)}`, completion: LETTER }),
    ],
  });
});
after(() => seed.close());

test("a recurring error is told without what was said in its run, as the store has it", async (t) => {
  if (why) return t.skip(why);
  const { runTool } = await import("./tools");
  const { text } = await runTool("list_issues", {}, { ch: forWorkspace(WORKSPACE) } as unknown as AgentContext);
  const titles: string[] = JSON.parse(text).issues.map((issue: { title: string }) => issue.title);
  assert.deepEqual(titles.sort(), [`Can<${LEFT_OUT}`, "connect ECONNREFUSED <num>.<num>.<num>.<num>:<num>", `could not read the answer: ${LEFT_OUT}`, "no stock for <num>", `no tool for: ${LEFT_OUT}?`, MAY_REPEAT].sort(), "only the long run takes its own title away");
});

const DSN = process.env.OBSTACK_TEST_POSTGRES_DSN;
if (DSN) process.env.OBSTACK_POSTGRES_DSN = DSN;
after(() => (DSN ? getPool().end() : undefined));

test("an incident goes to the model without the password that somebody wrote into it", async (t) => {
  if (why || !DSN) return t.skip(why ?? "OBSTACK_TEST_POSTGRES_DSN is unset");
  const { runTool } = await import("./tools");
  await queryRows(`INSERT INTO workspaces (id, org_id) VALUES ($1, $1)`, [WORKSPACE]);
  try {
    const { id } = await withTransaction((query) =>
      createIncident(
        WORKSPACE,
        { title: "Invalid cookie: missing", severity: "critical", summary: "tried \u001b[33mdb_password=made0up1\u001b[0m twice", impact: "no orders", startedAt: new Date(Date.now() - 60_000).toISOString() },
        query,
      ),
    );
    const context = { workspaceId: WORKSPACE, ch: forWorkspace(WORKSPACE), query: queryRows } as unknown as AgentContext;
    const told = await Promise.all([runTool("get_incident", { id }, context), runTool("list_incidents", {}, context)]);
    for (const incident of [JSON.parse(told[0].text).incident, JSON.parse(told[1].text).incidents[0]]) {
      assert.deepEqual([incident.id, incident.title, incident.impact], [id, "Invalid cookie: missing", "no orders"]);
      assert.match(incident.summary, /^tried db_password=\[hidden.*twice$/);
    }
  } finally {
    await queryRows(`DELETE FROM workspaces WHERE id = $1`, [WORKSPACE]);
  }
});
