import "server-only";
import { environmentKind, type NamedKind } from "@/lib/environments";
import type { SeenEnvironment } from "@/lib/fix-types";
import type { ScopedClickHouse } from "@/server/clickhouse";
import type { QueryRows } from "@/server/postgres";
import { forStore } from "@/server/telemetry-store";
import { DAY_READ_WAIT_MS, dayReads, inTurn } from "@/server/turns";
import type { FixContext } from "./problems";

/** The longest name of an environment or a service that is worked with. It is also what an answer can be stored under. */
export const MAX_NAME = 200;

/** A name that a person can answer for, and that both databases can store. */
export const isUsableName = (name: string): boolean => name.length <= MAX_NAME && !name.includes("\0") && name.isWellFormed();

/** What the workspace's owners said that names mean, for `environmentKind`. */
export async function readEnvironmentAnswers(workspaceId: string, query: QueryRows): Promise<Map<string, NamedKind>> {
  const rows = await query<{ name: string; kind: NamedKind }>(
    `SELECT name, kind FROM environment_groups WHERE workspace_id = $1 ORDER BY name LIMIT 1000`,
    [workspaceId],
  );
  return new Map(rows.map(({ name, kind }) => [name, kind]));
}

/**
 * Which services sent spans from which environment. It reads a day of spans, so it takes its
 * turn, and a store that is slow today costs whoever asked ten seconds and not thirty.
 */
const PAIRS_SQL = (table: string, since: string) => `
SELECT environment, service
FROM ${table}
WHERE workspace_id = {workspace_id:String}
  AND start_time >= ${since}
GROUP BY environment, service
ORDER BY environment, service
LIMIT 2000`;

export function servicesByEnvironment(ch: ScopedClickHouse, sinceMs: number): Promise<{ environment: string; service: string }[]> {
  return inTurn(dayReads, DAY_READ_WAIT_MS, () =>
    ch.queryRows<{ environment: string; service: string }>(
      forStore(
        PAIRS_SQL("obstack.spans", "fromUnixTimestamp64Milli({since_ms:Int64})"),
        PAIRS_SQL("telemetry.spans", "{since_ms:Int64} * 1000000"),
      ),
      { since_ms: Math.floor(sinceMs) },
      10,
    ),
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;
const KINDS = ["production", "staging", "development", "unknown"] as const;

/**
 * The environments of the last day with their services, and the ones an owner has answered for
 * although nothing came from them today, so that an answer can always be taken back.
 */
export async function seenEnvironments({
  workspaceId,
  ch,
  query,
  nowMs,
}: FixContext): Promise<{ environments: SeenEnvironment[]; unnamedServices: string[] }> {
  const [answers, pairs] = await Promise.all([readEnvironmentAnswers(workspaceId, query), servicesByEnvironment(ch, nowMs - DAY_MS)]);

  const services = new Map<string, string[]>([...answers.keys()].map((name) => [name, []]));
  const named = new Set<string>();
  for (const { environment, service } of pairs) {
    if (environment === "" || !isUsableName(environment)) continue;
    named.add(service);
    services.set(environment, [...(services.get(environment) ?? []), service]);
  }
  return {
    environments: [...services]
      .map(([name, its]) => ({ name, kind: environmentKind(name, answers), chosen: answers.has(name), services: its }))
      .sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || (a.name < b.name ? -1 : 1)),
    // A service that names its environment in some of its spans has only been changed, or has a job that does not.
    unnamedServices: [...new Set(pairs.filter(({ environment, service }) => environment === "" && !named.has(service)).map(({ service }) => service))],
  };
}
