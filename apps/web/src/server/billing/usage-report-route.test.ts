import assert from "node:assert/strict";
import test, { beforeEach, mock } from "node:test";
import { Pool } from "pg";

// run with: npm test --workspace apps/web
//
// The cron route in a LIVE-mode process (the mock-mode no-op is asserted in
// `billing.test.ts`, because `dataMode` is resolved once per process — D156).
// The route is driven whole: its own gate, secret, reporter and Polar client,
// with only the two network edges replaced — `pg`'s query and `fetch` — so no
// Postgres and no Polar is reached.
process.env.OBSTACK_DATA_MODE = "live";
process.env.CLICKHOUSE_URL ??= "http://clickhouse.invalid:8123";
process.env.OBSTACK_POSTGRES_DSN = "postgres://test:test@127.0.0.1:1/test";
process.env.POLAR_ACCESS_TOKEN = "polar_oat_test";

const SECRET = "cron-secret-for-this-file";
const HOUR_MS = 60 * 60 * 1000;

const ledger = mock.method(Pool.prototype, "query", async () => ({ rows: [] as unknown[] }));
const polar = mock.method(globalThis, "fetch", async () => Response.json({ inserted: 1, duplicates: 0 }));

beforeEach(() => {
  process.env.OBSTACK_BILLING_MODE = "polar-sandbox";
  process.env.CRON_SECRET = SECRET;
  ledger.mock.resetCalls();
  polar.mock.resetCalls();
});

const get = async (authorization?: string): Promise<Response> => {
  const route = await import("@/app/api/billing/usage-report/route");
  return route.GET(
    new Request("https://obstack.dev/api/billing/usage-report", {
      headers: authorization === undefined ? {} : { authorization },
    }),
  );
};

const untouched = () => {
  assert.equal(ledger.mock.callCount(), 0, "the ledger was read");
  assert.equal(polar.mock.callCount(), 0, "Polar was called");
};

test("an unset or empty CRON_SECRET admits nobody", async () => {
  for (const unset of [undefined, ""]) {
    if (unset === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = unset;
    for (const header of [undefined, "", "Bearer ", "Bearer undefined", `Bearer ${SECRET}`]) {
      const response = await get(header);
      assert.equal(response.status, 401, `${JSON.stringify(unset)} / ${JSON.stringify(header)}`);
      assert.equal(await response.text(), "", "a refusal carried a body");
    }
  }
  untouched();
});

test("a wrong secret is refused", async () => {
  for (const header of [undefined, SECRET, "Bearer wrong", `Bearer ${SECRET}x`, `Basic ${SECRET}`]) {
    assert.equal((await get(header)).status, 401, JSON.stringify(header));
  }
  untouched();
});

test("fake billing is a 200 no-op that says so", async () => {
  delete process.env.OBSTACK_BILLING_MODE;
  const response = await get(`Bearer ${SECRET}`);
  assert.equal(response.status, 200);
  assert.equal(((await response.json()) as { reported: boolean }).reported, false);
  untouched();
});

test("the right secret runs the report once: one ledger read, one call to Polar", async () => {
  const hour = new Date(Math.floor(Date.now() / HOUR_MS) * HOUR_MS - 3 * HOUR_MS);
  ledger.mock.mockImplementationOnce(async () => ({
    rows: [{ workspace_id: "ws_cron", period_start: hour, spans: "7", logs: "3" }],
  }));

  const response = await get(`Bearer ${SECRET}`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { reported: true, events: 1, inserted: 1, duplicates: 0 });
  assert.equal(ledger.mock.callCount(), 1);
  assert.equal(polar.mock.callCount(), 1);

  const [input, init] = polar.mock.calls[0].arguments as unknown as [Request | string, RequestInit?];
  const sent = await new Request(input, init).text();
  assert.match(sent, new RegExp(`usage:ws_cron:${hour.toISOString().replaceAll(".", "\\.")}`));
});

test("a failed run is a bare 500, with the cause in the log only", async () => {
  ledger.mock.mockImplementationOnce(async () => {
    throw new Error("connect ECONNREFUSED 10.0.0.7:5432");
  });
  const logged: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  try {
    const response = await get(`Bearer ${SECRET}`);
    assert.equal(response.status, 500);
    assert.equal(await response.text(), "");
  } finally {
    console.error = original;
  }
  assert.match(logged[0] ?? "", /\[billing\] usage report failed: connect ECONNREFUSED/);
});
