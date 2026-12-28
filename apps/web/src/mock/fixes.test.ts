import assert from "node:assert/strict";
import test from "node:test";
import { readDiff } from "@/components/fixes/diff";
import { groupRequests, traceHref } from "@/components/fixes/words";
import { environmentKind } from "@/lib/environments";
import { demoFix, demoFixes, demoFixFor, demoRepositories } from "./fixes";
import { NOW } from "./generate";
import { issues } from "./issues";
import { alertChannels } from "./intelligence";
import { allTraces } from "./traces";
import { members } from "./workspace";

const all = demoFixes.requests.map(({ id }) => demoFix(id)!.request);

test("the demo has a request in each state a visitor should see", () => {
  const states = all.map(({ status, environmentKind: kind, urgency }) => `${status} ${kind} ${urgency}`);
  for (const wanted of ["waiting production now", "waiting staging quiet"]) assert.ok(states.includes(wanted), wanted);
  for (const status of ["working", "ready", "merged", "declined"]) assert.ok(all.some((request) => request.status === status), status);
  assert.equal(all.find(({ status }) => status === "merged")?.verdict, "stopped");
  assert.equal(groupRequests(demoFixes.requests).waiting[0].urgency, "now");
});

test("the runs, people, channels and repositories it names are the demo's own", () => {
  const traces = new Set(allTraces.map(({ id }) => id));
  const people = new Set(members.map(({ name }) => name));
  const owners = new Set(members.filter(({ role }) => role === "owner").map(({ name }) => name));
  const repositories = new Set(demoRepositories.map(({ name }) => name));
  for (const request of all) {
    const runs = [...request.problems.map(({ traceId }) => traceId), ...(request.evidence?.runs.map(({ traceId }) => traceId) ?? [])].filter((id) => id !== null);
    for (const id of runs) assert.ok(traces.has(id) && traceHref(id), `${request.id} links to the run ${id}`);
    for (const who of request.steps.flatMap((step) => step.who ?? [])) assert.ok(people.has(who), who);
    if (request.decidedBy) assert.ok(owners.has(request.decidedBy), "only an owner answers");
    for (const repository of [request.repository, request.suggestedRepository]) if (repository) assert.ok(repositories.has(repository), repository);
  }
  assert.ok(alertChannels.some(({ id }) => id === demoFixes.settings.channelId));
});

test("one request has a ticket, the panel reads as connected, and nothing there leads to somebody's Linear", () => {
  const { linear, requests, channels, settings } = demoFixes;
  const [withTicket, ...others] = requests.filter(({ ticket }) => ticket);
  assert.deepEqual([withTicket.ticket, others], [{ identifier: "ENG-118", url: null, status: "In Progress" }, []]);
  assert.deepEqual(demoFix(withTicket.id)!.request.ticket, withTicket.ticket);
  assert.ok(linear?.connection?.team && !linear.connection.problem);
  const since = linear.connection.connectedAt;
  assert.deepEqual(requests.filter(({ createdAt }) => createdAt > since), [withTicket], "every request since then has one");
  assert.equal(channels.find(({ id }) => id === settings.channelId)?.isSlack, true);
});

test("Slack reads as connected, and the yes that came from there came after that", () => {
  const { slack } = demoFixes;
  assert.ok(slack?.connection && !slack.connection.problem && slack.isLinked);
  const { connectedAt } = slack.connection;
  const answers = all.flatMap(({ steps, createdAt }) => steps.filter(({ text }) => / in Slack[,.]/.test(text)).map(({ at }) => ({ at, createdAt })));
  assert.equal(answers.length, 1);
  assert.ok(answers.every(({ at, createdAt }) => createdAt > connectedAt && at > createdAt));
});

test("each story runs forward, and none of it is in the future", () => {
  for (const request of all) {
    const times = request.steps.map(({ at }) => at);
    assert.deepEqual(times, times.toSorted(), request.id);
    assert.ok(Date.parse(times[times.length - 1]) <= NOW, request.id);
    assert.ok(request.firstSeenAt <= request.lastSeenAt && request.firstSeenAt <= times[0], request.id);
    assert.equal(request.problems.filter(({ main }) => main).length, 1, request.id);
  }
});

test("the changes it shows are real ones: what the summary counts is what the diff holds", () => {
  for (const { id, result } of all) {
    if (!result) continue;
    const counted = readDiff(result.patch).map(({ path, lines }) => ({
      path,
      added: lines.filter(({ kind }) => kind === "added").length,
      removed: lines.filter(({ kind }) => kind === "removed").length,
    }));
    assert.deepEqual(counted, result.files.map(({ path, added, removed }) => ({ path, added, removed })), id);
    assert.ok(readDiff(result.patch).every(({ lines }) => lines.every(({ kind }) => kind !== "note")), id);
  }
});

test("Ask Horus to fix this, on the demo's Issues page, goes to a request about that error", () => {
  const titles = new Map(issues.map(({ fingerprint, title }) => [fingerprint, title]));
  const covered = issues.filter(({ fingerprint }) => demoFixFor(fingerprint) !== null);
  assert.ok(covered.length >= 4);
  for (const { fingerprint } of covered) {
    assert.ok(demoFix(demoFixFor(fingerprint)!)!.request.problems.some(({ title }) => title === titles.get(fingerprint)), fingerprint);
  }
  assert.equal(demoFix("FIX-0"), null);
});

test("an environment nobody has named otherwise means what its name says", () => {
  for (const { name, kind, chosen } of demoFixes.environments) if (!chosen) assert.equal(environmentKind(name), kind);
});
