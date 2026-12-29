import assert from "node:assert/strict";
import { test } from "node:test";
import type { Span } from "@opentelemetry/api";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import { SecretsProcessor } from "./addresses";
import { recordFailure } from "./fail-open";

/** What is left of a span once the processor saw it. */
function sent(span: { name?: string; attributes?: object; events?: object[]; status?: object }) {
  const all = { name: "", attributes: {}, events: [], status: { code: 0 }, ...span };
  new SecretsProcessor().onEnd(all as unknown as ReadableSpan);
  return all;
}

test("Next.js puts the whole address of a fetch into the name of its span", () => {
  const address = "https://maps.example.com/v1?q=hello&key=made-up&user[reset_password_token]=made-up&verification_code=made-up&zip_code=10115#id_token=made-up";
  const hidden = "https://maps.example.com/v1?q=hello&key=REDACTED&user[reset_password_token]=REDACTED&verification_code=REDACTED&zip_code=10115#id_token=REDACTED";
  const span = sent({ name: `fetch GET ${address}`, attributes: { "next.span_name": `fetch GET ${address}`, "http.url": address, "http.method": "GET" } });
  assert.equal(span.name, `fetch GET ${hidden}`);
  assert.deepEqual(span.attributes, { "next.span_name": `fetch GET ${hidden}`, "http.url": hidden, "http.method": "GET" });
  assert.equal(sent({ name: "GET /what" }).name, "GET /what");
});

test("a header that was refused is on no span, whoever recorded it", () => {
  const refused = 'Headers.append: "Bearer made\nup" is an invalid header value.';
  const span = sent({
    events: [{ name: "exception", attributes: { "exception.message": refused, "exception.stacktrace": `TypeError: ${refused}\n    at send (app.js:1:1)` } }, { name: "other" }],
    status: { code: 2, message: refused },
  });
  assert.doesNotMatch(JSON.stringify(span), /made|up/);
  assert.match(JSON.stringify(span), /hidden by obstack.*is an invalid header value.*app\.js:1:1/);
});

test("a long text takes no time", () => {
  const start = performance.now();
  for (const piece of ['"', '"a": ', "?", "a=", "&token", "#"]) {
    const text = piece.repeat(100_000);
    sent({ name: text, attributes: { "url.query": text }, events: [{ name: "exception", attributes: { "exception.message": `${text} is an invalid header value` } }] });
    recordFailure({ recordException() {}, setStatus() {} } as unknown as Span, new Error(text));
  }
  assert.ok(performance.now() - start < 1_000, `${performance.now() - start} ms`);
});
