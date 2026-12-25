import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { watched } from "./failures";

/**
 * When telemetry does not arrive, the terminal says so: once, and without the
 * key. Each process test runs the same small application as `init.test.ts` and
 * reads all of its stderr, so an extra line fails too.
 */
const run = promisify(execFile);
const FIXTURE = path.join(__dirname, "init-failopen.fixture.ts");
const KEY = "ok_live_do_not_print_me";
const HEADERS = `Authorization=Bearer%20${KEY}`;

async function stderrOf(env: Record<string, string>): Promise<string> {
  const { stdout, stderr } = await run(process.execPath, ["--import", "tsx", FIXTURE, "unreachable"], {
    env: { PATH: process.env.PATH, OTEL_EXPORTER_OTLP_HEADERS: HEADERS, ...env },
  });
  assert.equal(JSON.parse(stdout.trim()).agent, "agent saw tool value");
  assert.ok(!stderr.includes(KEY), `the key was printed: ${stderr}`);
  return stderr;
}

/** An endpoint that answers every export with `status`, and quotes the headers
 *  back, as a careless proxy would. */
async function answering(status: number, body: (url: string) => Promise<void>): Promise<void> {
  const server = createServer((request, response) => {
    request.resume();
    response.writeHead(status);
    response.end(JSON.stringify(request.headers));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await body(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

const line = (problem: string): string =>
  `obstack: telemetry is not arriving: ${problem}. The application is not affected.\n`;

test("an address nobody answers is named", async () => {
  assert.equal(
    await stderrOf({ OTEL_EXPORTER_OTLP_ENDPOINT: `http://user:${KEY}@127.0.0.1:1/?key=${KEY}` }),
    line("could not connect to http://127.0.0.1:1; check OTEL_EXPORTER_OTLP_ENDPOINT"),
  );
});

test("an address that is not one is named", async () => {
  assert.equal(
    await stderrOf({ OTEL_EXPORTER_OTLP_ENDPOINT: "ingest.example.com" }),
    line("OTEL_EXPORTER_OTLP_ENDPOINT is not a valid address"),
  );
});

for (const [status, problem] of [
  [401, "refused the API key (HTTP 401); check OTEL_EXPORTER_OTLP_HEADERS"],
  [403, "refused the API key (HTTP 403); check OTEL_EXPORTER_OTLP_HEADERS"],
  [404, "takes no telemetry (HTTP 404); check OTEL_EXPORTER_OTLP_ENDPOINT"],
  [400, "answered HTTP 400"],
  [307, "sent a redirect (HTTP 307), which an export does not follow; check OTEL_EXPORTER_OTLP_ENDPOINT"],
  [503, "is not taking telemetry right now"],
] as const) {
  test(`HTTP ${status} is named`, async () => {
    await answering(status, async (url) => {
      assert.equal(await stderrOf({ OTEL_EXPORTER_OTLP_ENDPOINT: url }), line(`${url} ${problem}`));
    });
  });
}

for (const headers of ["", `Authorization: Bearer ${KEY}`]) {
  test(`a missing key is told apart from a wrong one: "${headers.slice(0, 14)}"`, async () => {
    await answering(401, async (url) => {
      assert.equal(
        await stderrOf({ OTEL_EXPORTER_OTLP_ENDPOINT: url, OTEL_EXPORTER_OTLP_HEADERS: headers }),
        line(`${url} got no API key (HTTP 401); set OTEL_EXPORTER_OTLP_HEADERS to Authorization=Bearer%20<key>`),
      );
    });
  });
}

test("a key with a line break in it is named and not printed", async () => {
  await answering(200, async (url) => {
    assert.equal(
      await stderrOf({ OTEL_EXPORTER_OTLP_ENDPOINT: url, OTEL_EXPORTER_OTLP_HEADERS: `${HEADERS}%0Arest` }),
      line("OTEL_EXPORTER_OTLP_HEADERS has a value that cannot be sent"),
    );
  });
});

test("telemetry that arrives says nothing", async () => {
  await answering(200, async (url) => {
    assert.equal(await stderrOf({ OTEL_EXPORTER_OTLP_ENDPOINT: url }), "");
  });
});

test("the same problem is said once, however many batches and signals fail", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const refusing = {
    export: (_items: never, done: (result: { code: number; error?: Error }) => void) =>
      done({ code: 1, error: Object.assign(new Error("no"), { code: 418 }) }),
  };
  const results: number[] = [];
  for (const exporter of [watched({ ...refusing }, "TRACES"), watched({ ...refusing }, "LOGS")]) {
    for (let batch = 0; batch < 3; batch++) exporter.export([] as never, ({ code }) => results.push(code));
  }
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(results, [1, 1, 1, 1, 1, 1], "OpenTelemetry has to hear about every failure");
});
