import "server-only";
import { createHash, randomBytes } from "node:crypto";
import type { Repository } from "@/lib/fix-types";
import { FixRefusal, type CodeHost, type FixAgent, type Installation, type PullRequestDraft, type PullRequestState, type RunOutput, type RunProgress, type RunStep } from "./types";

/**
 * Stand-ins for the code host and the agent, for tests and for running the product without
 * either. Everything on obstack's side of them is the real code. They keep what they were asked
 * in this module's memory, which a test reads; what a person sees is worked out from the run's
 * own name, so a dev server can restart in the middle of a run.
 */
export const SCRIPTED_NOTICE = "This is a scripted test run. Horus did not read your code, and nothing is changed on GitHub.";

const FILES: Record<string, string> = {
  "package.json": `{
  "name": "shop",
  "private": true,
  "scripts": { "test": "node --test" }
}
`,
  "src/checkout.ts": `import { priceOf } from "./prices";

export interface Line {
  sku: string;
  quantity: number;
}

/** What a cart costs, in cents. */
export function total(lines: Line[]): number {
  let sum = 0;
  for (const line of lines) {
    sum += priceOf(line.sku).cents * line.quantity;
  }
  return sum;
}
`,
  "src/prices.ts": `const PRICES = new Map([
  ["tea", { cents: 450 }],
  ["coffee", { cents: 1200 }],
]);

export function priceOf(sku: string): { cents: number } {
  return PRICES.get(sku)!;
}
`,
};

/** Made by git from the files above, and checked against them like any other. */
const PATCH = `diff --git a/src/checkout.test.ts b/src/checkout.test.ts
new file mode 100644
index 0000000..5f267c6
--- /dev/null
+++ b/src/checkout.test.ts
@@ -0,0 +1,7 @@
+import assert from "node:assert/strict";
+import { test } from "node:test";
+import { total } from "./checkout";
+
+test("a cart with something that has no price says which", () => {
+  assert.throws(() => total([{ sku: "cocoa", quantity: 1 }]), /no price for cocoa/);
+});
diff --git a/src/checkout.ts b/src/checkout.ts
index 12cbd23..a27ba0f 100644
--- a/src/checkout.ts
+++ b/src/checkout.ts
@@ -9,7 +9,9 @@ export interface Line {
 export function total(lines: Line[]): number {
   let sum = 0;
   for (const line of lines) {
-    sum += priceOf(line.sku).cents * line.quantity;
+    const price = priceOf(line.sku);
+    if (!price) throw new Error(\`There is no price for \${line.sku}\`);
+    sum += price.cents * line.quantity;
   }
   return sum;
 }
diff --git a/src/prices.ts b/src/prices.ts
index 29b0351..e0d2486 100644
--- a/src/prices.ts
+++ b/src/prices.ts
@@ -3,6 +3,7 @@ const PRICES = new Map([
   ["coffee", { cents: 1200 }],
 ]);
 
-export function priceOf(sku: string): { cents: number } {
-  return PRICES.get(sku)!;
+/** Undefined for something that is not sold any more. */
+export function priceOf(sku: string): { cents: number } | undefined {
+  return PRICES.get(sku);
 }
`;

const newFile = (path: string, line: string) => `diff --git a/${path} b/${path}
new file mode 100644
index 0000000..1111111
--- /dev/null
+++ b/${path}
@@ -0,0 +1 @@
+${line}
`;

// ---------------------------------------------------------------- code host

const REPOSITORIES: Omit<Repository, "connectionId">[] = [
  { id: "101", name: "demo/shop", isPublic: false, defaultBranch: "main" },
  { id: "102", name: "demo/storefront", isPublic: true, defaultBranch: "main" },
];
const HEAD = createHash("sha1").update(JSON.stringify(FILES)).digest("hex");
export const FAKE_INSTALLATION = "1001";
export const FAKE_PERSON = "7";
const BACK = "/api/fixes/connected";

type Method = Exclude<keyof CodeHost, "mode" | "available" | "authorizeUrl" | "installUrl"> | Exclude<keyof FixAgent, "mode" | "available">;

/** What a test can do to a stand-in, and what it can ask of it afterwards. */
interface Controls {
  readonly calls: { method: Method; args: unknown[] }[];
  /** Runs before each call is answered: to make one fail, or to hold it while something else happens. */
  before: (method: Method) => void | Promise<void>;
}

