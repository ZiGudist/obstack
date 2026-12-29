import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { hostname } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const FIXTURE = path.join(__dirname, "privacy.fixture.ts");

/** Everything a program sends that has these arguments and gets a request with this query, as the bytes that leave it. */
async function sentBy(args: string[], query: string, env: Record<string, string> = {}): Promise<string> {
  const bodies: Buffer[] = [];
  const receiver = createServer((request, response) => {
    request.on("data", (chunk: Buffer) => bodies.push(chunk));
    request.on("end", () => response.writeHead(200, { "content-type": "application/x-protobuf" }).end());
  });
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  try {
    const { OTEL_NODE_RESOURCE_DETECTORS: _, ...own } = process.env;
    const endpoint = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
    await run(process.execPath, ["--import", "tsx", FIXTURE, ...args], { env: { ...own, OTEL_EXPORTER_OTLP_ENDPOINT: endpoint, QUERY: query, ...env } });
  } finally {
    await new Promise((resolve) => receiver.close(resolve));
  }
  return Buffer.concat(bodies).toString("latin1");
}

test("the command line and the user of a program stay on its machine", async () => {
  const sent = await sentBy(["--db-password=made-up"], "q=hello");
  for (const kept of ["service.name", "host.name", hostname(), "process.pid", "process.runtime.version"]) assert.ok(sent.includes(kept), `${kept} is no longer sent`);
  for (const secret of ["made-up", "process.command", "process.owner", "process.executable", "host.id"]) assert.ok(!sent.includes(secret), `${secret} left the machine`);
});

test("OTEL_NODE_RESOURCE_DETECTORS still says what is sent about the machine", async () => {
  const sent = await sentBy(["--shown"], "q=hello", { OTEL_NODE_RESOURCE_DETECTORS: "env,process" });
  assert.ok(sent.includes("process.command_args") && sent.includes("--shown") && !sent.includes("host.name"));
});

test("what opens something in an address is not sent, whoever made the request, and the rest is", async () => {
  const secrets = ["token", "code", "key", "api_key", "apiKey", "API-KEY", "api%5Fkey", "access_token", "accessToken", "client_secret", "Password", "sessionId", "X-Amz-Signature", "sig"];
  const sent = await sentBy([], [...secrets.map((name) => `${name}=made-up-${name}`), "token=", "monkey=2", "q=hello", "%=%"].join("&"));
  // Once from the server's side and once from the client's.
  assert.equal(sent.split("monkey=2&q=hello").length - 1, 2, "the rest of the address stays, on both spans");
  assert.deepEqual(sent.match(/made-up[\w%-]*/g), null);
});
