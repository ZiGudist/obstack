// Turns the jobs in .github/workflows into plans that run in the check box.
//
// The workflow files stay the only definition of every check: nothing here knows
// what a check does. Anything this reader doesn't understand is an error, because
// a step that is quietly skipped looks the same as a step that passed.
import { parse } from "yaml";

export class WorkflowError extends Error {
  name = "WorkflowError";
}

export const WORKSPACE = "/home/runner/work/obstack/obstack";
export const TEMP = "/home/runner/work/_temp";

/** The GitHub variables the box really sets (run-job.mjs). A script that uses another one is refused. */
const PROVIDED = new Set(["GITHUB_SHA", "GITHUB_WORKSPACE", "RUNNER_TEMP"]);

const WORKFLOW_KEYS = ["name", "on", "concurrency", "permissions", "defaults", "env", "jobs"];
const JOB_KEYS = ["name", "runs-on", "timeout-minutes", "if", "defaults", "env", "services", "steps"];
const STEP_KEYS = ["name", "if", "uses", "with", "run", "env", "working-directory"];
const SERVICE_KEYS = ["image", "env", "ports", "options"];

const quote = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`;

function onlyKeys(object, allowed, where) {
  for (const key of Object.keys(object ?? {})) {
    if (!allowed.includes(key)) throw new WorkflowError(`${where}: "${key}" isn't something the local checks understand`);
  }
}

/** Replaces each `${{ … }}` in a text. Only plain names are known; anything else is an error. */
function expand(text, context, where) {
  const out = String(text).replace(/\$\{\{\s*(.*?)\s*\}\}/gs, (_, expression) => {
    if (Object.hasOwn(context, expression)) return context[expression];
    throw new WorkflowError(`${where}: the local checks don't understand the expression \${{ ${expression} }}`);
  });
  if (out.includes("${{")) throw new WorkflowError(`${where}: an expression is never closed`);
  return out;
}

const expandAll = (object, context, where) =>
  Object.fromEntries(Object.entries(object ?? {}).map(([key, value]) => [key, expand(value ?? "", context, `${where}, ${key}`)]));

/** Each `uses:` we know, as a script that does the same with what the box already has. */
const ACTIONS = {
  "actions/checkout": { with: [], script: () => `git log -1 --format='checked out %H'` },

  // The box is built with the versions the workflows ask for; these make sure of it.
  "actions/setup-node": {
    with: ["node-version", "cache"],
    script: (input) => `node --version\n[[ "$(node --version)" == v${input["node-version"]}.* ]]`,
  },
  "actions/setup-python": {
    with: ["python-version", "cache", "cache-dependency-path"],
    script: (input) => `python --version\n[[ "$(python --version)" == "Python ${input["python-version"]}."* ]]`,
  },
  "actions/setup-go": {
    with: ["go-version-file", "cache-dependency-path"],
    script: (input) =>
      `go version\n[[ "$(go version)" == "go version go$(awk '$1 == "go" { print $2 }' ${quote(input["go-version-file"])}) "* ]]`,
  },

  // There is nowhere to upload to. What can fail is a file that was never made.
  "actions/upload-artifact": {
    with: ["name", "path", "if-no-files-found"],
    script(input, where) {
      if (input["if-no-files-found"] !== "error" || /[*?[\]!\n]/.test(input.path)) {
        throw new WorkflowError(`${where}: only one plain path with "if-no-files-found: error" is understood`);
      }
      return `ls -l ${quote(input.path)}`;
    },
  },

  // The version decides which kind and kubectl are used, and the box has those of v1.14.0. The two
  // limits are longer than the action's (one and four minutes), because boxes share a computer: past
  // the first, kind goes on with a cluster that isn't ready, and past the second it gives up.
  "helm/kind-action": {
    version: "v1.14.0",
    with: ["cluster_name"],
    script: (input) => `kind create cluster --name ${quote(input.cluster_name)} --wait 5m --config - <<'END'
kind: Cluster
apiVersion: kind.x-k8s.io/v1alpha4
kubeadmConfigPatches:
  - |
    kind: ClusterConfiguration
    apiServer:
      timeoutForControlPlane: 10m0s
END`,
  },

  // A builder of its own, as on GitHub, so that a later `docker buildx prune` empties this one only.
  "docker/setup-buildx-action": {
    with: [],
    script: () => `docker buildx create --name setup-buildx --driver docker-container --use --bootstrap`,
  },
  "docker/build-push-action": {
    with: ["context", "file", "build-args", "tags", "load", "cache-from", "cache-to"],
    script(input, where) {
      const from = /^type=gha,scope=([\w-]+)$/.exec(input["cache-from"] ?? "");
      const to = /^type=gha,mode=max,scope=([\w-]+)$/.exec(input["cache-to"] ?? "");
      if (input.load !== "true" || !from || !to || from[1] !== to[1]) {
        throw new WorkflowError(`${where}: only "load: true" with one GitHub cache scope is understood`);
      }
      const lines = (text) => String(text ?? "").split("\n").filter(Boolean);
      const args = [
        `--file ${quote(input.file)}`,
        ...lines(input["build-args"]).map((arg) => `--build-arg ${quote(arg)}`),
        ...lines(input.tags).map((tag) => `--tag ${quote(tag)}`),
      ].join(" ");
      // A folder in the cache volume stands in for GitHub's cache. It is written to a new folder and
      // then swapped, because buildx never removes old layers from a folder it exports to.
      return [
        `cache=/cache/buildx/${from[1]}`,
        `from=(); if [ -f "$cache/index.json" ]; then from=(--cache-from "type=local,src=$cache"); fi`,
        `rm -rf "$cache.new"`,
        `docker buildx build --load ${args} "\${from[@]}" --cache-to "type=local,mode=max,dest=$cache.new" ${quote(input.context)}`,
        `rm -rf "$cache"; mv "$cache.new" "$cache"`,
      ].join("\n");
    },
  },
};

