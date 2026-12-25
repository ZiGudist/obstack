#!/usr/bin/env node
// Runs the checks in .github/workflows on your own computer. CONTRIBUTING.md says how to use it.
//
// Each check gets a box: a throwaway Linux container with the tools of a GitHub runner and, when
// the check needs one, a Docker daemon of its own. So checks can't meet each other's ports and
// container names, or yours, and nothing they start is left behind.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { duration, takeTurn } from "./turn.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));

/** On every container, volume and image made here. Cleaning up goes by this label and nothing else. */
const LABEL = "dev.obstack.checks";
const PREFIX = "obstack-checks";
const BUILDER = `${PREFIX}-build`;
const BUILDER_IMAGE = "moby/buildkit:buildx-stable-1";

/**
 * What each check needs, longest first, which is also the order they start in.
 *
 * `store` is the volume with the check's Docker images. Checks that share one run one after the
 * other, because two Docker daemons can't share a store; a store for each check would hold the
 * same images ten times. `memory` is the box's limit in GB: what the check was seen to use at
 * its peak, and about half as much again.
 */
const NEEDS = {
  stack: { store: "2", memory: 3.5 },
  e2e: { store: "1", memory: 3.5 },
  "sdk-e2e": { store: "3", memory: 2 },
  images: { store: "2", memory: 3 },
  web: { store: "1", memory: 4 },
  kind: { store: "3", memory: 2 },
  go: { store: "1", memory: 4 },
  "sdk-py-quick": { memory: 1 },
  "web-quick": { memory: 3 },
  "go-quick": { memory: 2 },
  lint: { memory: 2 },
  "sdk-js": { memory: 2 },
  "sdk-py": { memory: 1 },
};
/** For a workflow that was added without a line above. */
const DEFAULT_NEEDS = { store: "1", memory: 4 };
/**
 * How many processors a box sees; a GitHub runner has four. Builds and tests start one worker for
 * each processor, so without this the memory a check needs would grow with the computer.
 */
const BOX_CPUS = 6;

const needs = (plan) => NEEDS[plan.name] ?? DEFAULT_NEEDS;

class UserError extends Error {}

// --- Small helpers

// Git tells a hook where the repository is through GIT_* variables, which would send the
// commands below to the wrong place.
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));

function call(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", maxBuffer: 1 << 28, ...options });
  if (result.error?.code === "ENOENT") throw new UserError(`${command} isn't installed, or isn't on your PATH.`);
  if (result.status !== 0 && !options.mayFail) {
    throw new UserError(`${command} ${args[0]} failed:\n${(result.stderr || result.error?.message || "").trim()}`);
  }
  return result.status === 0 ? result.stdout.trimEnd() : "";
}
const git = (...args) => call("git", args, { env: gitEnv });
const docker = (...args) => call("docker", args);
const dockerMayFail = (...args) => call("docker", args, { mayFail: true });
const lines = (text) => text.split("\n").filter(Boolean);

/** Starts a slow command outside the terminal's group, so that Ctrl-C reaches only this script. */
function start(command, args, log, stdin = "ignore") {
  const child = spawn(command, args, { stdio: [stdin, "pipe", "pipe"], detached: true });
  child.stdout.pipe(log, { end: false });
  child.stderr.pipe(log, { end: false });
  const finished = new Promise((done) => {
    child.on("error", () => done(1));
    child.on("close", (code) => done(code ?? 1));
  });
  return { child, finished };
}

// --- Stopping

const undo = new Set();
let stopping = false;
/** Keeps a run where it is while stop() cleans up and ends this process. */
const waitForExit = () => new Promise(() => {});

async function stop(code) {
  if (stopping) return;
  stopping = true;
  console.log("\nStopping and cleaning up…");
  await Promise.all([...undo].map((action) => action()));
  process.exit(code);
}
process.on("SIGINT", () => stop(130));
process.on("SIGTERM", () => stop(143));
process.on("SIGHUP", () => stop(129));

/** Does something while no other run of the checks is going on, in this folder or any other. */
async function inTurn(action) {
  const giveAway = await takeTurn({ what: `check.mjs ${process.argv.slice(2).join(" ")}`, folder: git("rev-parse", "--show-toplevel") });
  const result = await action();
  // Not after an error: then the clean-up comes first, and the end of this process gives the turn away.
  await giveAway();
  return result;
}

