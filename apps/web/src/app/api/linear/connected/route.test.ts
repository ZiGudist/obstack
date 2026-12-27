import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { after, before, beforeEach, test } from "node:test";
import type { SessionContext } from "@/server/session";

// run with: npx tsx --conditions react-server --test src/app/api/linear/connected/route.test.ts
//
// The way back from Linear, with the real state and the scripted Linear. The session, who is an
// owner and what gets connected are kept here; what connecting does to the database is
// `server/linear/connect.integration.test.ts`. A server that is off and the demo are in
// `api/fixes/off.test.ts` and `mock-mode.test.ts`.
process.env.OBSTACK_DATA_MODE = "live";
process.env.OBSTACK_FIXES = "on";
process.env.CLICKHOUSE_URL ??= "http://127.0.0.1:1";
process.env.OBSTACK_FIXES_SCRIPTED = "1";
process.env.BETTER_AUTH_SECRET = "a secret for these tests, long enough to be one";
for (const name of ["OBSTACK_LINEAR_CLIENT_ID", "OBSTACK_LINEAR_CLIENT_SECRET", "BETTER_AUTH_URL"]) delete process.env[name];

const ann: SessionContext = { userId: "ann", orgId: "org_a", workspaceId: "ws_a" };
const bob: SessionContext = { ...ann, userId: "bob" };
const annElsewhere: SessionContext = { ...ann, orgId: "org_b", workspaceId: "ws_b" };
let session: SessionContext | null = ann;
/** Workspace, Linear's workspace and person of each connection. */
let connected: unknown[][] = [];

const query = async (sql: string, params: string[] = []) => {
  if (sql.includes(`FROM "member"`)) return params[0] === "ann" ? [{}] : [];
  if (sql.includes("INSERT INTO linear_connections")) connected.push([params[0], params[2], params[6]]);
  else if (!/pg_advisory_xact_lock|FROM linear_connections/.test(sql)) throw new Error(`nobody expected ${sql}`);
  return [];
};
type Load = (request: string, ...rest: unknown[]) => unknown;
const loader = Module as unknown as { _load: Load };
const load = loader._load;
loader._load = function (request, ...rest) {
  const real = load.call(this, request, ...rest) as Record<string, unknown>;
  if (request === "@/server/session") return { ...real, getSessionContext: async () => session };
  if (request === "@/server/postgres") return { ...real, queryRows: query, withTransaction: (body: (inside: typeof query) => unknown) => body(query) };
  return real;
};
// Loaded only now, through the loader above and as one copy each.
const requireHere = createRequire(__filename);
const { GET } = requireHere("./route") as typeof import("./route");
const { signState } = requireHere("@/server/linear/connect") as typeof import("@/server/linear/connect");
const { fakeLinear } = requireHere("@/server/linear/fake") as typeof import("@/server/linear/fake");

const { error } = console;
const logged: string[] = [];
before(() => {
  console.error = (...parts: unknown[]) => void logged.push(parts.map((part) => (part instanceof Error ? `${part.stack}` : String(part))).join(" "));
});
after(() => {
  console.error = error;
});
beforeEach(() => {
  session = ann;
  connected = [];
  fakeLinear.calls.length = 0;
  fakeLinear.before = () => undefined;
});

/** Every address this file was sent to, for the last test. */
const everywhere: string[] = [];
async function visit(asked: Record<string, string>): Promise<string> {
  const response = await GET(new Request(`https://evil.example.test/api/linear/connected?${new URLSearchParams(asked)}`));
  assert.deepEqual([response.status, response.headers.get("cache-control"), await response.text()], [303, "no-store", ""]);
  everywhere.push(response.headers.get("location")!);
  return everywhere.at(-1)!;
}
const said = (word: string) => `/app/horus?linear=${word}#linear`;
const nothing = () => assert.deepEqual([fakeLinear.calls, connected], [[], []]);

test("an owner who comes back with what they left with is connected", async () => {
  assert.equal(await visit({ code: "fake", state: signState(ann) }), said("connected"));
  assert.deepEqual(connected, [["ws_a", "demo", "ann"]]);
});

test("somebody who is signed out or no owner gets nowhere, whatever they bring", async () => {
  for (const asked of [{ code: "fake", state: signState(ann) }, { code: "fake", state: signState(bob) }, { error: "access_denied" }] as Record<string, string>[]) {
    session = null;
    assert.equal(await visit(asked), "/login");
    session = bob;
    assert.equal(await visit(asked), said("not_owner"));
  }
  nothing();
});

test("a state of another person, another workspace or another hour is none", async () => {
  for (const state of ["", "x", signState(bob), signState(annElsewhere), signState(ann, Date.now() - 11 * 60_000), `${signState(ann)}x`]) {
    assert.equal(await visit({ code: "fake", state }), said("expired"), state);
  }
  assert.equal(await visit({ code: "fake" }), said("expired"));
  nothing();
});

test("a no on Linear's page, and what Linear does not confirm, have a sentence of their own", async () => {
  const state = signState(ann);
  assert.equal(await visit({ error: "access_denied", state }), said("declined"));
  for (const asked of [{ error: "server_error" }, {}, { code: "a/../b" }, { code: "x".repeat(501) }] as Record<string, string>[]) assert.equal(await visit({ ...asked, state }), said("failed"));
  nothing();
  assert.equal(await visit({ code: "stolen", state }), said("failed"));
  fakeLinear.before = () => {
    throw new Error("broken");
  };
  assert.equal(await visit({ code: "fake", state }), said("failed"));
  assert.deepEqual(connected, []);
});

test("a server without the two settings has no such address", async () => {
  delete process.env.OBSTACK_FIXES_SCRIPTED;
  try {
    const response = await GET(new Request(`https://app.example.test/api/linear/connected?${new URLSearchParams({ code: "fake", state: signState(ann) })}`));
    assert.deepEqual([response.status, await response.text()], [404, ""]);
    nothing();
  } finally {
    process.env.OBSTACK_FIXES_SCRIPTED = "1";
  }
});

test("whatever the address asks for, the way leads to our own page, and no key is logged", async () => {
  const evil = { next: "https://evil.example.test", redirect_uri: "https://evil.example.test", linear: "<b>" };
  for (const asked of [{}, { code: "fake", state: signState(ann) }] as Record<string, string>[]) await visit({ ...evil, ...asked });
  for (const location of everywhere) assert.match(location, /^(\/login|\/app\/horus\?linear=[a-z_]+#linear)$/);
  assert.ok(logged.length > 0);
  for (const line of logged) assert.doesNotMatch(line, /fake_(?:access|refresh)_/);
});
