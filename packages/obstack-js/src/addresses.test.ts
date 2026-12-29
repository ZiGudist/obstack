import assert from "node:assert/strict";
import { test } from "node:test";
import { isDeepStrictEqual } from "node:util";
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
  assert.deepEqual(sent({ name: undefined, attributes: { "http.url": address } }).attributes, { "http.url": hidden }, "a span without a name");
});

test("however a key is called, it is not sent", () => {
  for (const name of ["x-api-key", "google_api_key", "AWSAccessKeyId", "access_key_id", "authKey", "license%5Fkey", "Ocp-Apim-Subscription-Key", "pin"]) {
    assert.deepEqual(sent({ attributes: { "url.query": `${name}=made-up&monkey=2` } }).attributes, { "url.query": `${name}=REDACTED&monkey=2` });
  }
});

test("an error that says for which address it is has no key in it", () => {
  for (const [said, left] of [
    ["request to https://maps.example.com/v1?q=hello&key=made-up failed, reason: no route", "request to https://maps.example.com/v1?q=hello&key=REDACTED failed, reason: no route"],
    ["401 for url '/v1?access_token=made-up#x'", "401 for url '/v1?access_token=REDACTED#x'"],
    ["no route to postgres://app:made-up@db:5432/shop and redis://:made@up@cache", "no route to postgres://REDACTED@db:5432/shop and redis://REDACTED@cache"],
    ["GET /v1?q=1&amp;key=made-up, GET /v1?q=1\\u0026key=made-up\\u0026page=2", "GET /v1?q=1&amp;key=REDACTED GET /v1?q=1\\u0026key=REDACTED\\u0026page=2"],
    ['{"url":"https:\\/\\/a.example\\/callback?code=4\\/0Amade-up&scope=email","dsn":"postgres:\\/\\/app:made-up@db\\/shop"}', '{"url":"https:\\/\\/a.example\\/callback?code=REDACTED&scope=email","dsn":"postgres:\\/\\/REDACTED@db\\/shop"}'],
    ['{\\"url\\":\\"https://x.example/v1?key=made-up\\",\\"tries\\":3}', '{\\"url\\":\\"https://x.example/v1?key=REDACTED\\",\\"tries\\":3}'],
    ["cannot pull docker-pullable://nginx@sha256:4f1b9c2e", "cannot pull docker-pullable://nginx@sha256:4f1b9c2e"],
    ["is a=b & token = c? key=5, see https://x.example/@me?to=me@x.example", "is a=b & token = c? key=5, see https://x.example/@me?to=me@x.example"],
  ]) {
    const span = sent({ events: [{ name: "exception", attributes: { "exception.message": said, "exception.stacktrace": `Error: ${said}\n    at send (app.js:1:1)` } }], status: { code: 2, message: said } });
    assert.deepEqual(span.status, { code: 2, message: left });
    assert.deepEqual(span.events, [{ name: "exception", attributes: { "exception.message": left, "exception.stacktrace": `Error: ${left}\n    at send (app.js:1:1)` } }]);
  }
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
  for (const piece of ['"', '"a": ', "?", "a=", "&token", "#", "?token=a", "&a=", "x", "://", "://a@", "&amp;", "\\u0026"]) {
    const text = piece.repeat(100_000);
    sent({ name: text, attributes: { "url.query": text }, events: [{ name: "exception", attributes: { "exception.message": `${text} is an invalid header value` } }] });
    recordFailure({ recordException() {}, setStatus() {} } as unknown as Span, new Error(text));
  }
  const picture = `GET /v1?key=made-up failed for &picture=${"A".repeat(10_000_000)}`;
  const { status } = sent({ status: { code: 2, message: picture } });
  assert.ok(isDeepStrictEqual(status, { code: 2, message: picture.replace("made-up", "REDACTED") }), "the key beside a very long value is hidden");
  assert.ok(performance.now() - start < 1_000, `${performance.now() - start} ms`);
});
