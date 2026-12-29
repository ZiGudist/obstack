import assert from "node:assert/strict";
import { test } from "node:test";
import { POST } from "@/app/api/auth/[...all]/route";
import { readBody } from "./read-body";

// run with: npx tsx --conditions react-server --test src/server/read-body.test.ts

/** A request of 3 MB that arrives in pieces, and how many of them were taken. */
function long(url = "https://obstack.dev/") {
  const taken = { pieces: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      taken.pieces += 1;
      if (taken.pieces > 30) return controller.close();
      controller.enqueue(new Uint8Array(100_000).fill(32));
    },
  });
  const request = new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body, duplex: "half" } as RequestInit);
  return { request, taken };
}

test("a body is read up to its limit, and no further", async () => {
  assert.equal((await readBody(new Request("https://obstack.dev/", { method: "POST", body: "héllo" }), 6))?.toString("utf8"), "héllo");
  assert.equal(await readBody(new Request("https://obstack.dev/", { method: "POST", body: "héllo" }), 5), null);
  assert.equal((await readBody(new Request("https://obstack.dev/"), 5))?.length, 0);
  const { request, taken } = long();
  assert.equal(await readBody(request, 1_000_000), null);
  assert.ok(taken.pieces < 15, `${taken.pieces} pieces were taken`);
});

test("a stranger's long body to the sign-out route is not read to its end", async () => {
  const { request, taken } = long("https://obstack.dev/api/auth/sign-out");
  assert.equal((await POST(request)).status, 413);
  assert.ok(taken.pieces < 5, `${taken.pieces} pieces were taken`);
});