/** Boxes whose own run is gone, for example because the terminal was closed. */
function removeForgottenBoxes() {
  for (const line of lines(docker("ps", "-a", "--filter", `label=${LABEL}`, "--format", `{{.ID}} {{.Label "${LABEL}"}}`))) {
    const [id, pid] = line.split(" ");
    try {
      process.kill(Number(pid), 0);
    } catch (error) {
      if (error.code === "ESRCH") dockerMayFail("rm", "-fv", id);
    }
  }
}

// --- What to check

async function readCommit(rev) {
  let workflows;
  try {
    workflows = await import("./workflow.mjs");
  } catch (error) {
    if (error.code === "ERR_MODULE_NOT_FOUND") throw new UserError("The checks need the `yaml` package. Run `npm install` first.");
    throw error;
  }
  const { readWorkflow, stepNamed, toolVersions } = workflows;

  const sha = call("git", ["rev-parse", "--verify", "--quiet", `${rev}^{commit}`], { env: gitEnv, mayFail: true });
  if (!sha) throw new UserError(`There is no commit called ${rev}.`);
  const files = lines(git("ls-tree", "--name-only", sha, ".github/workflows/")).filter((file) => /\.ya?ml$/.test(file));
  const plans = files.flatMap((file) => readWorkflow(file, git("show", `${sha}:${file}`), { sha }));

  const { node, python, goFile } = toolVersions(plans);
  const go = /^go (\S+)$/m.exec(git("show", `${sha}:${goFile}`))?.[1];
  if (!go) throw new UserError(`${goFile} doesn't say which Go version to use.`);

  // What needs no database and no Docker. `lint` and `sdk-js` are whole. The others keep the parts
  // that can run without, and there the tests that need a database skip themselves.
  const plan = (name) => {
    const found = plans.find((candidate) => candidate.name === name);
    if (!found) throw new UserError(`The quick set uses the check ${name}, which isn't in the workflows any more.`);
    return found;
  };
  const step = (name, script, cwd = ".") => ({ name, if: "success()", script, cwd, env: {} });
  const quick = () => [
    {
      ...plan("web"),
      name: "web-quick",
      ci: false,
      services: [],
      steps: [
        stepNamed(plans, "web", "Run npm ci"),
        step("Tests of the local checks", "node --test scripts/checks/*.test.mjs"),
        step("Type check", "npm run typecheck"),
        step("Web tests that need no database", "npm test"),
      ],
    },
    {
      ...plan("go"),
      name: "go-quick",
      ci: false,
      services: [],
      steps: [stepNamed(plans, "go", "gofmt"), stepNamed(plans, "go", "go vet"), step("Go tests that need no database", "go test ./...", "services/ingest")],
    },
    plan("lint"),
    plan("sdk-js"),
    { ...plan("sdk-py"), name: "sdk-py-quick", steps: [stepNamed(plans, "sdk-py", 'Unit suite (CONTRIBUTING.md "The Python SDK")')] },
  ];

  return { sha, subject: git("log", "-1", "--format=%s", sha), plans, quick, versions: { go, node, python } };
}

// --- The box

/** Builds the box's image, unless this exact one is there already. */
async function buildBox(versions, logs) {
  const dockerfile = readFileSync(join(HERE, "box/Dockerfile"));
  const args = [`GO_VERSION=${versions.go}`, `NODE_VERSION=${versions.node}`, `PYTHON_VERSION=${versions.python}`];
  const tag = createHash("sha256").update(dockerfile).update(args.join()).digest("hex").slice(0, 12);
  const image = `${PREFIX}-box:${tag}`;
  if (dockerMayFail("image", "inspect", "--format", "ok", image)) return image;

  const logPath = join(logs, "box.log");
  console.log(`Building the box the checks run in. It takes about 4 minutes, and is kept for next time. Log: ${relative(process.cwd(), logPath)}`);
  const log = createWriteStream(logPath);

  // A builder of its own: your Docker's build cache can't be emptied in part, so anything
  // left there could never be cleaned up.
  const hadBuilderImage = dockerMayFail("image", "inspect", "--format", "ok", BUILDER_IMAGE);
  dockerMayFail("buildx", "rm", BUILDER);
  docker("buildx", "create", "--name", BUILDER, "--driver", "docker-container");
  const build = start(
    "docker",
    ["buildx", "build", "--builder", BUILDER, "--load", "--progress", "plain", "--label", `${LABEL}=box`, "--tag", image,
      ...args.flatMap((arg) => ["--build-arg", arg]), "--file", join(HERE, "box/Dockerfile"), join(HERE, "box")],
    log,
  );
  const removeBuilder = async () => {
    build.child.kill("SIGTERM");
    await build.finished;
    dockerMayFail("buildx", "rm", BUILDER);
    if (!hadBuilderImage) dockerMayFail("image", "rm", BUILDER_IMAGE);
  };
  undo.add(removeBuilder);
  const code = await build.finished;
  if (stopping) await waitForExit();
  undo.delete(removeBuilder);
  await removeBuilder();
  if (code !== 0) throw new UserError(`The box couldn't be built. See ${logPath}`);

  for (const old of lines(docker("image", "ls", "--filter", `label=${LABEL}`, "--format", "{{.Repository}}:{{.Tag}}"))) {
    if (old !== image) dockerMayFail("image", "rm", old);
  }
  return image;
}

