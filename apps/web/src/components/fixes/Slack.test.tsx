import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { beforeEach, test } from "node:test";
import type { SlackConnection } from "@/lib/slack-types";

// run with: npx tsx --conditions react-server --test src/components/fixes/Slack.test.tsx
//
// The Slack panel, from its props to its words and buttons, drawn the way `Linear.test.tsx` draws
// the one about Linear.
type Element = { type: unknown; props: Record<string, unknown> & { children?: unknown } };
type Answer = { ok: true } & Record<string, unknown> | { ok: false; problem: string };

let calls: unknown[][] = [];
let answers: Record<string, Answer> = {};
const run = async (work: () => Promise<Answer>, done: (answer: Answer) => void = () => calls.push(["drawn again"])) => {
  const answered = await work();
  if (answered.ok) done(answered);
  else calls.push(["said", answered.problem]);
};

type Load = (request: string, ...rest: unknown[]) => unknown;
const loader = Module as unknown as { _load: Load };
const load = loader._load;
loader._load = function (request, ...rest) {
  if (request === "next/navigation") return { useRouter: () => ({ replace: (href: string) => calls.push(["to", href]) }) };
  if (request === "./actions") {
    return new Proxy({}, {
      get: (_, name) => async (...args: unknown[]) => {
        calls.push([name, ...args]);
        return answers[String(name)] ?? { ok: true };
      },
    });
  }
  if (request === "./parts") return { Panel: ({ children }: { children: unknown }) => children, Problem: () => null, useFixAction: () => ({ run, pending: false, problem: "" }) };
  return load.call(this, request, ...rest);
};
const requireHere = createRequire(__filename);
const { Slack } = requireHere("./Slack") as typeof import("./Slack");
const { fromSlack } = requireHere("./words") as typeof import("./words");
(globalThis as { window?: unknown }).window = { location: { assign: (url: string) => calls.push(["away to", url]) } };

function drawn(node: unknown, out: (Element | string)[] = []): (Element | string)[] {
  if (typeof node === "string" || typeof node === "number") out.push(String(node));
  else if (Array.isArray(node)) for (const child of node) drawn(child, out);
  else if (node && typeof node === "object") {
    const element = node as Element;
    if (typeof element.type === "function") return drawn((element.type as (props: object) => unknown)(element.props), out);
    out.push(element);
    drawn(element.props.children, out);
  }
  return out;
}
const words = (parts: (Element | string)[]) => parts.filter((part) => typeof part === "string").join("").replace(/\s+/g, " ");
type Props = Parameters<typeof Slack>[0];
const show = (connection: SlackConnection | null, { isLinked = false, linkedOwners = 0, ...over }: Partial<Omit<Props, "panel"> & Props["panel"]> = {}) => {
  const all = drawn(Slack({ panel: { connection, isLinked, linkedOwners }, channel: null, fixer: "ready", isOwner: true, demo: false, notice: null, ...over }));
  const buttons = new Map(all.flatMap((part) => (typeof part === "object" && part.type === "button" ? [[words(drawn(part.props.children)), part.props.onClick as () => unknown] as const] : [])));
  return { text: words(all), buttons: [...buttons.keys()], press: async (label: string) => (buttons.get(label) ?? assert.fail(`no button ${label}`))() };
};

const CONNECTED: SlackConnection = { team: "demo", channel: "#horus", problem: null, isBroken: false, connectedAt: "2026-08-09T12:00:00.000Z" };
const BROKEN = { ...CONNECTED, isBroken: true, problem: "Slack doesn't accept the connection any more. Connect Slack again." };
const REFUSED = { ...CONNECTED, problem: "Horus can't write in this channel." };

beforeEach(() => {
  calls = [];
  answers = {};
});

test("before connecting it says what goes to Slack, who can answer there and what stays here", async () => {
  answers.connectSlack = { ok: true, url: "https://slack.example.test/authorize" };
  const { text, buttons, press } = show(null);
  for (const said of [
    "in a Slack channel that you choose", "the ticket and the Slack account that answered there", "obstack sends no log lines and no code, and it can't read your messages", "Everybody in the channel sees what Horus posts",
    "Only an owner who has linked their Slack account can answer there", "Reading the change and opening the pull request stay here",
  ]) assert.ok(text.includes(said), said);
  assert.deepEqual(buttons, ["Connect Slack"]);
  await press("Connect Slack");
  assert.deepEqual(calls, [["connectSlack"], ["away to", "https://slack.example.test/authorize"]]);
});

