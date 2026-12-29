import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { after, before, test } from "node:test";
import type { SessionContext } from "@/server/session";

// A page that was drawn for one workspace is sent while the session reads another one: somebody switched in
// another tab. What the page would make must not land there. Runs like every store's integration test.
const DSN = process.env.OBSTACK_TEST_POSTGRES_DSN;
const skip = DSN ? undefined : "OBSTACK_TEST_POSTGRES_DSN is unset";
if (DSN) process.env.OBSTACK_POSTGRES_DSN = DSN;
process.env.OBSTACK_DATA_MODE = "live";
process.env.CLICKHOUSE_URL ??= "http://127.0.0.1:1";
process.env.OBSTACK_BILLING_MODE = "polar-sandbox";
process.env.OBSTACK_FIXES_SCRIPTED = "1";
process.env.OBSTACK_SSO = "on";
process.env.BETTER_AUTH_URL ??= "http://localhost:3000";

const RUN = `stale_${process.pid}`;
const [OLD, NEW] = [`ws_${RUN}_old`, `ws_${RUN}_new`];
let session: SessionContext | null = { userId: `user_${RUN}`, orgId: `org_${RUN}`, workspaceId: NEW };
class SentTo extends Error {}
const loader = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = loader._load;
loader._load = function (request, ...rest) {
  if (request === "next/navigation") return { redirect: (to: string) => { throw new SentTo(to); } };
  if (request === "next/cache") return { revalidatePath: () => undefined };
  const real = load.call(this, request, ...rest) as Record<string, unknown>;
  return request === "@/server/session" ? { ...real, getSessionContext: async () => session } : real;
};
const requireHere = createRequire(__filename);
const { queryRows, getPool } = requireHere("@/server/postgres") as typeof import("@/server/postgres");
const settings = requireHere("./actions") as typeof import("./actions");
const billing = requireHere("./billing-actions") as typeof import("./billing-actions");
const company = requireHere("./company-actions") as typeof import("./company-actions");
const quickstart = requireHere("../onboarding/actions") as typeof import("../onboarding/actions");
const alerts = requireHere("@/components/alerts/actions") as typeof import("@/components/alerts/actions");
const open = requireHere("../workspace/route") as typeof import("../workspace/route");

const form = (fields: Record<string, string>) => {
  const data = new FormData();
  for (const [name, value] of Object.entries(fields)) data.set(name, value);
  return data;
};
const sentTo = (doing: Promise<unknown>) =>
  doing.then(() => "nowhere", (error: unknown) => { if (error instanceof SentTo) return error.message; throw error; });
const rowsOf = async (table: string) =>
  (await queryRows<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE workspace_id = $1`, [NEW]))[0].n;

before(async () => {
  if (skip) return;
  await queryRows(`INSERT INTO "organization" (id, name, slug, "createdAt") VALUES ($1, 'Stale', $1, now())`, [`org_${RUN}`]);
  await queryRows(`INSERT INTO workspaces (id, org_id) VALUES ($1, $3), ($2, $3)`, [OLD, NEW, `org_${RUN}`]);
});
after(async () => {
  if (skip) return;
  await queryRows(`DELETE FROM workspaces WHERE id = ANY($1)`, [[OLD, NEW]]);
  await queryRows(`DELETE FROM "organization" WHERE id = $1`, [`org_${RUN}`]);
  await getPool().end();
});

test("a page from before a switch changes nothing in the other workspace", { skip }, async () => {
  const says = "/app/settings?error=workspace-changed";
  assert.equal(await sentTo(settings.issueKey(form({ name: "production", workspaceId: OLD }))), says);
  assert.equal(await sentTo(billing.startCheckout(form({ planId: "team", workspaceId: OLD }))), says);
  assert.equal(await sentTo(quickstart.issueQuickstartKey(form({ workspaceId: OLD }))), "/app/onboarding");
  const price = { match: "our-model", inputPerMTok: "1", outputPerMTok: "2" };
  assert.match((await settings.saveOverride(form({ ...price, workspaceId: OLD }))).error ?? "", /another workspace/);
  const channel = { name: "ops", kind: "webhook" as const, target: "https://hooks.example.com/ops" };
  assert.match(JSON.stringify(await alerts.createNotificationChannel(channel, OLD)), /another workspace/);
  assert.deepEqual([await rowsOf("api_keys"), await rowsOf("pricing_overrides"), await rowsOf("notification_channels")], [0, 0, 0]);
  // Nobody is invited into the other company, or taken out of it, and its sign-in stays as it is.
  assert.equal(await sentTo(settings.inviteTeammate(form({ email: "new@example.com", workspaceId: OLD }))), says);
  assert.match((await settings.removeTeammate(`user_${RUN}_other`, OLD)).error ?? "", /another workspace/);
  assert.match((await company.saveCompany(form({ domain: "example.com", workspaceId: OLD }))).error ?? "", /another workspace/);
  const { checkCompanyDomain, testCompany, turnCompanyOn, turnCompanyOff, requireCompany, allowPasswords, removeCompany } = company;
  for (const change of [checkCompanyDomain, testCompany, turnCompanyOn, turnCompanyOff, requireCompany, allowPasswords, removeCompany]) {
    assert.match((await change(OLD)).error ?? "", /another workspace/, change.name);
  }

  // The page of the open workspace goes on as before, and so does one that names none.
  assert.match((await settings.issueKey(form({ name: "production", workspaceId: NEW }))).token, /^ok_live_/);
  assert.match((await quickstart.issueQuickstartKey(form({}))).token, /^ok_live_/);
  assert.equal((await settings.saveOverride(form({ ...price, workspaceId: NEW }))).error, null);
  assert.ok("channel" in ((await alerts.createNotificationChannel(channel, NEW)) ?? {}));
});

test("a tab can ask which workspace is open, and somebody signed out gets no answer", { skip }, async () => {
  assert.deepEqual(await (await open.GET()).json(), { workspaceId: NEW });
  session = null;
  assert.equal((await open.GET()).status, 401);
});
