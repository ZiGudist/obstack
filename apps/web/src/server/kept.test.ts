import assert from "node:assert/strict";
import test from "node:test";
import { Kept } from "./kept";

// run with: npm test --workspace apps/web

test("an answer is read once, joined while it is read, and read again when its time is over", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const kept = new Kept<number>(60_000);
  let reads = 0;
  let end: () => void = () => {};
  const read = () => new Promise<number>((resolve) => (end = () => resolve(++reads)));

  const first = kept.get("a", read);
  // A read that is under way is joined, however long it takes.
  t.mock.timers.tick(90_000);
  assert.equal(kept.get("a", read), first);
  assert.equal(first.answer, undefined, "there is no answer yet");
  end();
  await first.read;

  // Its time runs from when it was there.
  t.mock.timers.tick(59_999);
  assert.deepEqual(kept.get("a", read).answer, { value: 1 });
  t.mock.timers.tick(1);
  const again = kept.get("a", read);
  assert.equal(again.answer, undefined);
  end();
  assert.equal(await again.read, 2);
  assert.notEqual(kept.get("b", read), again, "another key has its own answer");
});
