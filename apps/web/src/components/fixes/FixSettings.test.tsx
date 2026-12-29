import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { beforeEach, test } from "node:test";
import type { FixesPage } from "@/lib/fix-types";
import type { Choice } from "./FixSettings";

// run with: npx tsx --conditions react-server --test src/components/fixes/FixSettings.test.tsx
//
// The GitHub panel, from its props to its words and buttons. The runner's React has no state and no
// context, so the two hooks and the parts that need them are replaced here, the panel's own
// functions are called as they are, and a click is a call of the button's `onClick`.
type Element = { type: unknown; props: Record<string, unknown> & { children?: unknown } };
type Answer = { ok: true; url?: string } | { ok: false; problem: string };

let calls: unknown[][] = [];
let answer: Answer = { ok: true };
const action = (name: string) => async (...args: unknown[]) => {
  calls.push([name, ...args]);
  return answer;
};
const run = async (work: () => Promise<Answer>, done: (answer: Answer) => void = () => calls.push(["drawn again"])) => {
  const answered = await work();
  if (answered.ok) done(answered);
  else calls.push(["said", answered.problem]);
};

type Load = (request: string, ...rest: unknown[]) => unknown;
const loader = Module as unknown as { _load: Load };
const load = loader._load;
loader._load = function (request, ...rest) {
  if (request === "react") return { ...(load.call(this, request, ...rest) as object), useId: () => "id" };
  if (request === "next/link") return { __esModule: true, default: "a" };
  if (request === "next/navigation") return { useRouter: () => ({ replace: (href: string) => calls.push(["to", href]) }) };
  if (request === "./actions") return new Proxy({}, { get: (_, name) => action(String(name)) });
  if (request === "./parts") {
    return {
      Panel: ({ children }: { children: unknown }) => children,
      Problem: () => null,
      CopyButton: () => null,
      useFixAction: () => ({ run, pending: false, problem: "" }),
    };
  }
  return load.call(this, request, ...rest);
};
const { FixSettings } = createRequire(__filename)("./FixSettings") as typeof import("./FixSettings");
(globalThis as { window?: unknown }).window = { location: { assign: (url: string) => calls.push(["away to", url]) } };

/** Every element and text that comes out, in order. Of the settings, only the GitHub panel is drawn, and the others where a test asks for them. */
let left = ["Channel", "Linear", "Slack"];
function drawn(node: unknown, out: (Element | string)[] = []): (Element | string)[] {
  if (typeof node === "string" || typeof node === "number") out.push(String(node));
  else if (Array.isArray(node)) for (const child of node) drawn(child, out);
  else if (node && typeof node === "object") {
    const element = node as Element;
    if (typeof element.type === "function") {
      if (!left.includes(element.type.name)) drawn((element.type as (props: object) => unknown)(element.props), out);
    } else {
      out.push(element);
      drawn(element.props.children, out);
    }
  }
  return out;
}
const words = (parts: (Element | string)[]) => parts.filter((part) => typeof part === "string").join("").replace(/\s+/g, " ");
const show = (page: Partial<FixesPage>, choice: Choice | null, notice: string | null = null) => {
  const all = drawn(
    FixSettings({
      page: {
        requests: [], settings: { watching: false, channelId: null, checkedAt: null }, channels: [], environments: [], unnamedServices: [], connections: [], linear: null, slack: null,
        fixer: "ready", allowance: { monthly: null, used: 0 }, isOwner: true, ...page,
      },
      demo: false,
      notice,
      choice,
      linearNotice: null,
      slackNotice: null,
    }),
  );
  const buttons = new Map(all.flatMap((part) => (typeof part === "object" && part.type === "button" ? [[words(drawn(part.props.children)), part.props.onClick as () => unknown] as const] : [])));
  return { text: words(all), buttons, press: async (label: string) => (buttons.get(label) ?? assert.fail(`no button ${label}`))() };
};

const CONNECTED = { id: "git_1", account: "demo", connectedAt: "2026-08-09T12:00:00.000Z" };
const demo = { installationId: "1001", account: "demo", problem: null, isConnected: false };
const other = { installationId: "1002", account: "other", problem: "You cannot write to all of it.", isConnected: false };

beforeEach(() => {
  left = ["Channel", "Linear", "Slack"];
  calls = [];
  answer = { ok: true };
});

