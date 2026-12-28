import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { queryRows, withTransaction } from "@/server/postgres";
import { isOwner } from "./access";
import { MOST_WAITING } from "./decide";
import * as store from "./store";
import { endPool, EVIDENCE, problem, readyToFix, rowOf, withPlaces, type Place } from "./testing";
import type { Problem } from "./types";

// Runs against a migrated Postgres when OBSTACK_TEST_POSTGRES_DSN names one, and
// skips when it is unset, like every other store's integration test
// (`explain/quota.integration.test.ts` says how to start one).
const DSN = process.env.OBSTACK_TEST_POSTGRES_DSN;
const skip = DSN ? undefined : "OBSTACK_TEST_POSTGRES_DSN is unset";
if (DSN) process.env.OBSTACK_POSTGRES_DSN = DSN;
after(async () => {
  if (DSN) await endPool();
});

const open = (place: Place, main: Problem, over: Partial<store.NewRequest> = {}) =>
  withTransaction((query) =>
    store.openRequest(
      { workspaceId: place.workspaceId, main, joined: [], urgency: "now", openedBy: null, why: "Opened for a test.", evidence: EVIDENCE, suggestedRepository: null, retentionDays: 7, ...over },
      query,
    ),
  );
const opened = async (place: Place, main: Problem, over: Partial<store.NewRequest> = {}): Promise<string> => {
  const made = await open(place, main, over);
  assert.ok(made?.opened);
  return made.id;
};
const end = (place: Place, id: string, status: Parameters<typeof store.endRequest>[0]["status"]) =>
  withTransaction((query) => store.endRequest({ workspaceId: place.workspaceId, id, status, steps: [] }, query));
/** A yes, as `approve` writes it. */
const work = async (place: Place, id: string, connectionId: string) =>
  assert.ok(
    await withTransaction((query) =>
      store.setWorking(
        {
          workspaceId: place.workspaceId, id, person: place.owner.userId, baseSha: "a".repeat(40), minutes: 45, leaseSeconds: 0, isCounted: true,
          repository: { connectionId, id: "101", name: "demo/shop", isPublic: false, defaultBranch: "main" },
        },
        query,
      ),
    ),
  );
const load = async (place: Place, id: string) => {
  const request = await store.loadRequest(place.workspaceId, id, queryRows);
  assert.ok(request);
  return request;
};

