import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { OTLP_GRPC_ENDPOINT, OTLP_HTTP_ENDPOINT } from "@/lib/ingest-endpoint";
import { demoIngestEndpoints, resolveIngestEndpoints } from "./ingest-endpoint";

// run with: npm test --workspace apps/web
//
// D277: this resolver moved here (from `lib/ingest-endpoint.ts`, D266's
// original home) so it can carry `import "server-only"` without tainting the
// two client-safe constants it wraps. The tests moved with it.

const HTTP_VAR = "OBSTACK_PUBLIC_OTLP_HTTP_ENDPOINT";
const GRPC_VAR = "OBSTACK_PUBLIC_OTLP_GRPC_ENDPOINT";

function resetEnv(): void {
  delete process.env[HTTP_VAR];
  delete process.env[GRPC_VAR];
}

test("no override: the constants, byte-identically (D266 mirror test)", () => {
  resetEnv();
  assert.deepEqual(resolveIngestEndpoints(), { http: OTLP_HTTP_ENDPOINT, grpc: OTLP_GRPC_ENDPOINT });
});

test("an empty override string counts as unset, same as no override at all", () => {
  resetEnv();
  process.env[HTTP_VAR] = "";
  process.env[GRPC_VAR] = "";
  assert.deepEqual(resolveIngestEndpoints(), { http: OTLP_HTTP_ENDPOINT, grpc: OTLP_GRPC_ENDPOINT });
  resetEnv();
});

// The display rule's HTTP-only case (D277): a real override on one protocol
// must never render a loopback default beside it — the other protocol comes
// back `null` ("omit"), not defaulted.
test("HTTP override alone: HTTP is the override, gRPC is null (never the loopback default)", () => {
  resetEnv();
  process.env[HTTP_VAR] = "https://ingest.example.com:4318";
  assert.deepEqual(resolveIngestEndpoints(), {
    http: "https://ingest.example.com:4318",
    grpc: null,
  });
  resetEnv();
});

test("gRPC override alone: gRPC is the override, HTTP is null", () => {
  resetEnv();
  process.env[GRPC_VAR] = "https://ingest.example.com:4317";
  assert.deepEqual(resolveIngestEndpoints(), {
    http: null,
    grpc: "https://ingest.example.com:4317",
  });
  resetEnv();
});

// The display rule's "both" case: both overrides, both render.
test("both overridden: both come back as the overrides", () => {
  resetEnv();
  process.env[HTTP_VAR] = "https://ingest.example.com:4318";
  process.env[GRPC_VAR] = "https://ingest.example.com:4317";
  assert.deepEqual(resolveIngestEndpoints(), {
    http: "https://ingest.example.com:4318",
    grpc: "https://ingest.example.com:4317",
  });
  resetEnv();
});

// The website's demo told strangers to send to a port on their own machine. It has to
// be right without a setting, and must not send the data of somebody else's demo to us.
test("our own demo shows the hosted address, and nobody else's does", () => {
  const before = process.env.OBSTACK_APP_ORIGIN;
  try {
    process.env.OBSTACK_APP_ORIGIN = "https://app.obstack.dev";
    assert.deepEqual(demoIngestEndpoints(), { http: "https://ingest.obstack.dev", grpc: null });
    for (const other of ["https://obstack.example.com", "http://localhost:3000", ""]) {
      process.env.OBSTACK_APP_ORIGIN = other;
      assert.equal(demoIngestEndpoints(), undefined, other || "unset");
    }
  } finally {
    if (before === undefined) delete process.env.OBSTACK_APP_ORIGIN;
    else process.env.OBSTACK_APP_ORIGIN = before;
  }
});

// Each place in the demo that names an address, so that none of them stays behind.
test("every setup step in the demo takes that address", () => {
  const page = (name: string) => readFileSync(new URL(`../app/app/${name}/page.tsx`, import.meta.url), "utf8");
  assert.match(page("onboarding"), /endpoints=\{endpoints\}\s+demoArrival=\{<DemoArrival listening=\{endpoints\?\.http\} \/>\}/);
  assert.match(page("connections"), /mode: "demo", sources: connectedSources \}\} endpoints=\{demoIngestEndpoints\(\)\}/);
});
