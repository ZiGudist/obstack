import assert from "node:assert/strict";
import test from "node:test";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { ReadTimeout } from "@/server/telemetry-store";
import { queryLogSearch, queryOlderLogs } from "./logs";

// run with: npm test --workspace apps/web
//
// Against a store, the rest of `queryLogSearch` is in `logs.integration.test.ts`.

const SOURCES = [
  { k8s_namespace: "shop", service: "cart", k8s_pod: "cart-1" },
  { k8s_namespace: "", service: "nginx", k8s_pod: "" },
  { k8s_namespace: "", service: "sshd", k8s_pod: "" },
];
const WITH_SERVERS = [
  { ...SOURCES[0], host: "" },
  { ...SOURCES[1], host: "web-1" },
  { ...SOURCES[2], host: "web-2" },
];
const EVERY = { namespaces: ["shop"], services: ["cart", "nginx", "sshd"], pods: ["cart-1"] };

/** A store that answers every read at once, except the one that lists the servers: that ends as `servers` does. */
function store(workspaceId: string, servers: () => Promise<object[]>, options: () => object[] = () => SOURCES, lines: object[] = []) {
  const reads: { servers: boolean; seconds?: number }[] = [];
  const queryRows = async (sql: string, _params?: unknown, seconds?: number) => {
    const list = sql.includes("SELECT DISTINCT");
    if (list) reads.push({ servers: sql.includes("host.name"), seconds });
    return !list ? lines : sql.includes("host.name") ? servers() : options();
  };
  return { ch: { workspaceId, queryRows } as unknown as ScopedClickHouse, reads, listed: () => reads.filter((r) => r.servers).length };
}

/** Fails in place of waiting: what is asked for has to be there without the servers. */
const atOnce = <T>(answer: Promise<T>): Promise<T> =>
  Promise.race([answer, new Promise<never>((_, no) => setTimeout(() => no(new Error("the lines waited for the servers")), 200))]);

test("the lines and the other filters do not wait for the servers", async () => {
  let list: (rows: object[]) => void = () => {};
  const { ch, reads } = store("ws_wait", () => new Promise((yes) => (list = yes)));
  const found = await atOnce(queryLogSearch(ch, { host: "web-1" }));
  assert.deepEqual([found.logs, found.namespaces, found.services, found.pods], [[], ["shop"], EVERY.services, EVERY.pods]);
  assert.equal(found.namesCut, undefined);
  assert.equal(found.servers, undefined, "nothing is known of the servers yet, and that is not the same as none");
  assert.deepEqual(reads, [{ servers: false, seconds: 1 }, { servers: true, seconds: 5 }], "the servers are read after the rest, and both have a limit");

  list(WITH_SERVERS);
  assert.deepEqual(await found.late, { hosts: ["web-1", "web-2"], namespaces: ["shop"], services: ["nginx"], pods: [] });
});

test("a filter change joins the read of the servers that is under way, and then has them at once", async () => {
  let list: (rows: object[]) => void = () => {};
  const { ch, listed } = store("ws_join", () => new Promise((yes) => (list = yes)));
  const first = await atOnce(queryLogSearch(ch, {}));
  const second = await atOnce(queryLogSearch(ch, { host: "web-2", minSeverity: "error" }));
  assert.equal(listed(), 1, "one read for both");
  list(WITH_SERVERS);
  assert.deepEqual(await first.late, { hosts: ["web-1", "web-2"], ...EVERY });
  assert.deepEqual(await second.late, { hosts: ["web-1", "web-2"], namespaces: ["shop"], services: ["sshd"], pods: [] });

  const third = await queryLogSearch(ch, { host: "web-1" });
  assert.deepEqual([third.servers, third.late], [{ hosts: ["web-1", "web-2"], namespaces: ["shop"], services: ["nginx"], pods: [] }, undefined]);
  assert.equal(listed(), 1);
  // Another window can have other servers, and so has another workspace.
  await queryLogSearch(ch, { rangeMs: 3_600_000 });
  assert.equal(listed(), 2);
  const other = store("ws_join_b", async () => []);
  assert.deepEqual(await (await queryLogSearch(other.ch, {})).late, { hosts: [], namespaces: [], services: [], pods: [] });
  assert.equal(other.listed(), 1);
});

test("servers that took too long are null, and are not read again with the next filter", async () => {
  const { ch, listed } = store("ws_slow", async () => {
    throw new ReadTimeout("stopped");
  });
  assert.equal(await (await queryLogSearch(ch, { host: "web-1" })).late, null, "an empty list would say that there are none");
  const next = await queryLogSearch(ch, { host: "web-1", service: "nginx" });
  assert.deepEqual([next.servers, next.late, next.services, next.pods], [null, undefined, EVERY.services, EVERY.pods]);
  assert.equal(listed(), 1);
});

test("names that took too long are those of the lines, until the servers' read has all of them", async () => {
  const line = { at_ns: "1", trace_id: "", severity_rank: 2, start: "GET /", host: "web-1", print: "0", ...SOURCES[1] };
  const stopped = () => {
    throw new ReadTimeout("stopped");
  };
  const { ch } = store("ws_long", async () => WITH_SERVERS, stopped, [line]);
  const found = await queryLogSearch(ch, {});
  assert.deepEqual([found.logs.length, found.namespaces, found.services, found.pods, found.namesCut], [1, [], ["nginx"], [], true]);
  assert.deepEqual(await found.late, { hosts: ["web-1", "web-2"], ...EVERY });
});

test("the older lines are read alone: not the servers again, and not the other filters", async () => {
  const { ch, reads } = store("ws_older", async () => WITH_SERVERS);
  await (await queryLogSearch(ch, {})).late;
  assert.equal(reads.length, 2);
  assert.deepEqual(await queryOlderLogs(ch, {}, `1-t1-${"0".repeat(32)}-0`, 5), { logs: [], truncated: false, nowMs: 5 });
  assert.equal(reads.length, 2);
});

test("a failure of the servers' read takes nothing else away", async (t) => {
  const said = t.mock.method(console, "error", () => {});
  const { ch } = store("ws_down", async () => {
    throw new Error("down");
  });
  assert.equal(await (await queryLogSearch(ch, {})).late, null);
  assert.equal(said.mock.callCount(), 1, "a failure that is not a time limit is in the log");
});
