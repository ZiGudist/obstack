import type { AddressInfo } from "node:net";
import { init } from "./init";

/** A program with something in its command line and in its addresses that is nobody's business. */
const sdk = init();
const http = require("node:http") as typeof import("node:http");

const server = http.createServer((_request, response) => response.end("ok"));
server.listen(0, "127.0.0.1", () => {
  const { port } = server.address() as AddressInfo;
  http.get(`http://127.0.0.1:${port}/reset?${process.env.QUERY}`, (response) => {
    response.resume();
    response.on("end", () => server.close(() => void sdk.shutdown()));
  });
});