test("without a choice there is one way to connect", async () => {
  answer = { ok: true, url: "https://github.example.test/who" };
  const none = show({}, null, "GitHub is connected.");
  assert.deepEqual([...none.buttons.keys()], ["Connect GitHub"]);
  assert.match(none.text, /GitHub is connected\./);
  await none.press("Connect GitHub");
  assert.deepEqual(calls, [["connectGitHub"], ["away to", "https://github.example.test/who"]]);
  const connected = show({ connections: [CONNECTED] }, null);
  assert.deepEqual([...connected.buttons.keys()], ["Disconnect", "Connect another account"]);
  assert.match(connected.text, /The app stays installed on GitHub until you remove it there/);
  assert.doesNotMatch(none.text, /stays installed/);
});

test("each account is a button, or says why it cannot be one", async () => {
  const { text, buttons, press } = show({}, { token: "sealed", accounts: [demo, other] });
  assert.deepEqual([...buttons.keys()], ["Connect demo", "Another account on GitHub"]);
  assert.match(text, /Which GitHub account should this workspace use\?/);
  assert.match(text, /otherYou cannot write to all of it\./);
  await press("Connect demo");
  assert.deepEqual(calls, [["chooseGitHub", "sealed", "1001"], ["to", "/app/horus?github=connected#github"]]);
  calls = [];
  answer = { ok: false, problem: "This list of accounts is too old." };
  await press("Connect demo");
  assert.deepEqual(calls.at(-1), ["said", "This list of accounts is too old."]);
});

test("an account that is connected says so, and another one can be added on GitHub", async () => {
  answer = { ok: true, url: "https://github.example.test/install" };
  const { text, buttons, press } = show({ connections: [CONNECTED] }, { token: "sealed", accounts: [{ ...demo, isConnected: true }, other] });
  assert.deepEqual([...buttons.keys()], ["Disconnect", "Another account on GitHub"]);
  assert.match(text, /demoConnected already\./);
  assert.match(text, /No account is left to connect here/);
  await press("Another account on GitHub");
  assert.deepEqual(calls, [["installOnGitHub"], ["away to", "https://github.example.test/install"]]);
});

test("nobody but an owner sees the accounts, and nobody does without a GitHub App", () => {
  for (const page of [{ isOwner: false }, { fixer: "not_connected" }] as const) {
    const { text, buttons } = show(page, { token: "sealed", accounts: [demo] });
    assert.doesNotMatch(text, /demo|Another account/);
    assert.equal(buttons.size, 0);
  }
});

test("what the channel hears is said as it is, with tickets and without", () => {
  left = ["Linear", "Slack"];
  const linear = { workspace: "demo", team: { id: "t2", key: "ENG", name: "Engineering" }, problem: null, isBroken: false, tellChannel: true, connectedAt: "2026-08-09T12:00:00.000Z" };
  const only = /in this channel\. All others wait on this page\./;
  for (const page of [{ linear: null }, { linear: { connection: null } }, { linear: { connection: { ...linear, team: null } } }, { linear: { connection: { ...linear, tellChannel: false } } }]) assert.match(show(page, null).text, only);
  const { text } = show({ linear: { connection: linear } }, null);
  assert.match(text, /in this channel\. A channel in Slack also gets a message when a ticket in Linear is made, done or cancelled\./);
  assert.doesNotMatch(text, /wait on this page/);
});

test("where Horus posts everything in Slack, the page is not the only place", () => {
  left = ["Linear", "Slack"];
  const slack = { connection: { team: "demo", channel: "#horus", problem: null, isBroken: false, connectedAt: "2026-08-09T12:00:00.000Z" }, isLinked: true, linkedOwners: 1 };
  for (const isOwner of [true, false]) {
    assert.match(show({ isOwner, slack: { connection: null, isLinked: false, linkedOwners: 0 } }, null).text, /All others wait on this page\..*no channel, only this page/i);
    const { text } = show({ isOwner, slack }, null);
    assert.match(text, /in this channel\. +no channel/i);
    assert.doesNotMatch(text, /this page/);
  }
});

test("a workspace that can't have Horus in Slack hears nothing of it", () => {
  left = [];
  assert.doesNotMatch(show({}, null).text, /Slack/);
  assert.match(show({ slack: { connection: null, isLinked: false, linkedOwners: 0 } }, null).text, /can be posted in a Slack channel/);
});
