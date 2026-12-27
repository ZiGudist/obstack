import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { createIncident } from "@/server/incidents";
import { getPool, queryRows, withTransaction } from "@/server/postgres";
import type { TurnRecord } from "./run";
import * as store from "./store";

// Runs against a migrated Postgres when OBSTACK_TEST_POSTGRES_DSN names one, and
// skips when it is unset, like every other store's integration test
// (`explain/quota.integration.test.ts` says how to start one).
const DSN = process.env.OBSTACK_TEST_POSTGRES_DSN;
const skip = DSN ? undefined : "OBSTACK_TEST_POSTGRES_DSN is unset";
if (DSN) process.env.OBSTACK_POSTGRES_DSN = DSN;
after(async () => {
  if (DSN) await getPool().end();
});

async function withTwoWorkspaces(run: (a: string, b: string) => Promise<void>): Promise<void> {
  const tag = randomBytes(6).toString("hex");
  const [a, b] = [`ws_agent_a_${tag}`, `ws_agent_b_${tag}`];
  await queryRows(`INSERT INTO workspaces (id, org_id) VALUES ($1, $1), ($2, $2)`, [a, b]);
  try {
    await run(a, b);
  } finally {
    await queryRows(`DELETE FROM workspaces WHERE id IN ($1, $2)`, [a, b]);
  }
}

const record = (over: Partial<TurnRecord> = {}): TurnRecord => ({ outcome: "answered", answer: "Because.", steps: [], panels: [], transcript: [], ...over });

async function ask(workspaceId: string, ownerId: string, question = "why?") {
  const thread = await store.createThread({ workspaceId, ownerId, question, retentionDays: 7 }, queryRows);
  const turnId = await store.beginTurn({ workspaceId, threadId: thread.id, askedBy: ownerId, question, retentionDays: 7 }, queryRows);
  assert.ok(turnId);
  return { threadId: thread.id, turnId };
}

/** A rule and one alert it raised, as the evaluator writes them. */
async function alert(workspaceId: string, over: { ruleId?: string | null; severity?: string; title?: string } = {}): Promise<string> {
  const id = `evt_${randomBytes(8).toString("hex")}`;
  const ruleId = over.ruleId === undefined ? `alr_${id}` : over.ruleId;
  if (ruleId) {
    await queryRows(
      `INSERT INTO notification_channels (id, workspace_id, name, kind, target) VALUES ($1, $1, $1, 'webhook', 'https://example.test/x') ON CONFLICT DO NOTHING`,
      [workspaceId],
    );
    await queryRows(
      `INSERT INTO alert_rules (id, workspace_id, name, condition, severity, channel_id) VALUES ($1, $2, $1, '{}', 'warning', $2) ON CONFLICT DO NOTHING`,
      [ruleId, workspaceId],
    );
  }
  await queryRows(`INSERT INTO alert_events (id, workspace_id, rule_id, severity, title, detail) VALUES ($1, $2, $3, $4, $5, 'd')`, [
    id, workspaceId, ruleId, over.severity ?? "warning", over.title ?? "Chat is slow",
  ]);
  return id;
}
const claim = (workspaceId: string) => withTransaction((query) => store.claimAlert(workspaceId, 7, query));

test("a conversation is read by the person who started it and nobody else", { skip }, () =>
  withTwoWorkspaces(async (a, b) => {
    const { threadId, turnId } = await ask(a, "ann");
    await store.finishTurn(a, turnId, record(), queryRows);
    assert.equal((await store.loadThread(a, "ann", threadId, queryRows))?.turns[0].answer, "Because.");
    for (const [workspace, person] of [[a, "bob"], [b, "ann"], [b, "bob"]]) {
      assert.equal(await store.loadThread(workspace, person, threadId, queryRows), null);
      assert.equal(await store.findThread(workspace, person, threadId, queryRows), null);
      assert.deepEqual(await store.listThreads(workspace, person, queryRows), []);
      assert.equal(await store.deleteThread(workspace, person, threadId, queryRows), false);
    }
    assert.deepEqual((await store.readHistory(b, threadId, queryRows))?.messages, []);
    assert.equal(await store.deleteThread(a, "ann", threadId, queryRows), true);
  }),
);

