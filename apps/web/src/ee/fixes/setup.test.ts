// Under the obstack Commercial Licence, not the MIT licence: see ee/LICENSE at the root of the repository.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test, { after, before, beforeEach } from "node:test";
import { promisify } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { DEFAULT_MODEL } from "@/server/explain/anthropic";
import { SYSTEM_PROMPT } from "./prompt";
import { AGENT, ALLOWED_HOSTS, ENVIRONMENT, setUp } from "./setup";

// run with: npx tsx --conditions react-server --test src/ee/fixes/setup.test.ts

type Json = Record<string, unknown>;

/** Keeps agents and environments the way the provider does, as far as the script can tell. */
const stored: Record<string, (Json & { id: string })[]> = { agents: [], environments: [] };
const asked: string[] = [];
let server: Server;
let client: Anthropic;

before(async () => {
  server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const [, , kind, id] = new URL(request.url!, "http://provider.test").pathname.split("/");
    asked.push(`${request.method} ${kind}`);
    const list = stored[kind];
    let answer: Json;
    if (request.method === "GET") answer = { data: list, next_page: null };
    else if (id) {
      const found = list.find((entry) => entry.id === id)!;
      const { version, ...changes } = JSON.parse(text) as Json;
      if (kind === "agents") assert.equal(version, found.version);
      answer = Object.assign(found, changes, kind === "agents" ? { version: Number(found.version) + 1 } : {});
    } else {
      answer = { ...(JSON.parse(text) as Json), id: `${kind}_${list.length + 1}`, version: 1, archived_at: null, created_at: new Date(1e12 + list.length * 1000).toISOString() };
      list.push(answer as Json & { id: string });
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(answer));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  client = new Anthropic({ apiKey: "sk-test", authToken: null, baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
});

after(() => {
  server.closeAllConnections();
  server.close();
});

beforeEach(() => {
  stored.agents = [];
  stored.environments = [];
  asked.length = 0;
});

test("the agent has six tools, and none that reaches the web", () => {
  const [toolset] = AGENT.tools;
  assert.deepEqual(toolset.default_config, { enabled: false });
  assert.deepEqual(toolset.configs.map(({ name, permission_policy }) => `${name} ${permission_policy?.type}`), [
    "read always_allow", "glob always_allow", "grep always_allow", "bash auto", "edit auto", "write auto",
  ]);
  assert.deepEqual([AGENT.mcp_servers, AGENT.skills, AGENT.multiagent, AGENT.system, AGENT.model.id], [[], [], null, SYSTEM_PROMPT, DEFAULT_MODEL]);
});

test("the machine reaches package registries by name, and no code host", () => {
  const { networking } = ENVIRONMENT.config;
  assert.deepEqual({ ...networking, allowed_hosts: null }, { type: "limited", allowed_hosts: null, allow_package_managers: false, allow_mcp_servers: false });
  for (const host of ALLOWED_HOSTS) {
    assert.match(host, /^[a-z0-9-]+(\.[a-z0-9-]+)+$/, "a full name, with no star in it");
    assert.doesNotMatch(host, /github|gitlab|bitbucket|docker|ghcr/);
  }
});

test("the script makes one of each, and brings them up to date when it runs again", async () => {
  // Somebody else's things in the same account stay as they are.
  stored.agents.push({ id: "agents_other", name: "obstack fixes", metadata: {}, version: 7, created_at: "2020-01-01T00:00:00Z", archived_at: null });
  stored.environments.push({ id: "environments_old", metadata: { obstack: "fixes" }, created_at: "2020-01-01T00:00:00Z", archived_at: "2020-02-01T00:00:00Z" });
  const printed: string[] = [];
  const first = await setUp(client, (line) => printed.push(line));
  assert.deepEqual(printed.slice(-2), [`OBSTACK_FIX_AGENT_ID=${first.agentId}`, `OBSTACK_FIX_ENVIRONMENT_ID=${first.environmentId}`]);
  assert.notEqual(first.agentId, "agents_other");
  assert.notEqual(first.environmentId, "environments_old");

  stored.agents[1].system = "changed by hand";
  assert.deepEqual(await setUp(client, () => undefined), first);
  assert.deepEqual([stored.agents.length, stored.environments.length], [2, 2]);
  assert.deepEqual([stored.agents[1].system, stored.agents[1].version, stored.agents[0].version], [SYSTEM_PROMPT, 2, 7]);
  assert.deepEqual(asked.filter((entry) => entry.startsWith("DELETE")), []);
});

test("the pair keeps the name and the mark it was made with, so that a server that has one finds it", async () => {
  // People know the agent as Horus. Another mark here would make a second pair, with other ids.
  assert.deepEqual([AGENT.name, ENVIRONMENT.name], ["obstack fixes", "obstack fixes"]);
  assert.deepEqual([AGENT.metadata, ENVIRONMENT.metadata], [{ obstack: "fixes" }, { obstack: "fixes" }]);
  const printed: string[] = [];
  await setUp(client, (line) => printed.push(line));
  assert.ok(printed.some((line) => line.includes("next to OBSTACK_FIX_API_KEY")));
});

test("a dry run needs no key and prints everything that would be sent", async () => {
  const app = path.resolve(import.meta.dirname, "../../..");
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith("ANTHROPIC_") || name.startsWith("OBSTACK_FIX_")) delete env[name];
  const run = (...args: string[]) =>
    promisify(execFile)(process.execPath, [...process.execArgv.filter((arg) => arg !== "--test"), path.join(app, "src/ee/fixes/setup.ts"), ...args], { cwd: app, env });
  const { stdout } = await run("--dry-run");
  assert.ok(stdout.includes(JSON.stringify(ENVIRONMENT, null, 2)));
  assert.ok(stdout.includes(JSON.stringify(AGENT, null, 2)));
  assert.match(stdout, /Nothing is sent/);
  assert.deepEqual(asked, []);
  await assert.rejects(run(), /Set OBSTACK_FIX_API_KEY/);
});

test("no file here names a model, and each says which licence it is under", () => {
  for (const name of ["index", "github", "agent", "prompt", "setup", "agent.test", "github.test", "prompt.test", "setup.test"]) {
    const text = readFileSync(path.join(import.meta.dirname, `${name}.ts`), "utf8");
    assert.match(text.split("\n")[0], /^\/\/ Under the obstack Commercial Licence/, name);
    assert.ok(!text.includes(DEFAULT_MODEL), name);
  }
});