/** What every box gets: the commit as a small repository of its own, and the scripts that run it. */
function prepareInput(input, sha) {
  const repository = git("rev-parse", "--path-format=absolute", "--git-common-dir");
  git("init", "--quiet", "--bare", join(input, "repo.git"));
  // A real commit, not only its files: some checks ask git what is tracked or changed.
  git("-C", join(input, "repo.git"), "fetch", "--quiet", "--no-tags", "--depth", "1",
    "--upload-pack", "git -c uploadpack.allowAnySHA1InWant=true upload-pack", `file://${repository}`, `${sha}:refs/heads/checked`);
  for (const file of ["start.sh", "run-job.mjs", "daemon.json"]) copyFileSync(join(HERE, "box", file), join(input, file));
}

async function runBox(plan, { image, input, logs, paths, cpus }) {
  const { store, memory } = needs(plan);
  const box = `${PREFIX}-${process.pid}-${plan.name}`;
  const logPath = join(logs, `${plan.name}.log`);
  const log = createWriteStream(logPath);
  const started = Date.now();

  const removeBox = async () => {
    dockerMayFail("rm", "-fv", box);
    // Removing a big box takes a few seconds, and it is only gone when Docker no longer knows it.
    for (let tries = 0; tries < 60 && dockerMayFail("inspect", "--format", "ok", box); tries++) await sleep(500);
  };
  let finished;
  const stopBox = async () => {
    // Asked first, so that the Docker inside can close its store properly. Asked again as long as
    // `docker run` goes on, because the box may not exist yet.
    let running = finished !== undefined;
    finished?.then(() => (running = false));
    while (running) {
      await start("docker", ["stop", "-t", "15", box], log).finished;
      await sleep(200);
    }
    await removeBox();
  };
  undo.add(stopBox);
  try {
    // The box unpacks its input from stdin. `docker cp` into it before it starts would be simpler,
    // but then Docker may mount the box's disk twice for a moment. The kernel warns that this has
    // undefined results, and a few boxes failed with "permission denied" on a folder they owned.
    const folder = join(input, plan.name);
    mkdirSync(folder);
    writeFileSync(join(folder, "plan.json"), JSON.stringify({ ...plan, paths }));
    const archive = join(folder, "input.tar");
    call("tar", ["--no-xattrs", "-cf", archive, "-C", input, "repo.git", "start.sh", "run-job.mjs", "daemon.json", "-C", folder, "plan.json"], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    const stdin = openSync(archive, "r");
    finished = start("docker", ["run", "--rm", "--interactive", "--name", box, "--label", `${LABEL}=${process.pid}`,
      // Your other containers come first when the processor is busy, and the box can't take their memory.
      "--cpu-shares", "256", "--cpuset-cpus", cpus, "--memory", `${memory}g`, "--memory-swap", `${memory}g`,
      "--volume", `${PREFIX}-cache:/cache`,
      // A Docker daemon in a container needs a privileged one. The checks without Docker do without.
      ...(store ? ["--privileged", "--volume", `${PREFIX}-store-${store}:/var/lib/docker`, "--env", "CHECKS_DOCKER=1"] : []),
      image], log, stdin).finished;
    closeSync(stdin);
    const code = await finished;
    await new Promise((done) => log.end(done));
    const last = lines(readFileSync(logPath, "utf8")).findLast((line) => line.startsWith("@@checks "));
    const result = last ? JSON.parse(last.slice("@@checks ".length)) : { passed: false, failedAt: "the box stopped before the check was done" };
    return { ...result, passed: result.passed && code === 0, logPath, ms: Date.now() - started };
  } catch (error) {
    return { passed: false, failedAt: error.message, logPath, ms: Date.now() - started };
  } finally {
    if (!stopping) {
      await removeBox();
      undo.delete(stopBox);
    }
  }
}

// --- A run

function memoryLimit(option, total) {
  if (option === undefined) return total * 0.8;
  const limit = Number(option);
  if (!(limit >= 1)) throw new UserError(`--memory needs a number of GB, not "${option}".`);
  return limit;
}

async function runChecks(plans, { sha, subject, versions, memory }) {
  const root = git("rev-parse", "--show-toplevel");
  const logs = join(root, ".checks");
  mkdirSync(logs, { recursive: true });
  const [cpuCount, memoryBytes] = docker("info", "--format", "{{.NCPU}} {{.MemTotal}}").split(" ").map(Number);
  const limit = memoryLimit(memory, memoryBytes / 2 ** 30);
  removeForgottenBoxes();

  const order = Object.keys(NEEDS);
  const rank = (plan) => (order.includes(plan.name) ? order.indexOf(plan.name) : 0);
  const waiting = [...plans].sort((a, b) => rank(a) - rank(b));
  const names = waiting.map((plan) => plan.name);
  const width = Math.max(...names.map((name) => name.length), "check".length) + 2;

  console.log(`Checking a clean copy of ${sha.slice(0, 7)} (${subject})`);
  const changed = sha === git("rev-parse", "HEAD") ? lines(git("status", "--porcelain")).length : 0;
  if (changed) console.log(`Note: ${changed} uncommitted ${changed === 1 ? "change is" : "changes are"} NOT in it. Commit first to check them.`);

  const { WORKSPACE, TEMP } = await import("./workflow.mjs");
  const image = await buildBox(versions, logs);
  const input = mkdtempSync(join(tmpdir(), `${PREFIX}-`));
  const removeInput = () => rmSync(input, { recursive: true, force: true });
  undo.add(removeInput);
  prepareInput(input, sha);
  for (const volume of ["cache", ...new Set(waiting.map((plan) => needs(plan).store).filter(Boolean).map((store) => `store-${store}`))]) {
    docker("volume", "create", "--label", `${LABEL}=cache`, `${PREFIX}-${volume}`);
  }

  // Start everything that fits: its store is free, and the boxes together stay under the limit.
  const began = Date.now();
  const results = new Map();
  let nextCpu = 0;
  const takeCpus = () => {
    const taken = Array.from({ length: Math.min(BOX_CPUS, cpuCount) }, (_, index) => (nextCpu + index) % cpuCount);
    nextCpu = (nextCpu + BOX_CPUS) % cpuCount;
    return taken.join();
  };
  const running = new Map();
  while ((waiting.length || running.size) && !stopping) {
    const busy = [...running.keys()].map(needs);
    const used = busy.reduce((sum, other) => sum + other.memory, 0);
    const next = waiting.findIndex((plan) => {
      const { store, memory: need } = needs(plan);
      const storeFree = !store || !busy.some((other) => other.store === store);
      return storeFree && (used + need <= limit || running.size === 0);
    });
    if (next >= 0) {
      const [plan] = waiting.splice(next, 1);
      console.log(`  ${plan.name.padEnd(width)}started`);
      running.set(plan, runBox(plan, { image, input, logs, paths: { WORKSPACE, TEMP }, cpus: takeCpus() }).then((result) => ({ plan, result })));
      continue;
    }
    const { plan, result } = await Promise.race(running.values());
    running.delete(plan);
    results.set(plan.name, result);
    if (!stopping) console.log(`  ${plan.name.padEnd(width)}${result.passed ? "passed" : "FAILED"} after ${duration(result.ms)}`);
  }
  if (stopping) await waitForExit();
  removeInput();
  undo.delete(removeInput);

  console.log(`\n${"check".padEnd(width)}result   time      log`);
  for (const plan of plans) {
    const { passed, failedAt, ms, logPath } = results.get(plan.name);
    console.log(`${plan.name.padEnd(width)}${passed ? "passed" : "FAILED"}   ${duration(ms).padEnd(8)}  ${relative(process.cwd(), logPath)}${passed ? "" : `  at: ${failedAt}`}`);
  }
  const failed = [...results.values()].filter((result) => !result.passed).length;
  console.log(`\n${failed ? `${failed} of ${results.size} failed` : `All ${results.size} passed`} in ${duration(Date.now() - began)} on ${sha.slice(0, 7)}.`);
  return failed === 0;
}

// --- Commands

async function run(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { rev: { type: "string", default: "HEAD" }, memory: { type: "string" } },
  });
  const commit = await readCommit(values.rev);
  const unknown = positionals.filter((name) => !commit.plans.some((plan) => plan.name === name));
  if (unknown.length) throw new UserError(`There is no check called ${unknown.join(", ")}. The checks are ${commit.plans.map((plan) => plan.name).join(", ")}.`);
  const plans = positionals.length ? commit.plans.filter((plan) => positionals.includes(plan.name)) : commit.plans;
  return inTurn(() => runChecks(plans, { ...commit, memory: values.memory }));
}