test("a turn keeps what it used, no page gets it, and a count that no column holds loses no answer", { skip }, () =>
  withTwoWorkspaces(async (a) => {
    const { threadId, turnId } = await ask(a, "ann");
    await store.finishTurn(a, turnId, record({ used: { model: "a-model", input: 40, cacheWrite: 300, cacheRead: 2 ** 40, output: 0 } }), queryRows);
    const kept = async (id: string) => (await queryRows(`SELECT model, input_tokens, cache_write_tokens, cache_read_tokens, output_tokens FROM agent_turns WHERE id = $1`, [id]))[0];
    assert.deepEqual(await kept(turnId), { model: "a-model", input_tokens: 40, cache_write_tokens: 300, cache_read_tokens: 2 ** 31 - 1, output_tokens: 0 });
    assert.doesNotMatch(JSON.stringify(await store.loadThread(a, "ann", threadId, queryRows)), /a-model|token/);
    const none = await ask(a, "ann");
    await store.finishTurn(a, none.turnId, record(), queryRows);
    assert.deepEqual(await kept(none.turnId), { model: null, input_tokens: null, cache_write_tokens: null, cache_read_tokens: null, output_tokens: null });
  }),
);

test("an investigation is read by the whole workspace and by no other", { skip }, () =>
  withTwoWorkspaces(async (a, b) => {
    await alert(a);
    const claimed = await claim(a);
    assert.ok(claimed);
    assert.ok(await store.loadThread(a, "ann", claimed.threadId, queryRows));
    assert.ok(await store.loadThread(a, "bob", claimed.threadId, queryRows));
    assert.equal(await store.loadThread(b, "ann", claimed.threadId, queryRows), null);
    assert.equal(await store.deleteThread(a, "ann", claimed.threadId, queryRows), false, "it belongs to nobody, so nobody deletes it");
    assert.equal(await claim(b), null);
  }),
);

test("an alert is investigated once, however many ask at the same moment", { skip }, () =>
  withTwoWorkspaces(async (a) => {
    await alert(a);
    const claims = await Promise.all(Array.from({ length: 6 }, () => claim(a)));
    assert.equal(claims.filter(Boolean).length, 1);
  }),
);

test("the search for waiting alerts stays with the workspaces that have a model", { skip }, () =>
  withTwoWorkspaces(async (a, b) => {
    await alert(a);
    await alert(b);
    // One place, and the other workspace's alert is newer: it must not take the place of the listed one.
    assert.deepEqual(await store.workspacesWithAlerts(1, [a], queryRows), [a]);
    assert.deepEqual(await store.workspacesWithAlerts(1_000, [], queryRows), []);
    const everybody = await store.workspacesWithAlerts(1_000, null, queryRows);
    assert.ok(everybody.includes(a) && everybody.includes(b));
  }),
);

test("a rule that keeps firing gets one investigation, and another rule gets its own", { skip }, () =>
  withTwoWorkspaces(async (a) => {
    await alert(a, { ruleId: `alr_flap_${a}` });
    assert.ok(await claim(a));
    await alert(a, { ruleId: `alr_flap_${a}` });
    assert.equal(await claim(a), null);
    await alert(a, { title: "Another" });
    assert.equal((await claim(a))?.title, "Another");
  }),
);

test("a test notification is not something to investigate", { skip }, () =>
  withTwoWorkspaces(async (a) => {
    await alert(a, { ruleId: null, severity: "info", title: "Test notification" });
    assert.equal(await claim(a), null);
    assert.equal((await store.readInbox(a, "ann", queryRows)).items.length, 1, "it is still in the bell");
  }),
);

test("a rule that resolved is not something to investigate, and a loud or a quiet one that fired is", { skip }, () =>
  withTwoWorkspaces(async (a) => {
    const source = readFileSync(path.join(import.meta.dirname, "../../../../../services/ingest/internal/alerting/event_text.go"), "utf8");
    assert.ok(source.includes('title = ruleName + ": resolved"'), "the evaluator titles a resolution differently now");
    await alert(a, { severity: "info", title: "Queue depth: resolved" });
    assert.equal(await claim(a), null);
    await alert(a, { severity: "info", title: "Queue depth: 140 > 100" });
    assert.equal((await claim(a))?.title, "Queue depth: 140 > 100");
  }),
);

test("the bell counts what is new to each person, and a finding is new again", { skip }, () =>
  withTwoWorkspaces(async (a, b) => {
    await alert(a);
    assert.equal((await store.readInbox(a, "ann", queryRows)).unseen, 1);
    assert.deepEqual(await store.readInbox(b, "ann", queryRows), { items: [], unseen: 0 });
    await store.markSeen(a, "ann", queryRows);
    assert.equal((await store.readInbox(a, "ann", queryRows)).unseen, 0);
    assert.equal((await store.readInbox(a, "bob", queryRows)).unseen, 1);

    const claimed = await claim(a);
    assert.ok(claimed);
    const turnId = await store.beginTurn({ workspaceId: a, threadId: claimed.threadId, askedBy: null, question: "q", retentionDays: 7 }, queryRows);
    await store.finishTurn(a, turnId!, record({ answer: "**Chat** is slow." }), queryRows);
    const inbox = await store.readInbox(a, "ann", queryRows);
    assert.equal(inbox.unseen, 1);
    assert.deepEqual(inbox.items[0].thread, { id: claimed.threadId, outcome: "answered", finding: "Chat is slow." });
  }),
);

