import assert from "node:assert/strict";
import test from "node:test";

// run with: npm test --workspace apps/web
//
// `pg` reports an idle connection the server closed as an "error" event on the
// pool, and an EventEmitter with no listener for it throws — which ended the
// process (MEASURED: `pg_terminate_backend` on an idle pooled connection).
// Emitting it here is the same event with no server; the pool opens no socket.
process.env.OBSTACK_POSTGRES_DSN = "postgres://test:test@127.0.0.1:1/test";

test("losing an idle connection is a log line, not the end of the process", async () => {
  const { getPool } = await import("./postgres");
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  try {
    assert.doesNotThrow(() => getPool().emit("error", new Error("terminating connection"), undefined as never));
  } finally {
    console.error = original;
  }
  assert.deepEqual(logged, ["[postgres] idle connection lost: terminating connection"]);
});
