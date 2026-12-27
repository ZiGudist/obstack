import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { isPublicAddress, NotPublic, publicUrl, readPublicJson, requirePublic } from "./public-request";

const at = (...addresses: string[]) => async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }));

test("an address that leads inside is not public, in any spelling", () => {
  for (const address of [
    "0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "127.255.255.254", "169.254.169.254", "172.16.0.1", "172.31.255.255",
    "192.0.0.1", "192.168.1.1", "198.18.0.1", "198.51.100.7", "203.0.113.7", "224.0.0.1", "255.255.255.255",
    "::", "::1", "::ffff:10.0.0.1", "::ffff:8.8.8.8", "64:ff9b::a00:1", "fc00::1", "fd12::1", "fe80::1", "ff02::1", "2001:db8::1", "2002:a00:1::1", "2001::1",
    "", "example.com", "010.0.0.1", "8.8.8", "2130706433",
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111", "2a00:1450:4001::200e"]) {
    assert.equal(isPublicAddress(address), true, address);
  }
});

test("only https, and only a name", () => {
  for (const raw of ["http://example.com", "https://1.1.1.1", "https://[2606:4700:4700::1111]", "https://0x7f.1", "https://a:b@example.com", "ftp://example.com", "//example.com", ""]) {
    assert.throws(() => publicUrl(raw), NotPublic, raw);
  }
  assert.equal(publicUrl("https://example.com/a").href, "https://example.com/a");
});

test("one private address among several is enough to refuse a name", async () => {
  await requirePublic("https://example.com", { resolve: at("8.8.8.8", "2606:4700:4700::1111") });
  await assert.rejects(requirePublic("https://example.com", { resolve: at("8.8.8.8", "10.0.0.1") }), NotPublic);
  await assert.rejects(requirePublic("https://example.com", { resolve: at() }), NotPublic);
  await assert.rejects(requirePublic("https://example.com", { resolve: () => Promise.reject(new Error("ENOTFOUND")) }), NotPublic);
});

test("the connection goes to the address that was checked, and not to where a redirect points", async () => {
  // A name that is public when it is asked and private when it is used cannot exist here: it is asked once.
  await assert.rejects(readPublicJson("https://example.com/x", { resolve: at("127.0.0.1") }), NotPublic);

  const asked: string[] = [];
  const server = createServer((request, response) => {
    asked.push(request.url!);
    if (request.url === "/redirect") response.writeHead(302, { location: "/json" }).end();
    else if (request.url === "/long") response.end("1".repeat(600 * 1024));
    else response.end(request.url === "/json" ? '{"a":1}' : "<html>");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const origin = `http://localhost:${(server.address() as AddressInfo).port}`;
  try {
    await assert.rejects(readPublicJson(`${origin}/json`), NotPublic);
    assert.deepEqual(asked, []);
    const allow = [origin];
    assert.deepEqual(await readPublicJson(`${origin}/json`, { allow }), { a: 1 });
    await assert.rejects(readPublicJson(`${origin}/redirect`, { allow }), /redirect/);
    await assert.rejects(readPublicJson(`${origin}/html`, { allow }), /not JSON/);
    await assert.rejects(readPublicJson(`${origin}/long`, { allow }), /too long/);
    assert.deepEqual(asked, ["/json", "/redirect", "/html", "/long"]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
