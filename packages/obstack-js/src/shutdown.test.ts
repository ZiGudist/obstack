import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

/**
 * How long a program that ends is held, and how much is sent at once. Both belong to
 * the process, so each test runs one and reads what it did.
 */
const run = promisify(execFile);
const FIXTURE = path.join(__dirname, "shutdown.fixture.ts");
const DEAD = "http://127.0.0.1:1";

interface Ending {
  /** Milliseconds until `shutdown()` returned, and from there to the end of the process. */
  shutdown: number;
  lingered: number;
  stderr: string;
}

async function ending(env: Record<string, string>, livesFor = 0): Promise<Ending> {
  const { stdout, stderr } = await run(process.execPath, ["--import", "tsx", FIXTURE, String(livesFor)], {
    env: { PATH: process.env.PATH, OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer%20key", ...env },
  });
  return { ...(JSON.parse(stdout) as Omit<Ending, "stderr">), stderr };
}

async function serving(handler: RequestListener, body: (url: string, paths: string[]) => Promise<void>): Promise<void> {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url ?? "");
    request.resume().on("end", () => handler(request, response));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await body(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, paths);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

const line = (problem: string): string =>
  `obstack: telemetry is not arriving: ${problem}. The application is not affected.\n`;

test("an address that takes no connection does not hold the program", async () => {
  const { shutdown, lingered, stderr } = await ending({ OTEL_EXPORTER_OTLP_ENDPOINT: DEAD });

  assert.ok(shutdown < 1_000, `shutdown() took ${shutdown} ms`);
  assert.ok(lingered < 500, `the process stayed for ${lingered} ms`);
  assert.equal(stderr, line(`could not connect to ${DEAD}; check OTEL_EXPORTER_OTLP_ENDPOINT`));
});

test("nor does an export that waits for its next attempt", async () => {
  const { shutdown, lingered } = await ending(
    { OTEL_EXPORTER_OTLP_ENDPOINT: DEAD, OTEL_BSP_SCHEDULE_DELAY: "50", OTEL_BLRP_SCHEDULE_DELAY: "50" },
    300,
  );

  assert.ok(shutdown < 500, `shutdown() took ${shutdown} ms`);
  assert.ok(lingered < 300, `the process stayed for ${lingered} ms`);
});

test("an address that does not answer has 5 seconds", async () => {
  await serving(
    () => {},
    async (url) => {
      const { shutdown, lingered, stderr } = await ending({ OTEL_EXPORTER_OTLP_ENDPOINT: url });

      assert.ok(shutdown > 4_900 && shutdown < 6_000, `shutdown() took ${shutdown} ms`);
      assert.ok(lingered < 500, `the process stayed for ${lingered} ms`);
      assert.equal(stderr, line(`${url} did not answer in time`));
    },
  );
});

test("a request that was on its way does not hold the program for longer", async () => {
  await serving(
    () => {},
    async (url) => {
      const { shutdown, lingered, stderr } = await ending(
        { OTEL_EXPORTER_OTLP_ENDPOINT: url, OTEL_BSP_SCHEDULE_DELAY: "50", OTEL_BLRP_SCHEDULE_DELAY: "50" },
        300,
      );

      assert.ok(shutdown < 6_000, `shutdown() took ${shutdown} ms`);
      assert.ok(lingered < 500, `the process stayed for ${lingered} ms`);
      assert.equal(stderr, line(`${url} did not answer in time`));
    },
  );
});

test("OTEL_EXPORTER_OTLP_TIMEOUT is the limit when it is set", async () => {
  await serving(
    // Later than the 5 seconds that would apply without the variable.
    (_request, response) => setTimeout(() => response.end(), 5_500),
    async (url, paths) => {
      const { stderr } = await ending({ OTEL_EXPORTER_OTLP_ENDPOINT: url, OTEL_EXPORTER_OTLP_TIMEOUT: "9000" });

      assert.equal(stderr, "");
      assert.deepEqual([...paths].sort(), ["/v1/logs", "/v1/metrics", "/v1/traces"]);
    },
  );
});

test("an answer that asks to try again is still followed", async () => {
  const busy = new Set<string>();
  await serving(
    (request, response) => {
      const first = !busy.has(request.url ?? "");
      busy.add(request.url ?? "");
      response.writeHead(first ? 503 : 200).end();
    },
    async (url, paths) => {
      const { stderr } = await ending({ OTEL_EXPORTER_OTLP_ENDPOINT: url });

      assert.equal(stderr, "");
      assert.equal(paths.length, 6, `every export is sent twice: ${paths.join(" ")}`);
    },
  );
});

test("one slash at the end of the address changes nothing", async () => {
  await serving(
    (_request, response) => response.end(),
    async (url, paths) => {
      await ending({ OTEL_EXPORTER_OTLP_ENDPOINT: `${url}/base/` });
      assert.deepEqual([...paths].sort(), ["/base/v1/logs", "/base/v1/metrics", "/base/v1/traces"]);
    },
  );
});

test("the standard variables decide how much goes into a batch, and when", async () => {
  await serving(
    (_request, response) => response.end(),
    async (url, paths) => {
      const count = (signal: string) => paths.filter((sent) => sent === `/v1/${signal}`).length;

      await ending({
        OTEL_EXPORTER_OTLP_ENDPOINT: url,
        OTEL_BSP_MAX_EXPORT_BATCH_SIZE: "1",
        OTEL_BLRP_MAX_EXPORT_BATCH_SIZE: "1",
      });
      // Three steps and both sides of one HTTP request.
      assert.deepEqual([count("traces"), count("logs")], [5, 3]);

      // Not a number above zero: as if it were not set.
      paths.length = 0;
      await ending({
        OTEL_EXPORTER_OTLP_ENDPOINT: url,
        OTEL_BSP_MAX_EXPORT_BATCH_SIZE: "0",
        OTEL_BLRP_MAX_EXPORT_BATCH_SIZE: "many",
      });
      assert.deepEqual([count("traces"), count("logs")], [1, 1]);
    },
  );
});

test("a program that runs to its end sends what is waiting, without shutdown()", async () => {
  await serving(
    (_request, response) => response.end(),
    async (url, paths) => {
      await run(process.execPath, ["--import", "tsx", FIXTURE, "never"], {
        env: { PATH: process.env.PATH, OTEL_EXPORTER_OTLP_ENDPOINT: url },
      });
      assert.deepEqual([...paths].sort(), ["/v1/logs", "/v1/metrics", "/v1/traces"]);
    },
  );
});

test("and says so when it can't", async () => {
  const { stderr } = await run(process.execPath, ["--import", "tsx", FIXTURE, "never"], {
    env: { PATH: process.env.PATH, OTEL_EXPORTER_OTLP_ENDPOINT: DEAD },
  });
  assert.equal(stderr, line(`could not connect to ${DEAD}; check OTEL_EXPORTER_OTLP_ENDPOINT`));
});
