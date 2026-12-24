// Runs one check inside the box, as the user `runner`: checks out the commit, starts the
// services, then runs the steps the way a GitHub runner does. plan.json comes from workflow.mjs.
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const plan = JSON.parse(readFileSync("/checks/plan.json", "utf8"));
const { WORKSPACE, TEMP } = plan.paths;

const baseEnv = {
  HOME: "/home/runner",
  USER: "runner",
  LANG: "C.UTF-8",
  PATH: process.env.PATH,
  GITHUB_WORKSPACE: WORKSPACE,
  GITHUB_SHA: plan.sha,
  RUNNER_TEMP: TEMP,
  npm_config_cache: "/cache/npm",
  npm_config_update_notifier: "false",
  PIP_CACHE_DIR: "/cache/pip",
  GOCACHE: "/cache/go-build",
  GOMODCACHE: "/cache/go-mod",
  // Tests that need a build or a database fail under CI instead of skipping.
  ...(plan.ci ? { CI: "true" } : {}),
  ...plan.env,
};

const deadline = Date.now() + plan.timeoutMinutes * 60_000;
/** What the steps for a failed check may still take once the check itself is out of time. */
const CLEAN_UP_MS = 5 * 60_000;

/** Runs a script with GitHub's default shell, `bash -e`, and stops it with everything it started when time is up. */
function run(name, script, { cwd = WORKSPACE, env = {}, limitMs }) {
  return new Promise((done) => {
    const file = `${TEMP}/step.sh`;
    writeFileSync(file, script);
    const started = Date.now();
    const child = spawn("bash", ["-e", file], { cwd, env: { ...baseEnv, ...env }, stdio: ["ignore", "inherit", "inherit"], detached: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      process.kill(-child.pid, "SIGKILL");
    }, Math.max(limitMs, 0));
    child.on("error", (error) => {
      clearTimeout(timer);
      console.log(`${name}: ${error.message}`);
      done(false);
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      const seconds = Math.round((Date.now() - started) / 1000);
      const how = timedOut ? `out of time: the check may take ${plan.timeoutMinutes} minutes` : code === 0 ? "ok" : `failed with ${signal ?? `exit code ${code}`}`;
      console.log(`--- ${how} (${seconds}s)`);
      done(code === 0);
    });
  });
}

/** Says so when the box ran out of memory. From inside, that is only a process that got killed. */
function outOfMemory() {
  try {
    return Number(/^oom_kill (\d+)$/m.exec(readFileSync("/sys/fs/cgroup/memory.events", "utf8"))?.[1]) > 0;
  } catch {
    return false;
  }
}

const quote = (value) => `'${value.replaceAll("'", `'\\''`)}'`;

/** A service container, as the runner starts it: before the steps, and healthy before the first one. */
function serviceScript({ id, image, env, ports, options }) {
  const flags = [...Object.entries(env).map(([key, value]) => `-e ${quote(`${key}=${value}`)}`), ...ports.map((port) => `-p ${quote(port)}`)].join(" ");
  return `docker run -d --name ${id} ${flags} ${options} ${quote(image)}
for _ in $(seq 60); do
  health=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}healthy{{end}}' ${id})
  [ "$health" = healthy ] && exit 0
  sleep 2
done
docker logs ${id}
echo "the service ${id} never became healthy"
exit 1`;
}

mkdirSync(WORKSPACE, { recursive: true });
mkdirSync(TEMP, { recursive: true });

const clone = spawnSync(
  "bash",
  ["-ec", `git clone -q --no-checkout file:///checks/repo.git "$1" && cd "$1" && git -c advice.detachedHead=false checkout -q --detach "$2"`, "clone", WORKSPACE, plan.sha],
  { env: baseEnv, stdio: "inherit" },
);

let failedAt = clone.status === 0 ? null : "Checkout";
const steps = [
  ...plan.services.map((service) => ({ name: `Start the service ${service.id}`, if: "success()", script: serviceScript(service), cwd: ".", env: {} })),
  ...plan.steps,
];
for (const [index, step] of steps.entries()) {
  const wanted = step.if === "always()" || (step.if === "failure()" ? failedAt !== null : failedAt === null);
  console.log(`\n=== ${index + 1}/${steps.length} ${step.name}${wanted ? "" : " (not run)"}`);
  if (!wanted) continue;
  const left = deadline - Date.now();
  const ok = await run(step.name, step.script, {
    cwd: resolve(WORKSPACE, step.cwd),
    env: step.env,
    limitMs: step.if === "success()" ? left : Math.max(left, CLEAN_UP_MS),
  });
  if (!ok) failedAt ??= outOfMemory() ? `${step.name} (the box ran out of memory)` : step.name;
}

// check.mjs reads this line. A check that ends without it has failed, whatever its exit code.
console.log(`\n@@checks ${JSON.stringify({ passed: failedAt === null, failedAt })}`);
process.exit(failedAt === null ? 0 : 1);