async function quick(args) {
  const { values } = parseArgs({ args, options: { rev: { type: "string", default: "HEAD" }, memory: { type: "string" } } });
  const commit = await readCommit(values.rev);
  const passed = await inTurn(() => runChecks(commit.quick(), { ...commit, memory: values.memory }));
  if (passed) console.log("Tests that need a database were skipped. `npm run check` runs everything.");
  return passed;
}

/** What git calls before a push: one line per branch on stdin, with the commit it wants to send. */
async function prePush() {
  const commits = lines(readFileSync(0, "utf8")).map((line) => line.split(" ")[1]).filter((sha) => !/^0+$/.test(sha));
  for (const sha of new Set(commits)) {
    if (!(await quick(["--rev", sha]))) {
      console.log("Nothing was pushed. Fix it, or push without this check: git push --no-verify");
      return false;
    }
  }
  return true;
}

const HOOK = `#!/bin/sh
# Installed by \`npm run check:hook\`, and removed by \`npm run check:hook -- --off\`.
script="$(git rev-parse --show-toplevel)/scripts/checks/check.mjs"
if [ ! -f "$script" ]; then
  echo "pre-push: this branch has no scripts/checks, so nothing was checked" >&2
  exit 0
fi
exec node "$script" pre-push
`;

function hook(args) {
  const { values } = parseArgs({ args, options: { off: { type: "boolean" } } });
  const path = git("rev-parse", "--path-format=absolute", "--git-path", "hooks/pre-push");
  const present = existsSync(path);
  const ours = present && readFileSync(path, "utf8") === HOOK;
  if (values.off) {
    if (present && !ours) throw new UserError(`${path} isn't the hook from this command, so it was left alone.`);
    rmSync(path, { force: true });
    return console.log(present ? "The hook is off." : "The hook was already off.");
  }
  if (present && !ours) throw new UserError(`You already have a pre-push hook: ${path}\nTo use both, add this line to it: exec node scripts/checks/check.mjs pre-push`);
  if (call("git", ["config", "core.hooksPath"], { env: gitEnv, mayFail: true })) {
    throw new UserError(`Your git uses its own hooks folder (core.hooksPath), so nothing was changed.\nTo use the quick set there, add this line to its pre-push hook: exec node scripts/checks/check.mjs pre-push`);
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, HOOK, { mode: 0o755 });
  console.log("The quick set now runs before every push from this clone. Skip it once with `git push --no-verify`, or turn it off with `npm run check:hook -- --off`.");
}

