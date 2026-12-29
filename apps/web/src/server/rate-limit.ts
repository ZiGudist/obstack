import "server-only";
import { isIPv6 } from "node:net";
import { headers } from "next/headers";
import { MCP_RATE_LIMIT } from "@/lib/mcp-types";
import type { QueryRows } from "@/server/postgres";

/**
 * obstack's own abuse control for `/signup` and `/login` (D339). It exists
 * because better-auth's built-in limiter never runs for either call: signup
 * and sign-in go through in-process `auth.api.signUpEmail` /
 * `auth.api.signInEmail` (`server/auth.ts`, `app/login/actions.ts`), and
 * better-auth's limiter is wired only into the HTTP router's `onRequest` —
 * the mounted `/api/auth/[...all]` handler that these two actions never call
 * (measured against the vendored 1.7.31 build: `dist/api/to-auth-endpoints.mjs`,
 * the in-process path, carries zero `rateLimit` references — S5 kickoff E1).
 *
 * A sliding window keyed `(subject, action)`, counted in Postgres
 * (`0017_rate_limits.sql`) so that every instance of the web app spends from
 * the same allowance, however many there are.
 */

/**
 * `mcp` (S8.1 D645) is keyed by the KEY ID, not an address: the subject a
 * bearer endpoint can actually attribute a call to. An IP-keyed limit there
 * would let one key exhaust a NAT's worth of colleagues, and a key is never
 * absent on that path — the 401 runs first — so its fail-open branch is
 * unreachable for it. The window is `MCP_RATE_LIMIT`, single-sourced with the
 * page copy and the docs.
 */
/**
 * `password` and `email` (D713) are the account page's two writes that take
 * an attempt at something secret or disclose something about another account
 * — the current-password verify behind a password change, and the taken-
 * address answer behind an email change (`server/account.ts`). Both are
 * keyed by the USER ID, the `mcp` precedent: a signed-in write is attributable
 * to the account it runs as, and an IP-keyed budget there would let one
 * stolen cookie spend a NAT's worth of colleagues' attempts. The subject is
 * never absent on that path — the session gate runs first — so the fail-open
 * branch is unreachable for them too.
 */
export type RateLimitAction =
  | "signup"
  | "login"
  | "mcp"
  | "password"
  | "email"
  | "company-login"
  | "company-callback"
  | "company-setup"
  | "members";

type Policy = { max: number; windowMs: number };

const POLICIES: Record<RateLimitAction, Policy> = {
  signup: { max: 5, windowMs: 60 * 60 * 1000 },
  login: { max: 10, windowMs: 10 * 60 * 1000 },
  mcp: { max: MCP_RATE_LIMIT.max, windowMs: MCP_RATE_LIMIT.windowMs },
  password: { max: 5, windowMs: 10 * 60 * 1000 },
  email: { max: 5, windowMs: 60 * 60 * 1000 },
  // By address, as `login` is, but nothing secret is tried here, only the way to a provider and
  // back. A whole company comes from one address, and all of it signs in again every morning.
  "company-login": { max: 100, windowMs: 10 * 60 * 1000 },
  "company-callback": { max: 100, windowMs: 10 * 60 * 1000 },
  // By user. Each of these makes this server ask another one, or takes somebody out.
  "company-setup": { max: 30, windowMs: 10 * 60 * 1000 },
  members: { max: 30, windowMs: 10 * 60 * 1000 },
};

/**
 * Judge and spend in ONE statement — `explain/quota.ts`'s shape (D225), for its
 * reason: the conflicting update runs under the row lock, so the second of two
 * simultaneous attempts is judged against what the first one committed. One
 * statement means no lock to take and no `TxQuery` (D198). Zero rows returned
 * is the refusal, and a refused attempt is not counted.
 *
 * $1 key, $2 max, $3 now, $4 the window's start, $5 when this row expires.
 */
const SPEND_SQL = `
  INSERT INTO rate_limits AS r (key, hits, expires_at)
       VALUES ($1, ARRAY[$3::timestamptz], $5::timestamptz)
  ON CONFLICT (key) DO UPDATE
          SET hits = ARRAY(SELECT h FROM unnest(r.hits) AS h WHERE h > $4::timestamptz) || $3::timestamptz,
              expires_at = EXCLUDED.expires_at
        WHERE (SELECT count(*) FROM unnest(r.hits) AS h WHERE h > $4::timestamptz) < $2::int
    RETURNING cardinality(r.hits) AS used`;

/**
 * Keeps the table from growing without bound: a row can only be added by the
 * first attempt of a window, and each of those removes up to 100 expired ones.
 * SKIP LOCKED so two sweeps never wait on each other.
 */
const SWEEP_SQL = `
  DELETE FROM rate_limits
   WHERE key IN (SELECT key FROM rate_limits
                  WHERE expires_at <= $1
                  LIMIT 100
                    FOR UPDATE SKIP LOCKED)`;

/** Fires once per process, never once per refused request — the K0 staging gate greps for this line. */
let warnedNoIp = false;