export interface FakeCodeHost extends CodeHost, Controls {
  /** What the one person who comes back sees. */
  installationsNow: Installation[];
  repositoriesNow: Omit<Repository, "connectionId">[];
  /** Repositories, by their id, that the person who connected cannot write to any more. */
  readonly lost: Set<string>;
  files: Record<string, string>;
  /** Keys that were given out and not cancelled. */
  readonly keys: Set<string>;
  readonly pullRequests: Map<number, { draft: PullRequestDraft; state: PullRequestState; mergedAt: Date | null }>;
}

/** The same branch has the same number, so asking twice opens one. */
const numberOf = (branch: string) => (createHash("sha1").update(branch).digest().readUInt32BE(0) % 9_000) + 1;

export function createFakeCodeHost(mode: CodeHost["mode"] = "fake"): FakeCodeHost {
  const called = (method: Method, ...args: unknown[]) => {
    host.calls.push({ method, args });
    return host.before(method);
  };
  const host: FakeCodeHost = {
    mode,
    calls: [],
    before: () => undefined,
    installationsNow: [{ installationId: FAKE_INSTALLATION, account: "demo", hostUserId: FAKE_PERSON, problem: null }],
    repositoriesNow: REPOSITORIES,
    lost: new Set(),
    files: FILES,
    keys: new Set(),
    pullRequests: new Map(),
    available: () => true,
    // Both pages answer at once with what the real ones answer after a click.
    authorizeUrl: (state) => `${BACK}?${new URLSearchParams({ code: "fake", state })}`,
    installUrl: () => `${BACK}?${new URLSearchParams({ installation_id: FAKE_INSTALLATION, setup_action: "install" })}`,
    async installations(code, only) {
      await called("installations", code, only);
      if (code !== "fake") throw new FixRefusal("GitHub did not confirm who you are. Start again from the Horus page.");
      return host.installationsNow.filter(({ installationId }) => only === undefined || installationId === only);
    },
    async repositories(installationId, hostUserId) {
      await called("repositories", installationId, hostUserId);
      return host.repositoriesNow.filter(({ id }) => !host.lost.has(id));
    },
    async repository(installationId, repositoryId, hostUserId) {
      await called("repository", installationId, repositoryId, hostUserId);
      return host.repositoriesNow.find(({ id }) => id === repositoryId && !host.lost.has(id)) ?? null;
    },
    async head(installationId, repositoryId, branch) {
      await called("head", installationId, repositoryId, branch);
      return HEAD;
    },
    async readKey(installationId, repositoryId) {
      await called("readKey", installationId, repositoryId);
      const value = `fake_key_${randomBytes(12).toString("hex")}`;
      host.keys.add(value);
      return value;
    },
    async cancelKey(key) {
      await called("cancelKey", key);
      host.keys.delete(key);
    },
    async readFiles(installationId, repositoryId, sha, paths) {
      await called("readFiles", installationId, repositoryId, sha, paths);
      return new Map(paths.map((path) => [path, Object.hasOwn(host.files, path) ? host.files[path] : null]));
    },
    async openPullRequest(installationId, draft) {
      await called("openPullRequest", installationId, draft);
      const number = numberOf(draft.branch);
      if (!host.pullRequests.has(number)) host.pullRequests.set(number, { draft, state: "open", mergedAt: null });
      return { number, url: `https://example.com/${draft.repository}/pull/${number}` };
    },
    async pullRequestState(installationId, repositoryId, number) {
      await called("pullRequestState", installationId, repositoryId, number);
      const known = host.pullRequests.get(number);
      return { state: known?.state ?? "open", mergedAt: known?.mergedAt ?? null };
    },
  };
  return host;
}

// -------------------------------------------------------------------- agent

export type FakeOutcome = "fix" | "no_fix" | "crash" | "secret" | "workflow" | "over_budget" | "never";

export interface FakeFixAgent extends FixAgent, Controls {
  /** What the next run comes to. */
  outcome: FakeOutcome;
  seconds: number;
  /** Runs that were started and neither stopped nor over. */
  readonly running: Set<string>;
  readonly forgotten: Set<string>;
  /** The newest run of each request. */
  readonly runs: Map<string, string>;
}

