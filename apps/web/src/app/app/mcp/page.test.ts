import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const HERE = import.meta.dirname;
const read = (rel: string) => readFileSync(path.join(HERE, rel), "utf8");

/** The code without the comments that explain it. */
const code = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/**
 * The demo's page was byte-pinned to a sketch from before the endpoint existed,
 * and the pin kept "NOT BUILT YET" on it after the server shipped. What is held
 * now is the rule behind it: the demo describes the server from the registry the
 * server registers from, and says what this deployment does not have.
 */
test("the demo's MCP page describes the server that ships, from the registry, and owns up to serving none", () => {
  const demo = code(read("../../../components/mcp/McpPage.tsx"));
  assert.match(demo, /export function McpPage\(\)\s*\{/, "McpPage must take no props");
  assert.match(demo, /from "@\/lib\/mcp-types"/);
  assert.ok(demo.includes("<McpToolList tools={MCP_TOOLS} />"), "the demo's tool list is not THE registry");
  assert.ok(demo.includes("MCP_NO_CALL_LOG_SENTENCE"), "the D655 sentence is not on the demo's page");
  assert.ok(demo.includes('data-tour="mcp"'), "the tour's anchor is missing from the demo's body");
  assert.doesNotMatch(demo, /not built|no MCP endpoint|planned|coming soon/i, "the demo denies an endpoint this product serves");
  assert.doesNotMatch(demo, /recent (agent )?activity/i, "the demo shows a call log the product does not keep (D655)");
  // The mock guard in `server/mcp/handler.ts` answers 404, so the page may not
  // read as if this deployment could be connected to.
  assert.match(demo, /no accounts, so it has no keys and no endpoint of its own/, "the demo no longer says it serves no endpoint");
  assert.ok(demo.includes("<DemoSignUp"), "the page about keys has no way to go and get one");
  assert.equal(/ok_live_[0-9a-f]{4,}/.test(demo), false, "a token shape is in the demo's markup (D98)");
});

test("the demo and the live page draw their setups and tools with one component", () => {
  for (const file of ["McpPage.tsx", "McpLive.tsx"]) {
    const body = code(read(`../../../components/mcp/${file}`));
    assert.match(body, /<McpSetupTabs endpoint=\{/, `${file} draws client setups of its own`);
    assert.match(body, /<McpToolList tools=\{MCP_TOOLS\} \/>/, `${file} draws a tool list of its own`);
  }
  const shared = code(read("../../../components/mcp/McpSections.tsx"));
  assert.ok(!shared.includes("@/mock/"), "the shared sections import the demo's fiction");
  assert.ok(shared.includes("mcpClientSetups(endpoint)"));
});

test("D652: the page branches on the mode before any await, and the live body is its own component", () => {
  const page = read("page.tsx");
  const branch = page.indexOf('if (dataMode !== "live") return <McpPage />;');
  const firstAwait = page.indexOf("await ");
  assert.ok(branch >= 0, "the mock branch is gone");
  assert.ok(firstAwait > branch, "an await runs before the mock branch — mock mode would pay for a live read");
  assert.ok(page.includes("<McpLive"), "the live branch does not render McpLive");
  assert.ok(page.includes("resolveMcpEndpoint()"), "the live page does not resolve the operator's address (D653)");
  assert.ok(page.includes("MCP_ADMITTED_SCOPES"), "the live page lists keys the endpoint would refuse");
});

test("D654/D655: McpLive prints no token, keeps the tour anchor, and names what is not kept", () => {
  const live = read("../../../components/mcp/McpLive.tsx");
  assert.ok(live.startsWith('"use client"'));
  assert.ok(live.includes('data-tour="mcp"'), "the tour's anchor is missing from the live body (D523's rule)");
  assert.ok(live.includes("MCP_API_KEY_PLACEHOLDER"), "the header line must carry the placeholder, never a token");
  // The RENDERED strings, not the comments that explain them: strip the JSDoc
  // and line comments, then require that no token shape and no literal key
  // ever reaches the markup.
  const rendered = live.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  assert.equal(/ok_live_[0-9a-f]{4,}/.test(rendered), false, "a token shape is in the live markup (D98)");
  assert.equal(/\btoken\b/.test(rendered), false, "the live markup speaks of a token — it prints none (D98)");
  assert.ok(live.includes("MCP_NO_CALL_LOG_SENTENCE"), "the D655 sentence is not on the page");
  assert.ok(!live.includes("@/mock/"), "the live body imports the demo's fiction");
  assert.ok(live.includes("MCP_TOOLS"), "the tools section does not read THE registry");
});
