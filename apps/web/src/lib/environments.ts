/**
 * What an environment's name means. An app names its environment as it likes
 * (`deployment.environment.name`), and whether a problem is urgent depends on it.
 * Client-safe: the settings and the badges read it too.
 */
export type EnvironmentKind = "production" | "staging" | "development" | "unknown";

/** What an owner can say a name means. `unknown` is only ever what is left without an answer. */
export const NAMED_KINDS = ["production", "staging", "development"] as const;
export type NamedKind = (typeof NAMED_KINDS)[number];

/** By how much a wrong guess would hurt, so that a list or a choice puts production first. */
export const WORST_FIRST: readonly EnvironmentKind[] = ["production", "staging", "unknown", "development"];

const USUAL: Record<NamedKind, readonly string[]> = {
  production: ["production", "prod", "prd", "live"],
  staging: ["staging", "stage", "stg", "preview", "pre-production", "preproduction", "preprod", "pre-prod", "uat", "qa", "test", "testing", "sandbox", "canary"],
  development: ["development", "develop", "dev", "local", "localhost"],
};

/**
 * `overrides` are the workspace's own answers, by exact name, and they win. Otherwise only a
 * whole usual name counts: `prod-replay` or `non-prod` could be anything, and a guess of
 * "production" would wake someone.
 */
export function environmentKind(name: string, overrides: ReadonlyMap<string, NamedKind> = new Map()): EnvironmentKind {
  const own = overrides.get(name);
  if (own) return own;
  const plain = name.trim().toLowerCase().replaceAll("_", "-");
  return NAMED_KINDS.find((kind) => USUAL[kind].includes(plain)) ?? "unknown";
}