const STEPS: RunStep[] = [
  { kind: "note", text: SCRIPTED_NOTICE, detail: "" },
  { kind: "read", text: "Read src/checkout.ts", detail: "" },
  { kind: "read", text: "Read src/prices.ts", detail: "" },
  { kind: "note", text: "A cart can hold something that has no price, and the total then reads the price of nothing.", detail: "" },
  { kind: "edit", text: "Changed src/checkout.ts and src/prices.ts, and added src/checkout.test.ts", detail: "" },
  { kind: "command", text: "npm test", detail: "ok 1 - a cart with something that has no price says which\n# tests 1\n# pass 1\n# fail 0" },
];
const COST = 0.42;

function outputOf(outcome: FakeOutcome): RunOutput {
  const output: RunOutput = {
    title: "Say which item has no price",
    summary: `${SCRIPTED_NOTICE}\n\nThe total of a cart now stops with the name of the item that has no price, and a test holds it.`,
    cause: "A cart can hold an item that is not sold any more. Its price is not there, and the total read it anyway.",
    tests: [{ command: "npm test", passed: true }],
    unsure: ["Whether such an item should be left out of the cart before it gets this far."],
    patch: PATCH,
  };
  if (outcome === "no_fix") return { ...output, title: "", summary: "", cause: "The error comes from a service that is not in this repository.", tests: [], patch: "" };
  // In two parts, so that nothing which reads this file takes it for a real one.
  if (outcome === "secret") return { ...output, patch: PATCH + newFile("src/key.ts", `export const key = "${"AKIA"}${"Q3EGRZ7XWV2NTMKP"}";`) };
  if (outcome === "workflow") return { ...output, patch: PATCH + newFile(".github/workflows/deploy.yml", "on: push") };
  return output;
}

const RUN = /^fake_(\d+)_(\d+)_([a-z_]+)_[0-9a-f]+$/;

export function createFakeFixAgent(mode: FixAgent["mode"] = "fake", seconds = 20): FakeFixAgent {
  const called = (method: Method, ...args: unknown[]) => {
    agent.calls.push({ method, args });
    return agent.before(method);
  };
  const agent: FakeFixAgent = {
    mode,
    calls: [],
    before: () => undefined,
    outcome: "fix",
    seconds,
    running: new Set(),
    forgotten: new Set(),
    runs: new Map(),
    available: () => true,
    async start(job) {
      await called("start", job);
      const runRef = `fake_${Date.now()}_${agent.seconds * 1000}_${agent.outcome}_${randomBytes(4).toString("hex")}`;
      agent.running.add(runRef);
      agent.runs.set(job.requestId, runRef);
      return { runRef };
    },
    async find(requestId) {
      await called("find", requestId);
      const runRef = agent.runs.get(requestId);
      return runRef !== undefined && !agent.forgotten.has(runRef) ? runRef : null;
    },
    async progress(runRef, cursor): Promise<RunProgress> {
      await called("progress", runRef, cursor);
      const [, started, length, outcome] = RUN.exec(runRef) ?? [];
      if (!started) throw new Error("this run is not one of the stand-in's");
      const share = Number(length) === 0 ? 1 : Math.min(1, (Date.now() - Number(started)) / Number(length));
      const done = Math.max(1, Math.floor(share * STEPS.length));
      const progress: RunProgress = {
        state: "running",
        steps: STEPS.slice(Number(cursor ?? 0), done),
        cursor: String(done),
        costUsd: outcome === "over_budget" ? 7 * share : COST * share,
      };
      if (share < 1 || outcome === "never" || outcome === "over_budget") return progress;
      agent.running.delete(runRef);
      if (outcome === "crash") return { ...progress, state: "failed", problem: "The machine it worked on went away." };
      return { ...progress, state: "finished", output: outputOf(outcome as FakeOutcome) };
    },
    async stop(runRef) {
      await called("stop", runRef);
      agent.running.delete(runRef);
    },
    async forget(runRef) {
      await called("forget", runRef);
      agent.forgotten.add(runRef);
    },
  };
  return agent;
}

export const fakeCodeHost = createFakeCodeHost();
export const fakeFixAgent = createFakeFixAgent();
