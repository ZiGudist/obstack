import assert from "node:assert/strict";
import test from "node:test";
import type { LinearConnection } from "./linear-types";
import { toolsOf, type ToolFacts } from "./tools";

const linear = (over: Partial<LinearConnection> = {}): LinearConnection => ({
  workspace: "Loopwork", team: { id: "t", key: "ENG", name: "Engineering" }, problem: null, isBroken: false, tellChannel: true, connectedAt: "2026-03-01T10:00:00Z", ...over,
});
const facts = (over: Partial<NonNullable<ToolFacts["horus"]>> = {}, slack: ToolFacts["slack"] = []): ToolFacts => ({
  horus: { linear: { connection: null }, github: { accounts: [], isIncluded: true }, ...over }, slack,
});
const said = (from: ToolFacts) => toolsOf(from).map(({ name, state, detail, action }) => [name, state, detail, action]);

test("each tool says whether it is connected and leads to where that is done", () => {
  assert.deepEqual(said(facts()), [["Linear", "none", "", "Set up"], ["GitHub", "none", "", "Set up"], ["Slack", "none", "", "Set up"]]);
  assert.deepEqual(toolsOf(facts()).map(({ href }) => href), ["/app/horus#linear", "/app/horus#github", "/app/alerts"]);
  assert.deepEqual(said(facts({ linear: { connection: linear() }, github: { accounts: ["loopwork"], isIncluded: true } }, [{ name: "#incidents", enabled: true }])), [
    ["Linear", "connected", "Loopwork, team Engineering", "Open settings"],
    ["GitHub", "connected", "loopwork", "Open settings"],
    ["Slack", "connected", "#incidents", "Open settings"],
  ]);
});

test("a connection that does nothing yet is not called connected", () => {
  assert.deepEqual(said(facts({ linear: { connection: linear({ team: null }) } }))[0], ["Linear", "attention", "Loopwork, no team chosen yet", "Choose a team"]);
  assert.deepEqual(said(facts({ linear: { connection: linear({ problem: "Connect it again.", isBroken: true }) } }))[0], ["Linear", "attention", "Connect it again.", "Open settings"]);
  assert.deepEqual(said(facts({}, [{ name: "#incidents", enabled: false }]))[2], ["Slack", "attention", "#incidents, turned off", "Open settings"]);
});

test("what this server or this workspace does not have is not offered", () => {
  assert.deepEqual(toolsOf({ horus: null, slack: [] }).map(({ name }) => name), ["Slack"]);
  assert.doesNotMatch(JSON.stringify(toolsOf({ horus: null, slack: [] })), /Horus/);
  assert.deepEqual(toolsOf(facts({ linear: null, github: null })).map(({ name }) => name), ["Slack"]);
  const [, github] = toolsOf(facts({ github: { accounts: [], isIncluded: false } }));
  assert.deepEqual([github.blurb, github.action], ["Horus can't prepare fixes in your workspace yet.", "Open Horus"]);
});

test("a long list of channels is cut and counted", () => {
  const channels = ["#a", "#b", "#c", "#d", "#e"].map((name) => ({ name, enabled: name !== "#e" }));
  assert.equal(toolsOf(facts({}, channels))[2].detail, "#a, #b, #c and 1 more");
});
