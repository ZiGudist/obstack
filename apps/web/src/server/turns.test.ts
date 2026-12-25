import assert from "node:assert/strict";
import test from "node:test";
import { ReadTimeout } from "@/server/telemetry-store";
import { inTurn, turnsOf, type Turns } from "@/server/turns";

const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Reads that end when the test says so, and the order in which they began. */
function reads(turns: Turns) {
  const began: string[] = [];
  const end: Record<string, (error?: Error) => void> = {};
  const read = (name: string) =>
    inTurn(turns, 10_000, () => {
      began.push(name);
      return new Promise<string>((resolve, reject) => (end[name] = (error) => (error ? reject(error) : resolve(name))));
    });
  return { began, end, read };
}

test("two run at a time, and the others follow in the order they came", async () => {
  const { began, end, read } = reads(turnsOf("two", 2));
  const all = ["a", "b", "c", "d"].map(read);
  assert.deepEqual(began, ["a", "b"]);
  end.b();
  await settled();
  assert.deepEqual(began, ["a", "b", "c"]);
  // One that fails gives its turn back like any other.
  all[0].catch(() => {});
  end.a(new Error("the connection is gone"));
  await settled();
  assert.deepEqual(began, ["a", "b", "c", "d"]);
  end.c();
  end.d();
  assert.deepEqual((await Promise.allSettled(all)).map((r) => r.status), ["rejected", "fulfilled", "fulfilled", "fulfilled"]);
  // Everything is free again: two more start at once.
  void read("e");
  void read("f");
  assert.deepEqual(began.slice(4), ["e", "f"]);
});

test("the wait has an end, and one that gave up takes no turn", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { began, end, read } = reads(turnsOf("one", 1));
  void read("a");
  const late = read("b");
  t.mock.timers.tick(5_000);
  const last = read("c");
  t.mock.timers.tick(4_999);
  const outcome = assert.rejects(late, ReadTimeout);
  t.mock.timers.tick(1);
  await outcome;
  end.a();
  await settled();
  assert.deepEqual(began, ["a", "c"]);
  // The end was that of the wait. One that got its turn is not cut off by it, and
  // takes nobody else out of the queue.
  const next = read("d");
  t.mock.timers.tick(5_000);
  end.c();
  assert.equal(await last, "c");
  await settled();
  end.d();
  assert.equal(await next, "d");
});

test("a name has one set of turns, whichever copy of the module asks", async () => {
  const { turnsOf: again } = (await import(`${import.meta.dirname}/turns.ts?copy`)) as typeof import("@/server/turns");
  assert.notEqual(again, turnsOf, "the second import is no second copy, and this test would prove nothing");
  assert.equal(again("shared", 2), turnsOf("shared", 2));
  assert.notEqual(turnsOf("another", 2), turnsOf("shared", 2));
});