test("one answer at a time, and a run whose server died lets the next one in", { skip }, () =>
  withTwoWorkspaces(async (a) => {
    const { threadId, turnId } = await ask(a, "ann");
    const again = () => store.beginTurn({ workspaceId: a, threadId, askedBy: "ann", question: "and?", retentionDays: 7 }, queryRows);
    assert.equal(await again(), null);
    await queryRows(`UPDATE agent_turns SET created_at = now() - interval '7 minutes' WHERE id = $1`, [turnId]);
    assert.ok(await again());
    const thread = await store.loadThread(a, "ann", threadId, queryRows);
    assert.deepEqual(thread?.turns.map((turn) => turn.outcome), ["failed", "running"]);
  }),
);

test("the history comes back byte for byte, odd characters and key order included", { skip }, () =>
  withTwoWorkspaces(async (a) => {
    const { threadId, turnId } = await ask(a, "ann");
    const transcript = [{ role: "assistant" as const, content: [{ type: "tool_use", id: "t", name: "n", input: { zebra: 1, a: "nul \0 half \ud83d", "10": 2 } }] }];
    await store.finishTurn(a, turnId, record({ answer: "a\0b \ud83d", transcript, steps: [{ id: "1", label: "l", detail: "\0", layer: "api", state: "done" }] }), queryRows);
    const history = await store.readHistory(a, threadId, queryRows);
    assert.equal(JSON.stringify(history?.messages), JSON.stringify(transcript));
  }),
);

test("an unanswered turn is shown and never handed back to the model", { skip }, () =>
  withTwoWorkspaces(async (a) => {
    const { threadId, turnId } = await ask(a, "ann");
    await store.finishTurn(a, turnId, record({ outcome: "stopped", answer: "So far" }), queryRows);
    assert.deepEqual((await store.readHistory(a, threadId, queryRows))?.messages, []);
    assert.equal((await store.loadThread(a, "ann", threadId, queryRows))?.turns[0].answer, "So far");
  }),
);

test("a conversation goes when its plan's retention is up", { skip }, () =>
  withTwoWorkspaces(async (a) => {
    const old = await ask(a, "ann");
    await queryRows(`UPDATE agent_threads SET expires_at = now() - interval '1 second' WHERE id = $1`, [old.threadId]);
    assert.equal(await store.loadThread(a, "ann", old.threadId, queryRows), null, "gone at once, before any sweep");
    await ask(a, "ann");
    assert.deepEqual(await queryRows(`SELECT id FROM agent_threads WHERE id = $1`, [old.threadId]), []);
  }),
);

test("a suggestion becomes one incident on one click, in its own workspace only", { skip }, () =>
  withTwoWorkspaces(async (a, b) => {
    const { threadId, turnId } = await ask(a, "ann");
    const input = { title: "Chat is failing", severity: "warning" as const, summary: "", impact: "", startedAt: new Date().toISOString() };
    const { id } = await store.addProposal({ workspaceId: a, threadId, turnId, proposal: { kind: "incident", input } }, queryRows);
    const incidents = async () => (await queryRows<{ n: number }>(`SELECT count(*)::int AS n FROM incidents WHERE workspace_id IN ($1, $2)`, [a, b]))[0].n;
    assert.equal(await incidents(), 0, "suggesting opens nothing");

    const approve = (workspaceId: string, userId: string) =>
      withTransaction(async (query) => {
        const proposal = await store.lockProposal(workspaceId, userId, id, query);
        if (proposal?.status !== "pending" || proposal.kind !== "incident") return null;
        const incident = await createIncident(workspaceId, proposal.input, query);
        await store.settleProposal({ workspaceId, userId, id, status: "approved", resultId: incident.id }, query);
        return incident.id;
      });
    assert.equal(await approve(b, "ann"), null);
    assert.equal(await approve(a, "bob"), null, "a private conversation's card is private too");
    const clicks = await Promise.all([approve(a, "ann"), approve(a, "ann")]);
    assert.equal(clicks.filter(Boolean).length, 1);
    assert.equal(await incidents(), 1);
    assert.equal((await store.loadThread(a, "ann", threadId, queryRows))?.turns[0].proposals[0].status, "approved");
  }),
);
