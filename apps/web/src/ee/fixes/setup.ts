// Under the obstack Commercial Licence, not the MIT licence: see ee/LICENSE at the root of the repository.
import "server-only";
import { pathToFileURL } from "node:url";
import Anthropic from "@anthropic-ai/sdk";
import { DEFAULT_MODEL } from "@/server/explain/anthropic";
import { readApiKey } from "./agent";
import { SYSTEM_PROMPT } from "./prompt";

/**
 * Makes the agent and its environment at the provider, or brings the ones it made before up to
 * date. A person runs it once, and again after a change to this file or to `prompt.ts`:
 *
 *   npx tsx --conditions react-server src/ee/fixes/setup.ts [--dry-run]
 *
 * It finds its own by a mark in their metadata, so running it twice makes nothing twice, and a
 * key for another workspace of the account makes a pair of its own there.
 */

const MARK = { obstack: "fixes" };

/**
 * The registries a project installs from, one by one. The provider has one switch for all package
 * managers, and it opens code hosts such as github.com as well, where anybody can receive an
 * upload. The repository itself needs no entry: the provider brings it in from outside.
 *
 * What is left: some registries, npm and RubyGems for example, take packages in at the address where
 * they give them out. Code in the machine that brings an account of its own could publish there what
 * it can read, which is this one repository and the evidence. The machine holds no key it could take.
 * The rules in the prompt, install scripts being off, and the provider's check of each command make
 * that hard. They do not make it impossible.
 */
export const ALLOWED_HOSTS = [
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
  "index.crates.io",
  "static.crates.io",
  "proxy.golang.org",
  "sum.golang.org",
  "repo1.maven.org",
  "repo.maven.apache.org",
  "plugins.gradle.org",
  "plugins-artifacts.gradle.org",
  "services.gradle.org",
  "rubygems.org",
  "index.rubygems.org",
  "repo.packagist.org",
];

type AgentParams = Anthropic.Beta.Agents.AgentCreateParams;
type ToolConfig = Anthropic.Beta.Agents.BetaManagedAgentsAgentToolConfigParams;

/**
 * The provider looks at each call and lets it through, refuses it, or asks. The installed SDK is
 * older than this policy and does not know its name, but sends it as it is.
 */
const CHECKED = { type: "auto" } as unknown as ToolConfig["permission_policy"];
const ALLOWED: ToolConfig["permission_policy"] = { type: "always_allow" };

export const AGENT = {
  name: "obstack fixes",
  description: "Prepares a small change for a problem obstack saw. Made by obstack's set-up script, which writes over changes made here.",
  // Effort is named because the default differs from model to model. This is where the provider's guide says to begin.
  model: { id: DEFAULT_MODEL, effort: "medium" },
  system: SYSTEM_PROMPT,
  tools: [
    {
      type: "agent_toolset_20260401",
      // Off unless it is named, so that a tool the provider adds later, or web search, is not simply there.
      default_config: { enabled: false },
      configs: [
        { name: "read", enabled: true, permission_policy: ALLOWED },
        { name: "glob", enabled: true, permission_policy: ALLOWED },
        { name: "grep", enabled: true, permission_policy: ALLOWED },
        { name: "bash", enabled: true, permission_policy: CHECKED },
        { name: "edit", enabled: true, permission_policy: CHECKED },
        { name: "write", enabled: true, permission_policy: CHECKED },
      ],
    },
  ],
  // Named although they are empty, so that a second run takes away what somebody added by hand.
  mcp_servers: [],
  skills: [],
  multiagent: null,
  metadata: MARK,
} satisfies AgentParams;

export const ENVIRONMENT = {
  name: "obstack fixes",
  description: "Where obstack's agent works: it reaches package registries and nothing else.",
  config: {
    type: "cloud",
    networking: { type: "limited", allowed_hosts: ALLOWED_HOSTS, allow_package_managers: false, allow_mcp_servers: false },
  },
  metadata: MARK,
} satisfies Anthropic.Beta.Environments.EnvironmentCreateParams;

interface Made {
  id: string;
  archived_at?: string | null;
  metadata: Record<string, string>;
}

/** The one this script made. If there are several, the oldest, which is the one the server uses. */
async function find<T extends Made & { created_at: string }>(all: AsyncIterable<T>): Promise<T | undefined> {
  const mine: T[] = [];
  for await (const entry of all) if (entry.metadata?.obstack === MARK.obstack && !entry.archived_at) mine.push(entry);
  return mine.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))[0];
}

export async function setUp(client: Anthropic, print: (line: string) => void): Promise<{ agentId: string; environmentId: string }> {
  const oldEnvironment = await find(client.beta.environments.list({ limit: 100 }));
  const environment = oldEnvironment
    ? await client.beta.environments.update(oldEnvironment.id, ENVIRONMENT)
    : await client.beta.environments.create(ENVIRONMENT, { maxRetries: 0 });
  print(`# ${oldEnvironment ? "Brought the environment up to date" : "Made the environment"}`);

  const oldAgent = await find(client.beta.agents.list({ limit: 100 }));
  const agent = oldAgent
    ? await client.beta.agents.update(oldAgent.id, { ...AGENT, version: oldAgent.version })
    : await client.beta.agents.create(AGENT, { maxRetries: 0 });
  print(`# ${oldAgent ? "Brought the agent up to date" : "Made the agent"}, version ${agent.version}`);

  print("# Set these where the web app runs, next to OBSTACK_FIX_API_KEY:");
  print(`OBSTACK_FIX_AGENT_ID=${agent.id}`);
  print(`OBSTACK_FIX_ENVIRONMENT_ID=${environment.id}`);
  return { agentId: agent.id, environmentId: environment.id };
}

/** What would be sent, in full. It needs no key and sends nothing. */
export function dryRun(print: (line: string) => void): void {
  print("# Nothing is sent. One of each is made, or brought up to date when it is there already.");
  print(`# Environment\n${JSON.stringify(ENVIRONMENT, null, 2)}`);
  print(`# Agent\n${JSON.stringify(AGENT, null, 2)}`);
}

async function main(): Promise<void> {
  if (process.argv.includes("--dry-run")) return dryRun(console.log);
  const apiKey = readApiKey();
  if (!apiKey) throw new Error("Set OBSTACK_FIX_API_KEY, or add --dry-run to see what would be sent.");
  // Said in full for the same reason as in `agent.ts`: the environment must not choose the address.
  await setUp(new Anthropic({ apiKey, authToken: null, baseURL: "https://api.anthropic.com", logLevel: "off" }), console.log);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
