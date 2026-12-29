import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

// What `install.sh` says to somebody whose machine is not ready. A stand-in `docker`
// answers for the real one and writes down what it was asked, so these need no Docker.

const REPO_ROOT = path.resolve(path.dirname(import.meta.filename), "../../../../..");

const DOCKER = `#!/bin/sh
echo "$*" >> "$DOCKER_LOG"
case "$*" in
  "version --format"*) echo "\${FAKE_ARCH:-amd64}" ;;
  "manifest inspect"*) exit 1 ;;
  "compose version --short") echo "\${FAKE_COMPOSE:-2.40.3}" ;;
  "info --format"*) echo "\${FAKE_MEMORY:-8000000000}" ;;
  "compose port web 3000") [ -n "\${FAKE_WEB_PORT:-}" ] && echo "127.0.0.1:$FAKE_WEB_PORT" || exit 1 ;;
  "compose port"*) exit 1 ;;
  "compose pull"*) exit "\${FAKE_PULL:-0}" ;;
  "compose build") exit "\${FAKE_BUILD:-0}" ;;
  "compose up"*) exit "\${FAKE_UP:-0}" ;;
  "compose logs --tail 3 ingest web") echo "ingest | OBSTACK_RETENTION_DAYS must be from 1 to 90" ;;
  "compose exec"*) echo 0 ;;
esac
`;

interface Machine {
  dir: string;
  install(env?: Record<string, string>, ...args: string[]): Promise<{ code: number | null; out: string; docker: string }>;
}

