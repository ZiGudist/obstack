import assert from "node:assert/strict";
import test from "node:test";
import { RateLimitedError, checkRateLimit, clientIpFromForwarded } from "./rate-limit";
import type { QueryRows } from "./postgres";
import { signupErrorCode } from "@/app/signup/errors";

// run with: npm test --workspace apps/web
//
// D339: obstack's own limiter, because better-auth's never runs for these
// calls (E1 — signup/login are in-process `auth.api.*`, not the HTTP router
// `onRequest` reaches). This file is what holds with no Postgres in the
// process: the no-IP rule, what a broken store does, and the address rule. The
// windows and the counts are the statement's, so they are proven against a real
// server in `rate-limit.integration.test.ts`.

/** An injected store: `answer` stands in for Postgres, and every call is recorded. */
function store(answer: (sql: string) => unknown[]) {
  const calls: { sql: string; params: unknown[] }[] = [];
  const query = (async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    return answer(sql);
  }) as unknown as QueryRows;
  return { calls, query };
}

async function capturing<T>(level: "warn" | "error", body: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const original = console[level];
  console[level] = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  try {
    return { result: await body(), lines };
  } finally {
    console[level] = original;
  }
}

test("no IP present: fail open, touch no store, and warn exactly once across two calls", async () => {
  const { calls, query } = store(() => []);
  const { lines } = await capturing("warn", async () => {
    assert.deepEqual(await checkRateLimit("signup", null, query), { allowed: true }, "no IP must never refuse");
    assert.deepEqual(await checkRateLimit("signup", null, query), { allowed: true }, "still allowed on the second call");
  });
  assert.equal(calls.length, 0);
  const warnings = lines.filter((line) => line.includes("could not determine a client IP"));
  assert.equal(warnings.length, 1, "the no-IP warning must fire exactly once per process, not per call");
});

test("a store that errors fails closed: the error is thrown, never answered as allowed", async () => {
  const { query } = store(() => {
    throw new Error('relation "rate_limits" does not exist');
  });
  await assert.rejects(checkRateLimit("login", "1.1.1.1", query), /rate_limits/);
});

test("a failed sweep is a log line — the attempt it follows is already counted", async () => {
  const { query } = store((sql) => {
    if (sql.includes("DELETE")) throw new Error("sweep down");
    return [{ used: 1 }];
  });
  const { result, lines } = await capturing("error", () => checkRateLimit("login", "1.1.1.1", query));
  assert.deepEqual(result, { allowed: true });
  assert.match(lines[0] ?? "", /\[rate-limit\] sweep failed: sweep down/);
});

// ---- clientIpFromForwarded: D339's IP extraction rule (F-T8a: rightmost hop) ----

test("clientIpFromForwarded reads the RIGHTMOST hop of x-forwarded-for — the trusted proxy's, never the forgeable leftmost", () => {
  assert.equal(clientIpFromForwarded("1.2.3.4, 203.0.113.7"), "203.0.113.7");
  assert.equal(clientIpFromForwarded("203.0.113.7"), "203.0.113.7");
  assert.equal(clientIpFromForwarded("  1.2.3.4  ,203.0.113.7  "), "203.0.113.7");
  assert.equal(clientIpFromForwarded("1.2.3.4, 203.0.113.7,"), "203.0.113.7");
});

test("one IPv6 line is one sender, whichever of its addresses it uses", () => {
  for (const written of ["2001:db8:1:2::1", "2001:db8:1:2:ffff:ffff:ffff:ffff", "2001:DB8:1:2::9", "[2001:db8:1:2::1]:51234", "1.2.3.4, 2001:db8:1:2::7"]) {
    assert.equal(clientIpFromForwarded(written), "2001:db8:1:2::/64", written);
  }
  assert.equal(clientIpFromForwarded("2001:db8:1:3::1"), "2001:db8:1:3::/64");
  assert.equal(clientIpFromForwarded("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(clientIpFromForwarded("::1"), "0:0:0:0::/64");
  assert.equal(clientIpFromForwarded("fe80::1%en0"), "fe80:0:0:0::/64");
});

test("an IPv4 address is one sender with a port and written as IPv6 too", () => {
  for (const written of ["203.0.113.7", "203.0.113.7:51234", "::ffff:203.0.113.7", "::FFFF:cb00:7107", "[::ffff:203.0.113.7]:80"]) {
    assert.equal(clientIpFromForwarded(written), "203.0.113.7", written);
  }
  assert.equal(clientIpFromForwarded("unknown"), "unknown");
});

test("clientIpFromForwarded answers null for anything that names no client", () => {
  assert.equal(clientIpFromForwarded(null), null);
  assert.equal(clientIpFromForwarded(""), null);
  assert.equal(clientIpFromForwarded(","), null);
});

// ---- F1: the seam this module cannot exercise directly, proven at its boundary ----
//
// `assertNotRateLimited` in `server/auth.ts` lives inside a real Next request
// (it calls `getClientIp`, which needs `headers()`), and this repo has no
// request-scope shim for `next/headers` — both existing integration test
// files route around the same limitation for `nextCookies()` rather than
// simulate one (`auth.integration.test.ts`'s `realSessionCookie` comment,
// `invites.integration.test.ts:128`). So this proves the seam's second half:
// the exact error it throws on a refusal surfaces as `signup/errors.ts`'s
// `rate_limited` member rather than the generic one. The first half — the 6th
// signup really is refused — is the integration file's.
test("F1: a signup refusal surfaces as rate_limited, not signup-failed", () => {
  assert.equal(signupErrorCode(new RateLimitedError("signup")), "rate_limited");
});