function clean() {
  const boxes = lines(docker("ps", "-aq", "--filter", `label=${LABEL}`));
  if (boxes.length) docker("rm", "-fv", ...boxes);
  dockerMayFail("buildx", "rm", BUILDER);
  const volumes = lines(docker("volume", "ls", "-q", "--filter", `label=${LABEL}`));
  if (volumes.length) docker("volume", "rm", ...volumes);
  const images = lines(docker("image", "ls", "-q", "--filter", `label=${LABEL}`));
  if (images.length) docker("image", "rm", "-f", ...new Set(images));
  rmSync(join(git("rev-parse", "--show-toplevel"), ".checks"), { recursive: true, force: true });
  console.log(`Removed ${boxes.length} boxes, ${volumes.length} volumes, ${images.length} images and the logs.`);
}

const commands = { run, quick, clean: () => inTurn(clean), hook, "pre-push": prePush };
const [command, ...args] = process.argv.slice(2);
try {
  if (!commands[command]) throw new UserError(`Use one of: ${Object.keys(commands).join(", ")}. CONTRIBUTING.md explains them.`);
  if (!["hook"].includes(command) && !dockerMayFail("info", "--format", "ok")) throw new UserError("Docker isn't running. The checks need it.");
  const passed = await commands[command](args);
  process.exit(passed === false ? 1 : 0);
} catch (error) {
  // Ctrl-C also ends the command that was running, and that isn't an error to report.
  await sleep(50);
  if (stopping) await waitForExit();
  if (!(error instanceof UserError) && error.name !== "WorkflowError" && !error.code?.startsWith("ERR_PARSE_ARGS")) throw error;
  console.error(error.message);
  for (const action of undo) await action();
  process.exit(1);
}
