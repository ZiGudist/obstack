import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test, { after, type TestContext } from "node:test";
import { MCP_RATE_LIMIT } from "@/lib/mcp-types";
import { getPool, queryRows } from "./postgres";
import { checkRateLimit, type RateLimitAction } from "./rate-limit";

// run with: the compose Postgres (or any postgres:17.11 with pgmigrations
//           applied — see auth.integration.test.ts's header for the throwaway
//           recipe), then
//   OBSTACK_TEST_POSTGRES_DSN=postgres://obstack:obstack_postgres_dev@127.0.0.1:5432/obstack \
//     npm test --workspace apps/web
//
// The shared limiter against a real `rate_limits` (0017): the sliding window,
// the independence of the budgets, and the two properties only a server can
// prove — attempts that arrive together cannot both take the last place, and
// expired rows go. Signup 5/IP/1h, login 10/IP/10min, password 5/user/10min,
// email 5/user/1h.
//
// Tests drive a clock through `now`, always at or ahead of the real one: files
// run in parallel and a sweep is table-wide, so a row dated in the past could
// be swept by another file halfway through a test here.
//
// D130's skip class: it skips ONLY when OBSTACK_TEST_POSTGRES_DSN is unset, and
// it genuinely dials, so a DSN pointing at a dead port fails loudly here.

const TEST_DSN = process.env.OBSTACK_TEST_POSTGRES_DSN;

// lazy by design (D114), so this assignment cannot lose a race with the imports
if (TEST_DSN) process.env.OBSTACK_POSTGRES_DSN = TEST_DSN;

const RUN = `rl-it-${randomBytes(4).toString("hex")}`;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

function noPostgres(t: TestContext): boolean {
  if (TEST_DSN) return false;
  t.skip(
    "OBSTACK_TEST_POSTGRES_DSN is unset; start a postgres:17.11 with the pgmigrations applied to run this test",
  );
  return true;
}

after(async () => {
  if (!TEST_DSN) return;
  await queryRows(`DELETE FROM rate_limits WHERE key LIKE '%' || $1 || '%'`, [RUN]);
  await getPool().end();
});

/** A subject of this run's own. */
const who = (label: string) => `${RUN}-${label}`;

const attempt = async (action: RateLimitAction, subject: string, now: number) =>
  (await checkRateLimit(action, subject, queryRows, now)).allowed;

const spend = async (action: RateLimitAction, subject: string, times: number, t0: number) => {
  for (let i = 0; i < times; i++) {
    assert.equal(await attempt(action, subject, t0 + i), true, `${action} ${i + 1} of ${times}`);
  }
};

const rowFor = async (key: string) =>
  (await queryRows<{ hits: Date[] }>(`SELECT hits FROM rate_limits WHERE key = $1`, [key]))[0];

test("each policy refuses the attempt past its max, and allows again once the window has passed", async (t) => {
  if (noPostgres(t)) return;
  const policies: [RateLimitAction, number, number][] = [
    ["signup", 5, HOUR],
    ["login", 10, 10 * MINUTE],
    ["password", 5, 10 * MINUTE],
    ["email", 5, HOUR],
    ["mcp", MCP_RATE_LIMIT.max, MCP_RATE_LIMIT.windowMs],
  ];
  for (const [action, max, windowMs] of policies) {
    const subject = who("policy");
    const t0 = Date.now();
    await spend(action, subject, max, t0);
    assert.equal(await attempt(action, subject, t0 + max), false, `${action} ${max + 1}`);
    assert.equal(await attempt(action, subject, t0 + windowMs - 1), false, `${action} just inside the window`);
    assert.equal(await attempt(action, subject, t0 + windowMs), true, `${action} once the first attempt has left it`);
  }
});

test("the window slides: a place frees when ITS attempt ages out, and a refused attempt never took one", async (t) => {
  if (noPostgres(t)) return;
  const subject = who("slide");
  const t0 = Date.now();
  await spend("password", subject, 3, t0);
  await spend("password", subject, 2, t0 + 5 * MINUTE);
  assert.equal(await attempt("password", subject, t0 + 6 * MINUTE), false, "full");

  // The first three have left; the two at +5m have not.
  await spend("password", subject, 3, t0 + 11 * MINUTE);
  assert.equal(await attempt("password", subject, t0 + 12 * MINUTE), false, "full again, on the later two plus three");
  assert.equal((await rowFor(`password:${subject}`)).hits.length, 5, "aged-out attempts are pruned from the row");
});

test("budgets are per subject and per action", async (t) => {
  if (noPostgres(t)) return;
  const t0 = Date.now();
  await spend("signup", who("a"), 5, t0);
  assert.equal(await attempt("signup", who("a"), t0 + 5), false, "a is spent");
  assert.equal(await attempt("signup", who("b"), t0 + 5), true, "b's own budget");
  assert.equal(await attempt("login", who("a"), t0 + 5), true, "a's login budget is a different one");
});

test("two attempts arriving together at the limit: exactly one takes the last place", async (t) => {
  if (noPostgres(t)) return;
  // Repeated, because a race that is only sometimes lost is still a race.
  for (let round = 0; round < 20; round++) {
    const subject = who(`pair-${round}`);
    const t0 = Date.now();
    await spend("login", subject, 9, t0);
    const pair = await Promise.all([attempt("login", subject, t0 + 9), attempt("login", subject, t0 + 9)]);
    assert.deepEqual(pair.sort(), [false, true], `round ${round}`);
  }
});

test("a burst at a subject with no row yet: exactly the policy's max gets through", async (t) => {
  if (noPostgres(t)) return;
  for (let round = 0; round < 10; round++) {
    const subject = who(`burst-${round}`);
    const t0 = Date.now();
    const verdicts = await Promise.all(Array.from({ length: 10 }, () => attempt("signup", subject, t0)));
    assert.equal(verdicts.filter(Boolean).length, 5, `round ${round}`);
  }
});

test("expired rows are swept when a new window opens, and live ones are kept", async (t) => {
  if (noPostgres(t)) return;
  const t0 = Date.now();
  await attempt("password", who("gone"), t0); // 10 minutes
  await attempt("email", who("kept"), t0); // an hour
  await attempt("login", who("sweeper"), t0 + 11 * MINUTE);
  assert.equal(await rowFor(`password:${who("gone")}`), undefined);
  assert.ok(await rowFor(`email:${who("kept")}`));
});