test("the record has no statement that changes or removes a step, except the one that empties outputs on their date", () => {
  const root = path.join(__dirname, "../..");
  const files = readdirSync(root, { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file));
  assert.ok(files.length > 100);
  const writes: string[] = [];
  for (const file of files) {
    const text = readFileSync(path.join(root, file), "utf8");
    for (const [found] of text.matchAll(/\b(?:UPDATE|DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?|MERGE\s+INTO)\s+(?:ONLY\s+)?"?fix_steps\b[^`]*/gi)) writes.push(found);
    if (/\bINSERT\s+INTO\s+"?fix_steps\b[^`]*ON\s+CONFLICT/i.test(text)) writes.push(file);
  }
  assert.deepEqual(writes, ["UPDATE fix_steps s SET detail = '' FROM fix_requests r WHERE r.id = s.request_id AND s.detail <> '' AND r.evidence_expires_at <= now()"]);
});

test("a request, its problem and its first line are there together", { skip }, () =>
  withPlaces(async (a) => {
    const main = problem({ title: "Cannot read cents" });
    const beside = problem({ title: "Also broken" });
    const id = await opened(a, main, { joined: [beside], suggestedRepository: "acme/shop" });
    const request = await load(a, id);
    assert.equal(request.status, "waiting");
    assert.equal(request.title, "Cannot read cents");
    assert.equal(request.openedBy, null);
    assert.equal(request.suggestedRepository, "acme/shop");
    assert.deepEqual(request.evidence, EVIDENCE);
    assert.deepEqual(request.problems.map((one) => [one.key, one.main]), [[main.key, true], [beside.key, false]]);
    assert.deepEqual(request.steps.map((step) => [step.actor, step.kind, step.text]), [["obstack", "opened", "Opened for a test."], ["obstack", "seen", "Also seen here: Also broken"]]);
    assert.deepEqual((await store.listRequests(a.workspaceId, queryRows)).map((one) => one.id), [id]);
  }),
);

test("ten that open the same problem at once open one request", { skip }, () =>
  withPlaces(async (a) => {
    const main = problem();
    const made = await Promise.all(Array.from({ length: 10 }, () => open(a, main)));
    assert.equal(made.filter((one) => one?.opened).length, 1);
    assert.equal(new Set(made.map((one) => one?.id)).size, 1);
  }),
);

test("two problems of one service become one request, and those of another environment do not", { skip }, () =>
  withPlaces(async (a) => {
    const [one, two, three] = [problem(), problem(), problem({ environment: "staging", environmentKind: "staging" })];
    const made = await Promise.all([open(a, one), open(a, two)]);
    assert.equal(made[0]!.id, made[1]!.id);
    assert.equal(made.filter((each) => each!.opened).length, 1);
    assert.equal((await load(a, made[0]!.id)).problems.length, 2);
    assert.notEqual(await opened(a, three), made[0]!.id);
  }),
);

test("what is new goes into the open request of its service until the pull request is open", { skip }, () =>
  withPlaces(async (a) => {
    const id = await opened(a, problem());
    await queryRows(
      `UPDATE fix_requests SET status = 'opened', decided_by = 'x', decided_at = now(), repository = 'x', repository_id = '1', opened_pr_by = 'x', pr_url = 'https://example.test/1', pr_number = 1 WHERE id = $1`,
      [id],
    );
    const next = await opened(a, problem());
    assert.notEqual(next, id);
    assert.deepEqual((await store.readWatchState(a.workspaceId, queryRows)).open.map((one) => [one.id, one.isOpened]), [[id, true], [next, false]]);
    // The third one finds the one that still takes it, although the other is older.
    assert.deepEqual(await open(a, problem()), { id: next, opened: false, beside: 0 });
    // When that is full, there is another.
    await withTransaction(async (query) => {
      for (let n = 0; n < 60; n += 1) await store.joinProblem(a.workspaceId, next, problem(), null, query);
    });
    assert.equal((await open(a, problem()))!.opened, true);
  }),
);

test("who was told of what: the message of an urgent request speaks for all of it, and a quiet one says nothing", { skip }, () =>
  withPlaces(async (a) => {
    const toldOf = async (id: string) => (await store.readWatchState(a.workspaceId, queryRows)).open.find((one) => one.id === id)!.told;
    const tell = (id: string, ...problems: Problem[]) => withTransaction((query) => store.markTold(a.workspaceId, id, problems, query));
    const [one, two, three] = [problem({ service: "urgent" }), problem({ service: "urgent" }), problem({ service: "urgent" })];
    const urgent = await opened(a, one, { joined: [two] });
    assert.deepEqual(await toldOf(urgent), [one.key, two.key].sort());
    await withTransaction((query) => store.joinProblem(a.workspaceId, urgent, three, null, query));
    assert.deepEqual(await toldOf(urgent), [one.key, two.key].sort());
    // Of two that say it at once, one does.
    const both = await Promise.all([tell(urgent, one, three), tell(urgent, one, three)]);
    assert.deepEqual(both.filter(Boolean), [{ first: three, others: 0, status: "waiting", wasQuiet: false }]);

    const [old, news, more] = [problem(), problem(), problem()];
    const quiet = await opened(a, old, { urgency: "quiet", joined: [news, more] });
    assert.deepEqual(await toldOf(quiet), []);
    assert.deepEqual(await tell(quiet, news, more), { first: news, others: 1, status: "waiting", wasQuiet: true });
    assert.equal((await load(a, quiet)).urgency, "now");
    assert.equal(await tell(quiet, problem()), null, "one that is not in it");

    const asked = problem({ service: "asked" });
    assert.deepEqual(await toldOf(await opened(a, asked, { urgency: "quiet", openedBy: a.member.userId })), [asked.key]);
    await end(a, quiet, "expired");
    assert.equal(await tell(quiet, old), null, "it is over");
  }),
);

test("the database refuses a second live problem, whoever writes it", { skip }, () =>
  withPlaces(async (a, b) => {
    const main = problem();
    const id = await opened(a, main);
    const other = await opened(a, problem({ service: "other" }));
    const write = (workspaceId: string, requestId: string) =>
      queryRows(
        `INSERT INTO fix_problems (request_id, workspace_id, problem_key, source, main, title, service, occurrences, first_seen_at, last_seen_at) VALUES ($1, $2, $3, 'error', false, 't', '', 1, now(), now())`,
        [requestId, workspaceId, main.key],
      );
    await assert.rejects(write(a.workspaceId, other), (error) => store.isDuplicate(error));
    await write(b.workspaceId, await opened(b, problem()));
    // Once the first is over, another may have it.
    await end(a, id, "declined");
    await write(a.workspaceId, other);
  }),
);

test("what is seen again is counted, and only an open request counts", { skip }, () =>
  withPlaces(async (a) => {
    const main = problem({ occurrences: 3 });
    const id = await opened(a, main);
    const again = { ...main, occurrences: 40, lastSeenAt: new Date(main.lastSeenAt.getTime() + 60_000), firstSeenAt: new Date() };
    const join = (one: Problem) => withTransaction((query) => store.joinProblem(a.workspaceId, id, one, null, query));
    assert.equal(await join(again), "seen");
    const [held] = (await load(a, id)).problems;
    assert.equal(held.occurrences, 40);
    assert.equal(held.lastSeenAt, again.lastSeenAt.toISOString());
    assert.equal(held.firstSeenAt, main.firstSeenAt.toISOString(), "the first time stays the first time");
    assert.equal(await join(problem()), "joined");
    await end(a, id, "expired");
    assert.equal(await join(again), "gone");
  }),
);

test("a request holds so many problems and no more", { skip }, () =>
  withPlaces(async (a) => {
    const id = await opened(a, problem(), { joined: Array.from({ length: 80 }, () => problem()) });
    assert.equal((await load(a, id)).problems.length, 50);
  }),
);

test("obstack keeps so many questions waiting, and a person may always ask", { skip }, () =>
  withPlaces(async (a) => {
    for (let n = 0; n < MOST_WAITING; n += 1) await opened(a, problem({ service: `s${n}` }));
    assert.deepEqual((await store.readWatchState(a.workspaceId, queryRows)).waiting, { now: MOST_WAITING, quiet: 0 });
    assert.equal(await open(a, problem({ service: "one more" })), null);
    await opened(a, problem({ service: "staging still has room" }), { urgency: "quiet" });
    const id = await opened(a, problem({ service: "asked for" }), { openedBy: a.member.userId });
    assert.equal((await load(a, id)).openedBy, "Bob");
  }),
);

test("the quiet time is a week after a no, a day after an end, and until a merge was looked at", { skip }, () =>
  withPlaces(async (a) => {
    const connectionId = await readyToFix(a);
    const quietAfter = async (status: Parameters<typeof store.endRequest>[0]["status"], age: string) => {
      const main = problem({ service: `${status} ${age}` });
      const id = await opened(a, main);
      if (status !== "declined" && status !== "expired") await work(a, id, connectionId);
      if (status === "merged" || status === "closed") await queryRows(`UPDATE fix_requests SET opened_pr_by = 'x', pr_url = 'https://example.com/1' WHERE id = $1`, [id]);
      await end(a, id, status);
      await queryRows(`UPDATE fix_requests SET ended_at = now() - $2::interval WHERE id = $1`, [id, age]);
      const quiet = (await store.readWatchState(a.workspaceId, queryRows)).quiet.has(main.key);
      const again = await open(a, main);
      assert.equal(again === null, quiet, "what is said before the lock is what counts under it");
      if (again) await end(a, again.id, "expired");
      return { quiet, id, main };
    };
    assert.equal((await quietAfter("declined", "6 days 23 hours")).quiet, true);
    assert.equal((await quietAfter("declined", "7 days 1 hour")).quiet, false);
    for (const status of ["stopped", "failed", "expired", "closed"] as const) {
      assert.equal((await quietAfter(status, "23 hours")).quiet, true, status);
      assert.equal((await quietAfter(status, "25 hours")).quiet, false, status);
    }
    const merged = await quietAfter("merged", "20 days");
    assert.equal(merged.quiet, true, "a merge nobody has looked at yet");
    await queryRows(`UPDATE fix_requests SET verdict = 'continues', verdict_at = now() - interval '23 hours' WHERE id = $1`, [merged.id]);
    assert.equal(await open(a, merged.main), null, "there is another day to deploy it");
    await queryRows(`UPDATE fix_requests SET verdict_at = now() - interval '25 hours' WHERE id = $1`, [merged.id]);
    assert.ok((await open(a, merged.main))?.opened, "it goes on, so obstack may ask again");
  }),
);

test("ending a request frees its problems and keeps the record", { skip }, () =>
  withPlaces(async (a) => {
    const main = problem();
    const id = await opened(a, main);
    await end(a, id, "declined");
    assert.equal(await store.openRequestFor(a.workspaceId, main.key, queryRows), null);
    const row = await rowOf(id);
    assert.ok(row.ended_at instanceof Date);
    assert.equal(row.lease_until, null);
    assert.equal((await load(a, id)).steps.length, 1);
  }),
);

test("the last fix of the month goes to one of those who ask at once", { skip }, () =>
  withPlaces(async (a, b) => {
    await readyToFix(a, 3);
    const spent = await Promise.all(Array.from({ length: 10 }, () => store.spendOne(a.workspaceId, 3, queryRows)));
    assert.equal(spent.filter(Boolean).length, 3);
    assert.deepEqual(await store.readAllowance(a.workspaceId, queryRows), { monthly: 3, used: 3 });
    assert.equal(await store.spendOne(b.workspaceId, 0, queryRows), false);
    assert.deepEqual(await store.readAllowance(b.workspaceId, queryRows), { monthly: 0, used: 0 }, "no row means none");
    assert.equal(await store.spendOne(b.workspaceId, null, queryRows), true, "no limit where plans do not apply");
  }),
);

test("a fix is given back once, and only one that was counted and never had an agent", { skip }, () =>
  withPlaces(async (a) => {
    const connectionId = await readyToFix(a, 5);
    const used = async () => (await store.readAllowance(a.workspaceId, queryRows)).used;
    const back = (id: string) => withTransaction((query) => store.giveBack(a.workspaceId, id, query));
    for (let i = 0; i < 3; i += 1) await store.spendOne(a.workspaceId, 5, queryRows);

    const never = await opened(a, problem());
    await work(a, never, connectionId);
    await Promise.all([back(never), back(never), back(never)]);
    assert.equal(await used(), 2);

    const ran = await opened(a, problem({ service: "mail" }));
    await work(a, ran, connectionId);
    const row = (await store.readRequest(a.workspaceId, ran, queryRows))!;
    await withTransaction((query) => store.storeRun(row, "run_1", query));
    await back(ran);
    assert.equal(await used(), 2);
  }),
);

test("a claim is had by one, runs out, and what came late writes nothing", { skip }, () =>
  withPlaces(async (a) => {
    const id = await opened(a, problem());
    await work(a, id, await readyToFix(a));
    const claims = await Promise.all(Array.from({ length: 8 }, () => store.claim(a.workspaceId, id, "working", 60, queryRows)));
    const [mine] = claims.filter((row) => row !== null);
    assert.equal(claims.filter(Boolean).length, 1);
    assert.equal(await store.claim(a.workspaceId, id, "ready", 60, queryRows), null, "it is not in that state");

    await queryRows(`UPDATE fix_requests SET lease_until = now() - interval '1 second' WHERE id = $1`, [id]);
    const next = await store.claim(a.workspaceId, id, "working", 60, queryRows);
    assert.ok(next);
    assert.equal(await store.storeKey(mine, "sealed", queryRows), false);
    await store.release(mine, 0, queryRows);
    assert.equal(await store.claim(a.workspaceId, id, "working", 60, queryRows), null, "the first one cannot end the second one's claim");
    await store.release(next, 0, queryRows);
    assert.ok(await store.claim(a.workspaceId, id, "working", 60, queryRows));
  }),
);

test("two schedulers never get the same workspace, and none before its time", { skip }, () =>
  withPlaces(async (a, b) => {
    const both = [a.workspaceId, b.workspaceId];
    const claim = (limit: number) => store.claimWorkspaces(limit, both, queryRows).then((claims) => claims.map(({ workspaceId }) => workspaceId));
    assert.deepEqual(await claim(5), [], "nobody turned it on");
    for (const id of both) await store.setWatching(id, true, queryRows);
    const claims = await Promise.all(Array.from({ length: 6 }, () => claim(1)));
    assert.deepEqual(claims.flat().sort(), [...both].sort());
    assert.deepEqual(await claim(5), []);
    await queryRows(`UPDATE fix_settings SET checked_at = now() - interval '5 minutes' WHERE workspace_id = ANY($1)`, [both]);
    await store.setWatching(b.workspaceId, false, queryRows);
    assert.deepEqual(await claim(5), [a.workspaceId]);
    assert.ok((await store.readSettings(a.workspaceId, queryRows)).checkedAt);
  }),
);

test("what is written into the record is masked, cut to fit, and in order", { skip }, () =>
  withPlaces(async (a) => {
    const id = await opened(a, problem());
    // In two parts, so that nothing which scans this repository takes it for a real one.
    const key = `${"AKIA"}${"Q3EGRZ7XWV2NTMKP"}`;
    await store.addSteps(
      a.workspaceId,
      id,
      [
        { by: "agent", kind: "command", text: `\u001b[31mecho ${key}\u001b[0m\0`, detail: `${"x".repeat(9_000)} the end ${key}` },
        { by: { person: a.member.userId }, kind: "note", text: "" },
        ...Array.from({ length: 30 }, (_, n) => ({ by: "agent" as const, kind: "read" as const, text: `${n}` })),
        { by: { person: "somebody gone" }, kind: "note", text: "bye" },
      ],
      queryRows,
    );
    const [, command, empty, ...rest] = (await load(a, id)).steps;
    assert.match(command.text, /^echo \[hidden: /);
    assert.ok(command.detail.length <= 8_000 && command.detail.includes("the end [hidden: "), command.detail.slice(-60));
    assert.deepEqual([empty.who, empty.text], ["Bob", "(nothing written)"]);
    assert.deepEqual(rest.slice(0, 30).map((step) => step.text), Array.from({ length: 30 }, (_, n) => `${n}`));
    assert.equal(rest[30].who, "Someone who left");
  }),
);

test("evidence is gone after its date, from the page at once and from the table with the next turn", { skip }, () =>
  withPlaces(async (a) => {
    const id = await opened(a, problem());
    await queryRows(`UPDATE fix_requests SET evidence_expires_at = now() - interval '1 second' WHERE id = $1`, [id]);
    assert.equal((await load(a, id)).evidence, null);
    assert.ok((await rowOf(id)).evidence);
    await store.emptyOldEvidence(queryRows);
    assert.equal((await rowOf(id)).evidence, null);
  }),
);

test("what a command printed goes on the date of the evidence, and the rest of the step stays", { skip }, () =>
  withPlaces(async (a) => {
    const [old, recent] = [await opened(a, problem({ service: "old" })), await opened(a, problem({ service: "recent" }))];
    const print = (id: string) => store.addSteps(a.workspaceId, id, [{ by: "agent", kind: "command", text: "npm test", detail: "a line of the log" }], queryRows);
    const shown = async (id: string, query = queryRows) => (await store.loadRequest(a.workspaceId, id, query))!.steps.slice(1).map(({ text, detail }) => [text, detail]);
    const stored = async (id: string, query = queryRows) => (await query<{ detail: string }>(`SELECT detail FROM fix_steps WHERE request_id = $1 AND kind = 'command' ORDER BY id`, [id])).map(({ detail }) => detail);
    await print(old);
    await print(recent);
    assert.deepEqual(await shown(old), [["npm test", "a line of the log"]]);
    // In one transaction, because a test that runs beside this one may empty all old evidence.
    await withTransaction(async (query) => {
      await query(`UPDATE fix_requests SET evidence_expires_at = now() - interval '1 second' WHERE id = $1`, [old]);
      assert.deepEqual([await shown(old, query), await stored(old, query)], [[["npm test", ""]], ["a line of the log"]], "from the page at once");
    });
    await store.emptyOldEvidence(queryRows);
    assert.deepEqual(await stored(old), [""]);
    // An agent that was still at work when the date came.
    await print(old);
    await store.emptyOldEvidence(queryRows);
    assert.deepEqual(await stored(old), ["", ""]);
    assert.deepEqual(await shown(recent), [["npm test", "a line of the log"]]);
  }),
);

test("newer evidence is kept for the plan's days, less the one it looks back on, and only while somebody can still read it first", { skip }, () =>
  withPlaces(async (a) => {
    const id = await opened(a, problem(), { retentionDays: 1 });
    const evidence = { ...EVIDENCE, missing: ["newer \0 \ud800"] };
    const save = () => store.storeEvidence({ workspaceId: a.workspaceId, requestId: id, evidence, suggestedRepository: null, retentionDays: 30 }, queryRows);
    await save();
    assert.deepEqual((await load(a, id)).evidence?.missing, evidence.missing, "a log line's stray characters fit");
    const days = ((await rowOf(id)).evidence_expires_at as Date).getTime() - Date.now();
    assert.ok(Math.abs(days / 86_400_000 - 29) < 0.01);
    await work(a, id, await readyToFix(a));
    await queryRows(`UPDATE fix_requests SET evidence = NULL WHERE id = $1`, [id]);
    await save();
    assert.equal((await rowOf(id)).evidence, null);
  }),
);

test("settings: what a name means, and how many may be said", { skip }, () =>
  withPlaces(async (a) => {
    const groups = () => queryRows(`SELECT name, kind FROM environment_groups WHERE workspace_id = $1 ORDER BY name LIMIT 3`, [a.workspaceId]);
    assert.equal(await store.nameEnvironment(a.workspaceId, "live", "staging", queryRows), true);
    assert.equal(await store.nameEnvironment(a.workspaceId, "live", "production", queryRows), true);
    assert.deepEqual(await groups(), [{ name: "live", kind: "production" }]);
    await queryRows(`INSERT INTO environment_groups (workspace_id, name, kind) SELECT $1, 'e' || n, 'staging' FROM generate_series(1, 199) n`, [a.workspaceId]);
    assert.equal(await store.nameEnvironment(a.workspaceId, "one more", "staging", queryRows), false);
    assert.equal(await store.nameEnvironment(a.workspaceId, "live", "staging", queryRows), true, "one that is there can change");
    assert.equal(await store.nameEnvironment(a.workspaceId, "live", null, queryRows), true);
    assert.equal(await store.nameEnvironment(a.workspaceId, "one more", "staging", queryRows), true);
  }),
);

test("an owner is an owner of the session's own workspace", { skip }, () =>
  withPlaces(async (a, b) => {
    assert.equal(await isOwner(a.owner, queryRows), true);
    assert.equal(await isOwner(a.member, queryRows), false);
    assert.equal(await isOwner({ ...a.owner, orgId: b.owner.orgId }, queryRows), false);
    assert.equal(await isOwner({ ...a.owner, workspaceId: b.workspaceId }, queryRows), false);
    assert.equal(await isOwner({ ...a.owner, userId: "nobody" }, queryRows), false);
    await queryRows(`UPDATE "member" SET role = 'member' WHERE "userId" = $1`, [a.owner.userId]);
    assert.equal(await isOwner(a.owner, queryRows), false, "a role that changed counts from the next click");
  }),
);

test("another workspace's ids answer as if they did not exist", { skip }, () =>
  withPlaces(async (a, b) => {
    const main = problem();
    const id = await opened(a, main);
    const connectionId = await readyToFix(a);
    await queryRows(`INSERT INTO notification_channels (id, workspace_id, name, kind, target) VALUES ($1, $1, 'x', 'webhook', 'https://example.test/x')`, [a.workspaceId]);
    const channelId = a.workspaceId;

    assert.equal(await store.loadRequest(b.workspaceId, id, queryRows), null);
    assert.equal(await store.readRequest(b.workspaceId, id, queryRows), null);
    assert.equal(await store.claim(b.workspaceId, id, "waiting", 60, queryRows), null);
    assert.equal(await withTransaction((query) => store.lockRequest(b.workspaceId, id, query)), null);
    assert.equal(await store.openRequestFor(b.workspaceId, main.key, queryRows), null);
    assert.deepEqual(await store.listRequests(b.workspaceId, queryRows), []);
    assert.deepEqual(await store.problemKeys(b.workspaceId, id, queryRows), []);
    assert.deepEqual(await store.listConnections(b.workspaceId, queryRows), []);
    assert.equal(await withTransaction((query) => store.joinProblem(b.workspaceId, id, problem(), null, query)), "gone");
    assert.equal(await store.setChannel(b.workspaceId, channelId, queryRows), false);
    assert.equal(await store.setChannel(b.workspaceId, "nothing", queryRows), false);
    assert.equal((await store.readSettings(b.workspaceId, queryRows)).channelId, null);
    assert.equal(await store.setChannel(a.workspaceId, channelId, queryRows), true);
    assert.equal(await store.setChannel(a.workspaceId, null, queryRows), true);
    assert.equal(await withTransaction((query) => store.removeConnection(b.workspaceId, connectionId, query)), null);
    await withTransaction((query) => store.announce({ workspaceId: b.workspaceId, requestId: id, channelId, severity: "info", title: "t", detail: "d" }, query));
    assert.deepEqual(await queryRows(`SELECT id FROM alert_events WHERE workspace_id = ANY($1)`, [[a.workspaceId, b.workspaceId]]), []);

    await end(b, id, "declined");
    await store.addSteps(b.workspaceId, id, [{ by: "obstack", kind: "note", text: "from outside" }], queryRows);
    assert.equal((await load(a, id)).status, "waiting");
    assert.equal((await load(a, id)).steps.length, 1);

    // A yes in b to a repository that a's connection opens.
    const theirs = await opened(b, problem());
    const taken = await withTransaction((query) =>
      store.setWorking(
        { workspaceId: b.workspaceId, id: theirs, person: b.owner.userId, baseSha: "a", minutes: 1, leaseSeconds: 0, isCounted: true, repository: { connectionId, id: "101", name: "demo/shop", isPublic: false, defaultBranch: "main" } },
        query,
      ),
    );
    assert.equal(taken, false);
    assert.equal((await load(b, theirs)).status, "waiting");
  }),
);