test("connected, it says where, and an owner links their own account or unlinks it", async () => {
  answers.linkSlack = { ok: true, url: "https://slack.example.test/who" };
  const none = show(CONNECTED, { notice: "Slack is connected." });
  assert.match(none.text, /^Slack is connected\..*Every new request is posted in #horus.*#horus in demo connected 2026-08-09.*No owner has linked their Slack account yet, so nobody can answer in Slack\./);
  assert.deepEqual(none.buttons, ["Disconnect", "Choose another channel", "Link my Slack account"]);
  await none.press("Link my Slack account");
  assert.deepEqual(calls, [["linkSlack"], ["away to", "https://slack.example.test/who"]]);
  calls = [];
  const mine = show(CONNECTED, { isLinked: true, linkedOwners: 2 });
  assert.match(mine.text, /2 owners have linked their Slack accounts\..*Your Slack account is linked\./);
  assert.deepEqual(mine.buttons, ["Disconnect", "Choose another channel", "Unlink"]);
  await mine.press("Unlink");
  assert.deepEqual(calls, [["unlinkSlack"], ["drawn again"]]);
});

test("a channel that Horus can't write in can be tried again, and a broken connection only made again", async () => {
  const refused = show(REFUSED);
  assert.match(refused.text, /Horus can't write in this channel\./);
  assert.deepEqual(refused.buttons, ["Disconnect", "Try again", "Choose another channel", "Link my Slack account"]);
  answers.trySlackAgain = { ok: false, problem: "Not yet." };
  await refused.press("Try again");
  assert.deepEqual(calls, [["trySlackAgain"], ["said", "Not yet."]]);
  const broken = show(BROKEN, { isLinked: true, linkedOwners: 1 });
  assert.match(broken.text, /doesn't accept the connection any more/);
  assert.deepEqual(broken.buttons, ["Disconnect", "Connect Slack again"]);
});

test("the answer to disconnecting says whether it is over in Slack too", async () => {
  for (const [confirmed, word] of [[true, "disconnected"], [false, "unconfirmed"]] as const) {
    calls = [];
    answers.disconnectSlack = { ok: true, confirmed };
    await show(CONNECTED).press("Disconnect");
    assert.deepEqual(calls, [["disconnectSlack"], ["to", `/app/horus?slack=${word}#slack`]]);
    assert.ok(fromSlack(word));
  }
});

test("a second channel for urgent requests is said, and so is a Horus that can't prepare fixes", () => {
  const channel = { id: "c1", name: "#incidents", isSlack: true };
  assert.match(show(CONNECTED, { channel }).text, /Urgent ones are announced in #incidents too/);
  for (const other of [show(CONNECTED), show(CONNECTED, { channel: { ...channel, isSlack: false } }), show(null, { channel })]) assert.doesNotMatch(other.text, /#incidents|Urgent/);
  for (const [fixer, isSaid] of [["ready", false], ["scripted", false], ["not_connected", true], ["not_included", true], ["used_up", true]] as const) {
    // Where no message asks for an answer, nothing says that an owner can give one, and there is no account to link.
    for (const { text, buttons } of [show(null, { fixer }), show(CONNECTED, { fixer })]) {
      assert.equal(text.includes("The buttons for an answer are there when Horus can prepare fixes here."), isSaid, fixer);
      if (isSaid) assert.doesNotMatch(text, /can (say yes or no|answer) there|so nobody can answer/, fixer);
      if (isSaid) assert.ok(!buttons.includes("Link my Slack account"), fixer);
    }
  }
});

test("everybody can read it, and only an owner has a button", () => {
  for (const connection of [null, CONNECTED, REFUSED, BROKEN]) {
    const { text, buttons } = show(connection, { isOwner: false, linkedOwners: 1 });
    assert.deepEqual(buttons, []);
    assert.ok(text.includes(connection ? "#horus in demo" : "Not connected."));
    if (connection?.problem) assert.ok(text.includes(connection.problem));
  }
  assert.match(show(CONNECTED, { isOwner: false, linkedOwners: 1 }).text, /1 owner has linked their Slack account\./);
  // Somebody who was an owner when they linked it can take their account back.
  const former = show(CONNECTED, { isOwner: false, isLinked: true });
  assert.match(former.text, /Your Slack account is linked, but only an owner can answer\./);
  assert.deepEqual(former.buttons, ["Unlink"]);
});

test("an address says only what is known here", () => {
  for (const wrong of [undefined, "", "x", "__proto__", "toString", ["connected"], "<b>"]) assert.equal(fromSlack(wrong), null);
  for (const word of ["connected", "unsaid", "linked", "not_owner", "expired", "declined", "failed", "team_taken", "account_taken", "other_team"]) assert.ok(fromSlack(word), word);
});
