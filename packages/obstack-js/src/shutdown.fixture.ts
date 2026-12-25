/**
 * An application that sends a trace, a log and the metrics of an HTTP request, stops,
 * and has nothing left to do. `shutdown.test.ts` runs it and watches how long that takes.
 *
 * Usage: `tsx shutdown.fixture.ts <milliseconds it lives before it stops, or "never">`
 * With "never" it only runs to its end, as a script does.
 */
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { init, traceAgent } from "./index";

/** The logs API that obstack exports from. It is not a dependency of this package. */
const { logs } = createRequire(require.resolve("@opentelemetry/sdk-logs"))("@opentelemetry/api-logs") as {
  logs: { getLogger(name: string): { emit(record: { body: string }): void } };
};

const sdk = init();
// After init(), or its calls are not recorded and there are no metrics.
const http = require("node:http") as typeof import("node:http");

const server = http.createServer((_request, response) => response.end("ok"));
server.listen(0, "127.0.0.1", () => {
  const { port } = server.address() as AddressInfo;
  http.get({ host: "127.0.0.1", port, agent: false }, (response) => {
    response.resume().on("end", () => {
      server.close();
      for (let i = 0; i < 3; i++) {
        traceAgent(`step_${i}`, () => i);
        logs.getLogger("fixture").emit({ body: `line ${i}` });
      }
      if (process.argv[2] !== "never") setTimeout(() => void stop(), Number(process.argv[2]));
    });
  });
});

async function stop(): Promise<void> {
  const from = performance.now();
  await sdk.shutdown();
  const returned = performance.now();
  process.on("exit", () => {
    console.log(JSON.stringify({ shutdown: returned - from, lingered: performance.now() - returned }));
  });
}
