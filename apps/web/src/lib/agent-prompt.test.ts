import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { INTEGRATE_PATH, agentPrompt } from "./agent-prompt";

// run with: npm test --workspace apps/web

const SRC = path.join(import.meta.dirname, "..");
const read = (file: string) => readFileSync(path.join(SRC, file), "utf8");
const URL_ = "https://app.example.test/integrate.md";

test("the prompt names the guide, a plan first, and the key that stays out of the chat", () => {
  const prompt = agentPrompt(URL_);
  assert.ok(prompt.includes(`curl -fsSL ${URL_}`));
  assert.ok(prompt.includes("Show me your plan before you change any file"));
  assert.ok(prompt.includes("never ask me to paste my API key here"));
  assert.equal(prompt.includes("\n"), false, "one line, so no terminal sends half of it");
  assert.ok(prompt.length < 400, `${prompt.length} characters is not a short prompt`);
});

test("the path is the one the route serves", () => {
  assert.ok(readdirSync(path.join(SRC, `app${INTEGRATE_PATH}`)).includes("route.ts"));
});

test("the landing page, the docs and the quickstart all render the one prompt", () => {
  for (const file of ["app/page.tsx", "components/docs/CodingAgentPrompt.tsx", "app/app/onboarding/page.tsx"]) {
    assert.ok(read(file).includes("appHref(INTEGRATE_PATH)"), `${file} does not take the address from appHref`);
  }
  for (const file of ["app/page.tsx", "components/docs/CodingAgentPrompt.tsx", "components/onboarding/Quickstart.tsx"]) {
    assert.match(read(file), /<AgentPrompt\s/, `${file} does not render the shared prompt`);
  }
  assert.ok(read("content/docs/coding-agents/index.mdx").includes("<CodingAgentPrompt />"));
});

test("the landing page offers the prompt first, and MCP as the way to read traces back", () => {
  const page = read("app/page.tsx");
  const prompt = page.indexOf("<AgentPrompt");
  const connect = page.indexOf("{claudeCode.snippet}");
  assert.ok(prompt > 0 && connect > prompt, "MCP comes before the prompt again");
  assert.equal(page.includes("MCP_SETUP_COMMAND"), false, "the page offers a second way to set up");
  // Its first step sends people to what works today, not to an install from a checkout.
  assert.doesNotMatch(page, /from this repo|two-line SDK/);
  assert.match(page, /href="\/docs\/quickstart">the quickstart</);
});

test("nobody spells the prompt a second time", () => {
  const opening = agentPrompt(URL_).slice(0, 40);
  const spelled = readdirSync(SRC, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.(tsx?|mdx?)$/.test(file) && !/\.test\.tsx?$/.test(file) && !file.endsWith(".md"))
    .filter((file) => read(file).includes(opening));
  assert.deepEqual(spelled, [path.join("lib", "agent-prompt.ts")]);
});