function readUses(step, context, where) {
  const [name, version] = step.uses.split("@");
  const action = Object.hasOwn(ACTIONS, name) ? ACTIONS[name] : undefined;
  if (!action) throw new WorkflowError(`${where}: the local checks have nothing to run for "uses: ${step.uses}"`);
  if (action.version && action.version !== version) {
    throw new WorkflowError(`${where}: the box has the tools of ${name}@${action.version}, not ${version}. Update box/Dockerfile and workflow.mjs together`);
  }
  onlyKeys(step.with, action.with, `${where}, with`);
  return action.script(expandAll(step.with, context, where), where);
}

function readRun(step, context, where) {
  const script = expand(step.run, context, where);
  for (const [name] of script.matchAll(/\b(?:GITHUB|RUNNER|ACTIONS)_[A-Z_]+\b/g)) {
    if (!PROVIDED.has(name)) throw new WorkflowError(`${where}: the box doesn't set ${name}`);
  }
  return script;
}

function readStep(step, index, defaults, context, jobWhere) {
  // A step without a name is called after its first line that does something.
  const firstLine = String(step.run).split("\n").find((line) => !/^\s*(#|set |$)/.test(line));
  const name = step.name ?? step.uses ?? `Run ${firstLine}`;
  const where = `${jobWhere}, step ${index + 1} (${name})`;
  onlyKeys(step, STEP_KEYS, where);
  if (!step.run === !step.uses) throw new WorkflowError(`${where}: a step needs either "run" or "uses"`);

  const condition = String(step.if ?? "success()").replace(/^\$\{\{\s*(.*?)\s*\}\}$/, "$1");
  if (!["success()", "always()", "failure()"].includes(condition)) {
    throw new WorkflowError(`${where}: the local checks don't understand "if: ${step.if}"`);
  }

  const env = expandAll(step.env, context, `${where}, env`);
  const stepContext = { ...context, ...Object.fromEntries(Object.entries(env).map(([key, value]) => [`env.${key}`, value])) };
  return {
    name: expand(name, stepContext, where),
    if: condition,
    script: step.uses ? readUses(step, stepContext, where) : readRun(step, stepContext, where),
    cwd: step.uses ? "." : expand(step["working-directory"] ?? defaults ?? ".", stepContext, where),
    env,
  };
}

function readService(id, service, context, jobWhere) {
  const where = `${jobWhere}, service ${id}`;
  onlyKeys(service, SERVICE_KEYS, where);
  return {
    id,
    image: expand(service.image, context, where),
    env: expandAll(service.env, context, where),
    ports: (service.ports ?? []).map((port) => expand(port, context, where)),
    options: expand(service.options ?? "", context, where),
  };
}

/** Whether a job runs for a pull request. The only job condition in use compares the event's name. */
function runsOnPullRequest(job, where) {
  if (job.if === undefined) return true;
  const match = /^github\.event_name == '(\w+)'$/.exec(job.if);
  if (!match) throw new WorkflowError(`${where}: the local checks don't understand "if: ${job.if}"`);
  return match[1] === "pull_request";
}

/**
 * Every job of one workflow file that runs for a pull request, as a plan for run-job.mjs.
 *
 * Path filters are left out on purpose: running a check that wasn't needed costs time, and
 * leaving one out costs a bug.
 */
export function readWorkflow(file, text, { sha }) {
  const workflow = parse(text);
  const triggers = typeof workflow.on === "string" ? [workflow.on] : Array.isArray(workflow.on) ? workflow.on : Object.keys(workflow.on ?? {});
  if (!triggers.includes("pull_request")) return [];
  onlyKeys(workflow, WORKFLOW_KEYS, file);

  const plans = [];
  for (const [id, job] of Object.entries(workflow.jobs)) {
    const where = `${file}, job ${id}`;
    if (!runsOnPullRequest(job, where)) continue;
    onlyKeys(job, JOB_KEYS, where);
    if (job["runs-on"] !== "ubuntu-latest") throw new WorkflowError(`${where}: the box stands in for ubuntu-latest, not ${job["runs-on"]}`);

    const context = { "github.sha": sha, "github.workspace": WORKSPACE, "runner.temp": TEMP };
    // The inputs of a run started by hand. A pull request has none, so they are empty.
    for (const input of Object.keys(workflow.on.workflow_dispatch?.inputs ?? {})) context[`inputs.${input}`] = "";
    const env = expandAll({ ...workflow.env, ...job.env }, context, `${where}, env`);
    for (const [key, value] of Object.entries(env)) context[`env.${key}`] = value;

    for (const defaults of [workflow.defaults, job.defaults]) {
      onlyKeys(defaults, ["run"], `${where}, defaults`);
      onlyKeys(defaults?.run, ["working-directory"], `${where}, defaults`);
    }
    const directory = job.defaults?.run?.["working-directory"] ?? workflow.defaults?.run?.["working-directory"];

    plans.push({
      name: job.name ?? id,
      file,
      sha,
      ci: true,
      timeoutMinutes: job["timeout-minutes"] ?? 360,
      env,
      services: Object.entries(job.services ?? {}).map(([service, value]) => readService(service, value, context, where)),
      steps: job.steps.map((step, index) => readStep(step, index, directory, context, where)),
      versions: Object.fromEntries(
        job.steps.flatMap((step) => {
          const action = step.uses?.split("@")[0];
          if (action === "actions/setup-node") return [["node", String(step.with["node-version"])]];
          if (action === "actions/setup-python") return [["python", String(step.with["python-version"])]];
          if (action === "actions/setup-go") return [["goFile", step.with["go-version-file"]]];
          return [];
        }),
      ),
    });
  }
  return plans;
}

/** The one version of each tool that all plans ask for. The box holds one of each. */
export function toolVersions(plans) {
  const versions = {};
  for (const tool of ["node", "python", "goFile"]) {
    const asked = new Set(plans.map((plan) => plan.versions[tool]).filter(Boolean));
    if (asked.size !== 1) {
      throw new WorkflowError(`the workflows ask for ${asked.size} versions of ${tool} (${[...asked].join(", ")}), and the box holds exactly one`);
    }
    versions[tool] = [...asked][0];
  }
  return versions;
}

/** A step of a plan by its name, for the quick set. A renamed step is an error, not a missing check. */
export function stepNamed(plans, planName, stepName) {
  const step = plans.find((plan) => plan.name === planName)?.steps.find((candidate) => candidate.name === stepName);
  if (!step) throw new WorkflowError(`the quick set uses the step "${stepName}" of ${planName}, which isn't in the workflows any more`);
  return step;
}
