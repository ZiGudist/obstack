import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readWorkflow, stepNamed, toolVersions, WorkflowError } from "./workflow.mjs";

const sha = "0123456789abcdef0123456789abcdef01234567";
const read = (text) => readWorkflow("test.yml", text, { sha });

/** A workflow with one job. `step` is the YAML of its only step, `job` more YAML at the job's level. */
const workflow = (step, job = "") => `
on: { pull_request: { branches: [master] } }
jobs:
  probe:
    runs-on: ubuntu-latest
${job.replace(/^/gm, "    ")}
    steps:
      - ${step.replaceAll("\n", "\n        ")}
`;
const refuses = (text, message) => assert.throws(() => read(text), (error) => error instanceof WorkflowError && message.test(error.message));

const folder = join(dirname(fileURLToPath(import.meta.url)), "../../.github/workflows");
const real = readdirSync(folder).flatMap((file) => readWorkflow(file, readFileSync(join(folder, file), "utf8"), { sha }));

test("every workflow in the repository can be read, and publishing isn't one of the checks", () => {
  assert.ok(real.length > 0);
  assert.ok(!real.some((plan) => plan.name === "publish"));
  for (const plan of real) {
    assert.ok(plan.steps.length > 1, `${plan.name} has steps`);
    assert.doesNotMatch(JSON.stringify(plan), /\$\{\{/, `${plan.name} has no expression left in it`);
  }
  const versions = toolVersions(real);
  assert.match(versions.node, /^\d+$/);
  assert.match(versions.python, /^3\.\d+$/);
  // The parts of `go` and `web` that the quick set borrows.
  for (const [plan, step] of [["web", "Run npm ci"], ["go", "gofmt"], ["go", "go vet"], ["sdk-py", 'Unit suite (CONTRIBUTING.md "The Python SDK")']]) assert.ok(stepNamed(real, plan, step));
});

test("a run step keeps its script, its folder and its environment", () => {
  const [plan] = read(`
on: pull_request
env: { FROM_WORKFLOW: a }
defaults: { run: { working-directory: services } }
jobs:
  probe:
    runs-on: ubuntu-latest
    timeout-minutes: 7
    env: { TAG: "app:\${{ github.sha }}" }
    services:
      db:
        image: postgres:17
        env: { POSTGRES_DB: x }
        ports: ["5432:5432"]
        options: --health-cmd "pg_isready -U x"
    steps:
      - run: |
          echo one
          echo two
      - name: Somewhere else
        if: always()
        working-directory: \${{ github.workspace }}
        env: { OUT: "\${{ runner.temp }}/out" }
        run: echo "\${{ env.TAG }}"
`);
  assert.equal(plan.timeoutMinutes, 7);
  assert.deepEqual(plan.env, { FROM_WORKFLOW: "a", TAG: `app:${sha}` });
  assert.deepEqual(plan.services, [{ id: "db", image: "postgres:17", env: { POSTGRES_DB: "x" }, ports: ["5432:5432"], options: '--health-cmd "pg_isready -U x"' }]);
  assert.deepEqual(plan.steps, [
    { name: "Run echo one", if: "success()", script: "echo one\necho two\n", cwd: "services", env: {} },
    { name: "Somewhere else", if: "always()", script: `echo "app:${sha}"`, cwd: "/home/runner/work/obstack/obstack", env: { OUT: "/home/runner/work/_temp/out" } },
  ]);
});

test("the input of a run started by hand is empty, and one that isn't declared is refused", () => {
  const withInput = (name) => `
on:
  pull_request:
  workflow_dispatch: { inputs: { red: { default: "" } } }
jobs:
  probe:
    runs-on: ubuntu-latest
    steps: [{ run: "true", env: { RED: "\${{ inputs.${name} }}" } }]
`;
  assert.equal(read(withInput("red"))[0].steps[0].env.RED, "");
  refuses(withInput("blue"), /inputs\.blue/);
});

test("an unknown action is refused, by name", () => {
  refuses(workflow("uses: someone/new-action@v1"), /someone\/new-action@v1/);
  refuses(workflow("uses: toString@v1"), /toString/);
});

test("a known action with an input or a version we don't handle is refused", () => {
  refuses(workflow("uses: actions/checkout@v7\nwith: { submodules: true }"), /submodules/);
  refuses(workflow("uses: helm/kind-action@v1.15.0\nwith: { cluster_name: x }"), /v1\.14\.0/);
  refuses(workflow("uses: docker/build-push-action@v7\nwith: { context: ., file: Dockerfile, tags: x, load: true, cache-from: type=registry }"), /cache scope/);
});

test("an unknown expression is refused, wherever it is", () => {
  refuses(workflow('run: echo "${{ secrets.TOKEN }}"'), /secrets\.TOKEN/);
  refuses(workflow('run: "true"\nenv: { A: "${{ github.actor }}" }'), /github\.actor/);
  refuses(workflow('run: "true"\nworking-directory: ${{ matrix.folder }}'), /matrix\.folder/);
  refuses(workflow('run: echo "${{ env.MISSING }}"'), /env\.MISSING/);
  refuses(workflow('run: "true"', 'env: { A: "${{ hashFiles(\'x\') }}" }'), /hashFiles/);
  refuses(workflow('run: echo "${{ github.sha"'), /never closed/);
});

test("an unknown condition is refused, on a step and on a job", () => {
  refuses(workflow('run: "true"\nif: github.actor == \'x\''), /github\.actor/);
  refuses(workflow('run: "true"', "if: github.ref == 'x'"), /github\.ref/);
});

test("a key that would change what runs is refused", () => {
  refuses(workflow('run: "true"\ncontinue-on-error: true'), /continue-on-error/);
  refuses(workflow('run: "true"\nshell: python'), /shell/);
  refuses(workflow('run: "true"', "strategy: { matrix: { node: [22, 24] } }"), /strategy/);
  refuses(workflow('run: "true"').replace("ubuntu-latest", "macos-latest"), /macos-latest/);
});

test("a script that needs a GitHub variable the box doesn't set is refused", () => {
  refuses(workflow('run: echo "A=1" >> "$GITHUB_ENV"'), /GITHUB_ENV/);
  assert.equal(read(workflow('run: echo "$GITHUB_SHA"')).length, 1);
});

test("two versions of one tool are refused, because the box holds one", () => {
  const node = (version) => read(workflow(`uses: actions/setup-node@v7\nwith: { node-version: "${version}" }`))[0];
  assert.throws(() => toolVersions([node(22), node(24)]), /2 versions of node/);
});

test("the scripts that stand in for actions are valid bash", () => {
  for (const step of real.flatMap((plan) => plan.steps)) {
    const { status, stderr } = spawnSync("bash", ["-n"], { input: step.script, encoding: "utf8" });
    assert.equal(status, 0, `${step.name}: ${stderr}`);
  }
});
