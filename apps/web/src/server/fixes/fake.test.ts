import assert from "node:assert/strict";
import { test } from "node:test";
import type { FixEvidence } from "@/lib/fix-types";
import { createFakeCodeHost, createFakeFixAgent, SCRIPTED_NOTICE, type FakeOutcome } from "./fake";
import { checkPatch } from "./patch";
import { FixRefusal, type FixJob } from "./types";

// run with: npx tsx --conditions react-server --test src/server/fixes/fake.test.ts

const job = { requestId: "fix_1", evidence: {} as FixEvidence } as FixJob;

async function outputOf(outcome: FakeOutcome) {
  const agent = createFakeFixAgent("fake", 0);
  agent.outcome = outcome;
  const { runRef } = await agent.start(job);
  return agent.progress(runRef, null);
}

test("the stand-in's change fits the stand-in's files, and nothing is missing from its record", async () => {
  const host = createFakeCodeHost();
  const { state, output, steps } = await outputOf("fix");
  assert.equal(state, "finished");
  const { summary, files } = await checkPatch(output!.patch, (paths) => host.readFiles("1", "101", "sha", paths));
  assert.deepEqual(summary.map((file) => `${file.change} ${file.path}`), ["added src/checkout.test.ts", "changed src/checkout.ts", "changed src/prices.ts"]);
  assert.match(files[1].content!, /There is no price for \$\{line\.sku\}/);
  assert.equal(steps[0].text, SCRIPTED_NOTICE, "it says what it is before anything else");
  assert.ok(output!.summary.includes(SCRIPTED_NOTICE), "and so does the pull request");
});

test("the outcomes that must be refused are refused", async () => {
  const host = createFakeCodeHost();
  for (const [outcome, sentence] of [["secret", /secret/], ["workflow", /CI/]] as const) {
    const { output } = await outputOf(outcome);
    await assert.rejects(checkPatch(output!.patch, (paths) => host.readFiles("1", "101", "sha", paths)), sentence);
  }
  assert.equal((await outputOf("no_fix")).output!.patch, "");
  assert.equal((await outputOf("crash")).state, "failed");
  assert.ok((await outputOf("over_budget")).costUsd > 5);
  assert.equal((await outputOf("never")).state, "running");
});

test("a run goes on after a restart, and tells no step twice", async () => {
  const first = createFakeFixAgent("fake", 0.2);
  const { runRef } = await first.start(job);
  const begun = await first.progress(runRef, null);
  assert.equal(begun.state, "running");
  await new Promise((resolve) => setTimeout(resolve, 220));
  const { state, steps } = await createFakeFixAgent().progress(runRef, begun.cursor);
  assert.equal(state, "finished");
  assert.equal(begun.steps.length + steps.length, 6);
});

test("the run of a request can be found until it is forgotten", async () => {
  const agent = createFakeFixAgent();
  assert.equal(await agent.find(job.requestId), null);
  const { runRef } = await agent.start(job);
  assert.equal(await agent.find(job.requestId), runRef);
  await agent.forget(runRef);
  assert.equal(await agent.find(job.requestId), null);
});

test("the stand-in's two pages lead back to this server with what the real ones bring", async () => {
  const host = createFakeCodeHost();
  const back = new URL(host.authorizeUrl("a.state&x=1"), "http://localhost");
  assert.equal(back.pathname, "/api/fixes/connected");
  assert.equal(back.searchParams.get("state"), "a.state&x=1");
  const demo = [{ installationId: "1001", account: "demo", hostUserId: "7", problem: null }];
  assert.deepEqual(await host.installations(back.searchParams.get("code")!), demo);
  assert.deepEqual(await host.installations("fake", "1002"), []);
  await assert.rejects(host.installations("made up"), FixRefusal);

  const installed = new URL(host.installUrl(), "http://localhost");
  assert.equal(installed.pathname, "/api/fixes/connected");
  assert.equal(installed.searchParams.has("state"), false);
  assert.deepEqual(await host.installations("fake", installed.searchParams.get("installation_id")!), demo);
});