/**
 * `allowed: true` means the attempt is now counted. A missing IP fails OPEN
 * (and is counted nowhere) — D339's ruling — because refusing every request
 * behind a proxy that does not forward `x-forwarded-for` would be an outage,
 * not a mitigation. The one-time warning is the loud half of "fail open,
 * loud": it names the situation so staging log review (K0) catches a
 * misconfigured proxy before launch, without making every anonymous request
 * pay for a `console.warn` call.
 *
 * A store that errors fails CLOSED: the error is thrown, and the caller's own
 * failure path answers. Every action guarded here needs the same Postgres in
 * its next statement, so letting the attempt through would rescue nobody and
 * would hand out unlimited password guesses while only this table is broken.
 *
 * It answers an object so that a caller has to read `allowed`, which a promise
 * does not have: with a boolean, `if (!checkRateLimit(…))` minus its `await`
 * compiles and silently allows everything.
 */
export async function checkRateLimit(
  action: RateLimitAction,
  subject: string | null,
  query: QueryRows,
  now = Date.now(),
): Promise<{ allowed: boolean }> {
  if (subject === null) {
    if (!warnedNoIp) {
      warnedNoIp = true;
      console.warn(
        `[rate-limit] could not determine a client IP for the "${action}" action — allowing the request (fail-open by design, D339)`,
      );
    }
    return { allowed: true };
  }

  const { max, windowMs } = POLICIES[action];
  const [row] = await query<{ used: number }>(SPEND_SQL, [
    `${action}:${subject}`,
    max,
    new Date(now),
    new Date(now - windowMs),
    new Date(now + windowMs),
  ]);
  if (!row) return { allowed: false };

  if (row.used === 1) {
    // Housekeeping: the attempt is already counted, so a failed sweep is a log
    // line and the next new window tries again.
    await query(SWEEP_SQL, [new Date(now)]).catch((error: unknown) => {
      console.error(
        `[rate-limit] sweep failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }
  return { allowed: true };
}

/**
 * D339's refusal, named so each surface's `errors.ts` can select its own
 * copy ("Too many attempts...") instead of falling through to that surface's
 * generic member. The login seam never needs this class — it knows the
 * refusal at the call site and returns the vocabulary code directly — but
 * the signup seam throws across a module boundary it does not own
 * (`app/signup/actions.ts`'s existing catch), so the shape has to survive
 * that throw. `instanceof` is the check, not `.name` duck-typing, because
 * this class is ours end to end and nothing forges it from outside.
 */
export class RateLimitedError extends Error {
  constructor(action: RateLimitAction) {
    super(`too many ${action} attempts from this address`);
    this.name = "RateLimitedError";
  }
}

/**
 * D339's IP rule as signed (advisor condition F-T8a): the RIGHTMOST hop of
 * `x-forwarded-for`. Everything to the left is client-supplied — a forger
 * rotating the leftmost value would open a fresh bucket per request — while
 * the rightmost entry is the one the single trusted proxy in front of the
 * app writes, whether it appends or replaces. Vercel's edge replaces: it
 * overwrites the header with the client's own address, so there is one hop and
 * it is the rightmost. No header at all names no client → `null`.
 *
 * An IPv6 address counts by its first half, as it does in better-auth: one line has every address of
 * the second half, and each would have an allowance of its own.
 */
export function clientIpFromForwarded(headerValue: string | null): string | null {
  if (!headerValue) return null;
  const hop = headerValue.split(",").map((h) => h.trim()).filter(Boolean).at(-1);
  if (!hop) return null;
  // Some proxies write a port, which is another one for each connection.
  const address = hop.replace(/^\[(.*)\](:\d+)?$/, "$1").replace(/^([\d.]+):\d+$/, "$1");
  if (!isIPv6(address)) return address;

  const [start, end] = new URL(`http://[${address.split("%")[0]}]`).hostname.slice(1, -1).split("::").map((side) => side.split(":").filter(Boolean));
  const groups = end ? [...start, ...Array<string>(8 - start.length - end.length).fill("0"), ...end] : start;
  if (groups.slice(0, 6).join(":") !== "0:0:0:0:0:ffff") return `${groups.slice(0, 4).join(":")}::/64`;
  // An IPv4 address, written as IPv6.
  return groups.slice(6).flatMap((group) => [parseInt(group, 16) >> 8, parseInt(group, 16) & 255]).join(".");
}

/**
 * The current request's `x-forwarded-for`, or `null` if there is no IP to
 * read — which includes the case this repo already measured for
 * `next/headers`'s cookie half (`auth.integration.test.ts`'s
 * `realSessionCookie` comment): a caller reached outside a Next request scope
 * at all, e.g. this repo's own integration tests calling `signUpWithWorkspace`
 * directly with no request behind it. `headers()` throws there
 * ("`headers` was called outside a request scope" — measured against the
 * installed `next` build, `server/request/headers.js`); that is not a
 * different situation from "no IP present", it is the same one, so it folds
 * into the identical fail-open path rather than becoming a second error shape
 * the caller has to also handle.
 */
export async function getClientIp(): Promise<string | null> {
  try {
    return clientIpFromForwarded((await headers()).get("x-forwarded-for"));
  } catch (error) {
    if (error instanceof Error && error.message.includes("was called outside a request scope")) {
      return null;
    }
    throw error;
  }
}