function machine(t: TestContext): Machine {
  const root = mkdtempSync(path.join(tmpdir(), "obstack-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, "deploy/self-host");
  mkdirSync(dir, { recursive: true });
  mkdirSync(path.join(root, "apps/web"), { recursive: true });
  mkdirSync(path.join(root, "bin"));
  for (const file of ["install.sh", "docker-compose.yml", "docker-compose.build.yml"]) {
    copyFileSync(path.join(REPO_ROOT, "deploy/self-host", file), path.join(dir, file));
  }
  writeFileSync(path.join(root, "apps/web/Dockerfile"), "");
  writeFileSync(path.join(root, "bin/docker"), DOCKER);
  chmodSync(path.join(root, "bin/docker"), 0o755);
  const log = path.join(root, "docker.log");

  return {
    dir,
    install: (env = {}, ...args) =>
      new Promise((resolve) => {
        writeFileSync(log, "");
        const child = spawn("sh", [path.join(dir, "install.sh"), ...args], {
          env: { PATH: `${path.join(root, "bin")}:${process.env.PATH}`, DOCKER_LOG: log, NODE_ENV: "test", ...env },
        });
        let out = "";
        child.stdout.on("data", (chunk) => (out += chunk));
        child.stderr.on("data", (chunk) => (out += chunk));
        child.on("close", (code) => resolve({ code, out, docker: readFileSync(log, "utf8") }));
      }),
  };
}

const listen = (): Promise<Server> =>
  new Promise((resolve) => {
    const server = createServer((socket) => socket.end());
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
const portOf = (server: Server): string => String((server.address() as AddressInfo).port);

/** Three ports that nothing uses: taken for a moment, so that they differ, and given back. */
async function freePorts() {
  const servers = [await listen(), await listen(), await listen()];
  const [web, http, grpc] = servers.map(portOf);
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  return { OBSTACK_WEB_PORT: web, OBSTACK_OTLP_HTTP_PORT: http, OBSTACK_OTLP_GRPC_PORT: grpc };
}

const setting = (dir: string, name: string): string | undefined =>
  new RegExp(`^${name}=(.*)$`, "m").exec(readFileSync(path.join(dir, ".env"), "utf8"))?.[1];

test("it downloads the release, and builds nothing", async (t) => {
  const here = machine(t);
  const { code, out, docker } = await here.install(await freePorts());
  assert.equal(code, 0, out);
  assert.match(docker, /compose pull --policy missing\n(.*\n)*compose up/);
  assert.doesNotMatch(docker, /compose build/);
  assert.match(setting(here.dir, "OBSTACK_VERSION") ?? "", /^[0-9a-f]{40}$/);
  assert.equal(setting(here.dir, "COMPOSE_FILE"), undefined);
});

test("an ARM machine gets the release's own images, also when the registry does not answer", async (t) => {
  const here = machine(t);
  const { code, out } = await here.install({ ...(await freePorts()), FAKE_ARCH: "arm64" });
  assert.equal(code, 0, out);
  assert.equal(setting(here.dir, "OBSTACK_IMAGE_PLATFORM"), "");
  assert.doesNotMatch(out, /emulate/);
});

test("an install that was built from source keeps building, until its COMPOSE_FILE is gone", async (t) => {
  const here = machine(t);
  const ports = await freePorts();
  for (const args of [["--build"], []]) {
    const { code, out, docker } = await here.install(ports, ...args);
    assert.equal(code, 0, out);
    assert.match(docker, /compose build\n(.*\n)*compose up/);
    assert.doesNotMatch(docker, /compose pull/);
  }

  const env = path.join(here.dir, ".env");
  writeFileSync(env, readFileSync(env, "utf8").replace(/^COMPOSE_FILE=.*\n/m, ""));
  const { code, out, docker } = await here.install(ports);
  assert.equal(code, 0, out);
  assert.match(docker, /compose pull/);
  assert.doesNotMatch(docker, /compose build/);
});

test("a download that fails says so, and starts nothing", async (t) => {
  const { code, out, docker } = await machine(t).install({ ...(await freePorts()), FAKE_PULL: "1" });
  assert.equal(code, 1);
  assert.match(out, /the download failed, for the reason above/);
  assert.doesNotMatch(docker, /compose up/);
});

test("the installer finds a taken port before it downloads, and says what to change", async (t) => {
  const other = await listen();
  t.after(() => other.close());
  const taken = portOf(other);
  const here = machine(t);
  const ports = await freePorts();

  const first = await here.install({ ...ports, OBSTACK_WEB_PORT: taken });
  assert.equal(first.code, 1);
  assert.match(first.out, new RegExp(`OBSTACK_WEB_PORT=${taken} is taken, \\d+ is free`));
  assert.doesNotMatch(first.docker, /compose (pull|build|up)/, "nothing was downloaded or started");

  // What the message asks for. The exported value is the old one, and .env has the last word.
  const env = path.join(here.dir, ".env");
  writeFileSync(env, readFileSync(env, "utf8").replace(`OBSTACK_WEB_PORT=${taken}`, `OBSTACK_WEB_PORT=${ports.OBSTACK_WEB_PORT}`));
  const second = await here.install({ OBSTACK_WEB_PORT: taken });
  assert.equal(second.code, 0, second.out);
  assert.match(second.docker, /compose up/);
  assert.ok(second.out.includes(`http://localhost:${ports.OBSTACK_WEB_PORT}/signup`));
});

test("ports that are open to other machines are named at the end, and only then", async (t) => {
  const ports = await freePorts();
  for (const [bind, open] of [["", false], ["127.0.0.1", false], ["0.0.0.0", true], ["192.0.2.10", true]] as const) {
    const { code, out } = await machine(t).install({ ...ports, OBSTACK_BIND: bind });
    assert.equal(code, 0, out);
    assert.equal(/open to other machines, without HTTPS/.test(out), open, `OBSTACK_BIND=${bind}`);
  }
});

test("the port it suggests is not one that obstack needs itself", async (t) => {
  const other = await listen();
  t.after(() => other.close());
  const taken = Number(portOf(other));
  const { out } = await machine(t).install({
    ...(await freePorts()),
    OBSTACK_OTLP_GRPC_PORT: String(taken),
    OBSTACK_OTLP_HTTP_PORT: String(taken + 1),
  });
  const [, free] = /OBSTACK_OTLP_GRPC_PORT=\d+ is taken, (\d+) is free/.exec(out) ?? [];
  assert.ok(Number(free) > taken + 1, out);
});

test("a port that obstack itself has does not stop an upgrade", async (t) => {
  const running = await listen();
  t.after(() => running.close());
  const port = portOf(running);
  const { code, out } = await machine(t).install({
    ...(await freePorts()),
    OBSTACK_WEB_PORT: port,
    FAKE_WEB_PORT: port,
  });
  assert.equal(code, 0, out);
});

test("a build that fails says so, and names the memory only when there is little", async (t) => {
  const ports = await freePorts();
  const small = await machine(t).install({ ...ports, FAKE_BUILD: "1", FAKE_MEMORY: "2000000000" }, "--build");
  assert.equal(small.code, 1);
  assert.match(small.out, /the build failed\. Docker has 2000 MB of memory and the build needs about 3000/);
  assert.doesNotMatch(small.docker, /compose up/);

  const large = await machine(t).install({ ...ports, FAKE_BUILD: "1" }, "--build");
  assert.equal(large.code, 1);
  assert.match(large.out, /the build failed, for the reason above/);
});

test("a start that fails shows the lines that say why", async (t) => {
  const ports = await freePorts();
  const { code, out } = await machine(t).install({ ...ports, FAKE_UP: "1" });
  assert.equal(code, 1);
  assert.match(out, /The last lines of ingest and web:\ningest \| OBSTACK_RETENTION_DAYS must be from 1 to 90\n[\s\S]*it did not start/);
});

test("Docker Compose older than 2.24 is refused, and newer is not", async (t) => {
  const ports = await freePorts();
  for (const version of ["1.29.2", "2.5.0", "v2.23.3"]) {
    const { code, out } = await machine(t).install({ ...ports, FAKE_COMPOSE: version });
    assert.equal(code, 1, version);
    assert.ok(out.includes(`Docker Compose ${version} is too old`), out);
  }
  for (const version of ["2.24.0", "v2.40.3-desktop.1", "5.5.0", "10.0.1"]) {
    const { code, out } = await machine(t).install({ ...ports, FAKE_COMPOSE: version });
    assert.equal(code, 0, `${version}: ${out}`);
  }
});
