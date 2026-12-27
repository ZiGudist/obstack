import "server-only";
import { randomBytes } from "node:crypto";
import type { FixEvidence } from "@/lib/fix-types";
import { createFakeLinear, type FakeLinear } from "@/server/linear/fake";
import { getPool, queryRows } from "@/server/postgres";
import type { SessionContext } from "@/server/session";
import { createFakeSlack, type FakeSlack } from "@/server/slack/fake";
import { createFakeCodeHost, createFakeFixAgent, FAKE_INSTALLATION, FAKE_PERSON, type FakeCodeHost, type FakeFixAgent } from "./fake";
import type { SeenProblem } from "./problems";
import type { Deps } from "./providers";
import { addConnection, listConnections } from "./store";

/**
 * What the integration tests here share: workspaces of their own with people in them, and the
 * lifecycle's surroundings with everything outside Postgres replaced. Nothing but tests imports it.
 */
const tag = () => randomBytes(6).toString("hex");

export interface Place {
  workspaceId: string;
  owner: SessionContext;
  member: SessionContext;
}

async function makePlace(): Promise<Place> {
  const t = tag();
  const orgId = `org_fixes_${t}`;
  const workspaceId = `ws_fixes_${t}`;
  const person = async (name: string, role: string): Promise<SessionContext> => {
    const userId = `user_fixes_${name}_${t}`;
    await queryRows(`INSERT INTO "user" (id, name, email, "emailVerified") VALUES ($1, $2, $3, true)`, [userId, name, `${userId}@example.test`]);
    await queryRows(`INSERT INTO "member" (id, "organizationId", "userId", role, "createdAt") VALUES ($1, $2, $1, $3, now())`, [userId, orgId, role]);
    return { userId, orgId, workspaceId };
  };
  await queryRows(`INSERT INTO "organization" (id, name, slug, "createdAt") VALUES ($1, $1, $1, now())`, [orgId]);
  await queryRows(`INSERT INTO workspaces (id, org_id) VALUES ($1, $2)`, [workspaceId, orgId]);
  return { workspaceId, owner: await person("Ann", "owner"), member: await person("Bob", "member") };
}

/** Two workspaces that know nothing of each other, gone again afterwards. */
export async function withPlaces(run: (a: Place, b: Place) => Promise<void>): Promise<void> {
  const [a, b] = [await makePlace(), await makePlace()];
  try {
    await run(a, b);
  } finally {
    const both = [a, b];
    await queryRows(`DELETE FROM workspaces WHERE id = ANY($1)`, [both.map((place) => place.workspaceId)]);
    await queryRows(`DELETE FROM "user" WHERE id = ANY($1)`, [both.flatMap((place) => [place.owner.userId, place.member.userId])]);
    await queryRows(`DELETE FROM "organization" WHERE id = ANY($1)`, [both.map((place) => place.owner.orgId)]);
  }
}

export const endPool = () => getPool().end();

export function problem(over: Partial<SeenProblem> = {}): SeenProblem {
  const key = over.key ?? `error:${tag()}`;
  return {
    key,
    source: "error",
    title: `TypeError in ${key}`,
    service: "shop",
    environment: "production",
    environmentKind: "production",
    occurrences: 12,
    hoursSeen: 3,
    firstSeenAt: new Date(Date.now() - 60 * 60 * 1000),
    lastSeenAt: new Date(),
    traceId: null,
    spanStartedAt: null,
    isNew: true,
    runs: [],
    ...over,
  };
}

export const EVIDENCE: FixEvidence = { facts: [{ label: "Seen", value: "12 times" }], runs: [], logs: [], changes: [], missing: [] };

export interface World extends Deps {
  host: FakeCodeHost;
  agent: FakeFixAgent;
  linear: FakeLinear;
  slack: FakeSlack;
  /** What the telemetry says now, for each workspace. */
  found: Map<string, SeenProblem[]>;
  /** What is seen after a merge. */
  after: { problem: boolean; traffic: boolean } | null;
}

/**
 * A code host and an agent that count as real ones, so the month's allowance is spent, and
 * telemetry that is a list. The deciding is the simplest there is: every problem opens its own.
 */
export function makeWorld(over: { hostMode?: "github" | "fake"; agentMode?: "hosted" | "fake" } = {}): World {
  const world: World = {
    host: createFakeCodeHost(over.hostMode ?? "github"),
    agent: createFakeFixAgent(over.agentMode ?? "hosted", 0),
    linear: createFakeLinear(),
    slack: createFakeSlack(),
    found: new Map(),
    after: { problem: false, traffic: true },
    problems: {
      context: (workspaceId) => ({ workspaceId, nowMs: Date.now(), query: queryRows }) as ReturnType<Deps["problems"]["context"]>,
      read: async (ctx) => world.found.get(ctx.workspaceId) ?? [],
      find: async (ctx, fingerprint) => (world.found.get(ctx.workspaceId) ?? []).find(({ key }) => key === `error:${fingerprint}`) ?? null,
      decide: (problems, { open, quiet }) => {
        const covering = (key: string) => open.find((request) => request.keys.includes(key));
        return {
          join: problems.flatMap((one) => {
            const request = covering(one.key);
            return request ? [{ requestId: request.id, problem: one, raises: one.isNew && !request.told.includes(one.key) }] : [];
          }),
          open: problems.filter(({ key }) => !covering(key) && !quiet.has(key)).map((main) => ({ main, joined: [], urgency: main.isNew ? ("now" as const) : ("quiet" as const) })),
        };
      },
      gather: async (_ctx, main) => ({ evidence: EVIDENCE, suggestedRepository: null, title: main.title }),
      stillHappening: async () => world.after,
    },
  };
  return world;
}

/** Gives a workspace fixes for the month and a connection, and answers the connection's id. */
export async function readyToFix(place: Place, monthly = 5): Promise<string> {
  await queryRows(`INSERT INTO fix_allowances (workspace_id, monthly) VALUES ($1, $2)`, [place.workspaceId, monthly]);
  await addConnection({ workspaceId: place.workspaceId, installationId: FAKE_INSTALLATION, account: "demo", hostUserId: FAKE_PERSON, connectedBy: place.owner.userId }, queryRows);
  return (await listConnections(place.workspaceId, queryRows))[0].id;
}

/** One row of a request as it stands, for what no page shows. */
export async function rowOf(id: string): Promise<Record<string, unknown>> {
  return (await queryRows(`SELECT * FROM fix_requests WHERE id = $1`, [id]))[0];
}
