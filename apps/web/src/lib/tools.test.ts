import assert from "node:assert/strict";
import test from "node:test";
import type { LinearConnection } from "./linear-types";
import type { SlackConnection } from "./slack-types";
import { toolsOf, type ToolFacts } from "./tools";

const linear = (over: Partial<LinearConnection> = {}): LinearConnection => ({
  workspace: "Loopwork", team: { id: "t", key: "ENG", name: "Engineering" }, problem: null, isBroken: false, tellChannel: true, connectedAt: "2026-03-01T10:00:00Z", ...over,
});
const facts = (over: Partial<NonNullable<ToolFacts["horus"]>> = {}, slack: ToolFacts["slack"] = []): ToolFacts => ({
  horus: { linear: { connection: null }, github: { accounts: [], isIncluded: true }, slack: null, ...over }, slack,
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

test("Slack is connected through Horus as well as through a channel for alerts", () => {
  const connection: SlackConnection = { team: "Loopwork", channel: "#horus", problem: null, isBroken: false, connectedAt: "2026-03-01T10:00:00Z" };
  const slack = (over: Partial<SlackConnection> = {}, channels: ToolFacts["slack"] = []) => toolsOf(facts({ slack: { connection: { ...connection, ...over }, canAnswer: true } }, channels))[2];
  const { state, detail, href, action } = slack();
  assert.deepEqual([state, detail, href, action], ["connected", "#horus", "/app/horus#slack", "Open settings"]);
  assert.equal(slack({}, [{ name: "#incidents", enabled: true }, { name: "#horus", enabled: true }, { name: "#old", enabled: false }]).detail, "#horus, #incidents");
  // What needs somebody says so, whatever the other channels do.
  const broken = slack({ problem: "Connect Slack again.", isBroken: true }, [{ name: "#incidents", enabled: true }]);
  assert.deepEqual([broken.state, broken.detail, broken.href], ["attention", "Connect Slack again.", "/app/horus#slack"]);
  assert.match(slack().blurb, /an owner can answer/);
  assert.doesNotMatch(toolsOf(facts({ slack: { connection, canAnswer: false } }))[2].blurb, /answer/);
});

test("where Horus could post in Slack and doesn't yet, the card leads there beside the channels for alerts", () => {
  const slack = (requests: NonNullable<ToolFacts["horus"]>["slack"], channels: ToolFacts["slack"] = []) => toolsOf(facts({ slack: requests }, channels))[2];
  const open = { connection: null, canAnswer: false };
  const places = ({ href, action, also }: ReturnType<typeof slack>) => [[href, action], [also?.href, also?.action]];
  assert.deepEqual(places(slack(open)), [["/app/alerts", "Set up alerts"], ["/app/horus#slack", "Connect Horus to Slack"]]);
  assert.equal(slack(open).state, "none");
  const alerts = slack(open, [{ name: "#incidents", enabled: true }]);
  assert.deepEqual([alerts.state, alerts.detail, ...places(alerts)], ["connected", "#incidents", ["/app/alerts", "Open settings"], ["/app/horus#slack", "Connect Horus to Slack"]]);
  assert.equal(slack(null).also, undefined);
});
