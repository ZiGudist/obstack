import assert from "node:assert/strict";
import Module, { createRequire } from "node:module";
import { beforeEach, test } from "node:test";
import type { LinearConnection } from "@/lib/linear-types";

// run with: npx tsx --conditions react-server --test src/components/fixes/Linear.test.tsx
//
// The Linear panel, from its props to its words and buttons, drawn the way `FixSettings.test.tsx`
// draws the one about GitHub.
type Element = { type: unknown; props: Record<string, unknown> & { children?: unknown } };
type Answer = { ok: true } & Record<string, unknown> | { ok: false; problem: string };

let calls: unknown[][] = [];
let answers: Record<string, Answer> = {};
/** The one state that the panel has: the teams, once somebody asked for them. */
let teams: unknown = null;
const run = async (work: () => Promise<Answer>, done: (answer: Answer) => void = () => calls.push(["drawn again"])) => {
  const answered = await work();
  if (answered.ok) done(answered);
  else calls.push(["said", answered.problem]);
};

type Load = (request: string, ...rest: unknown[]) => unknown;
const loader = Module as unknown as { _load: Load };
const load = loader._load;
loader._load = function (request, ...rest) {
  if (request === "react") return { ...(load.call(this, request, ...rest) as object), useId: () => "id", useState: () => [teams, (next: unknown) => (teams = next)] };
  if (request === "next/navigation") return { useRouter: () => ({ replace: (href: string) => calls.push(["to", href]), refresh: () => calls.push(["drawn again"]) }) };
  // Drawing icons needs a browser's React.
  if (request === "lucide-react") return {};
  if (request === "./actions") {
    return new Proxy({}, {
      get: (_, name) => async (...args: unknown[]) => {
        calls.push([name, ...args]);
        return answers[String(name)] ?? { ok: true };
      },
    });
  }
  if (request === "./parts") return { ...(load.call(this, request, ...rest) as object), Panel: ({ children }: { children: unknown }) => children, Problem: () => null, useFixAction: () => ({ run, pending: false, problem: "" }) };
  return load.call(this, request, ...rest);
};
const requireHere = createRequire(__filename);
const { Linear } = requireHere("./Linear") as typeof import("./Linear");
const { Ticket } = requireHere("./parts") as typeof import("./parts");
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
type Channel = Parameters<typeof Linear>[0]["channel"];
const show = (connection: LinearConnection | null, { isOwner = true, notice = null as string | null, channel = null as Channel } = {}) => {
  const all = drawn(Linear({ connection, channel, isOwner, demo: false, notice }));
  const elements = all.filter((part) => typeof part === "object");
  const buttons = new Map(elements.filter(({ type }) => type === "button").map(({ props }) => [words(drawn(props.children)), props.onClick as () => unknown] as const));
  const select = elements.find(({ type }) => type === "select")?.props;
  return { text: words(all), buttons: [...buttons.keys()], select, press: async (label: string) => (buttons.get(label) ?? assert.fail(`no button ${label}`))() };
};

const ENG = { id: "t2", key: "ENG", name: "Engineering" };
const CONNECTED: LinearConnection = { workspace: "demo", team: ENG, problem: null, isBroken: false, tellChannel: true, connectedAt: "2026-08-09T12:00:00.000Z" };

beforeEach(() => {
  calls = [];
  answers = {};
  teams = null;
});

test("before connecting it says who has to approve, what goes to Linear and what obstack can read", async () => {
  answers.connectLinear = { ok: true, url: "https://linear.example.test/authorize" };
  const { text, buttons, press } = show(null);
  for (const said of ["A Linear admin has to approve this", "obstack adds no log lines, code or names of people.", "can then read what its app may see", "the status of these tickets", "everybody in this workspace can also ask obstack's agent about the tickets of the team you choose"]) assert.ok(text.includes(said), said);
  assert.deepEqual(buttons, ["Connect Linear"]);
  await press("Connect Linear");
  assert.deepEqual(calls, [["connectLinear"], ["away to", "https://linear.example.test/authorize"]]);
});

test("without a team there is one thing to do, and the list comes when it is asked for", async () => {
  answers.listLinearTeams = { ok: true, teams: [ENG] };
  const none = show({ ...CONNECTED, team: null }, { notice: "Linear is connected." });
  assert.match(none.text, /^Linear is connected\./);
  assert.deepEqual([none.buttons, calls], [["Disconnect", "Choose a team"], []]);
  await none.press("Choose a team");
  const { select, text } = show({ ...CONNECTED, team: null });
  assert.match(text, /Engineering \(ENG\)/);
  assert.equal(select!.value, "");
  calls = [];
  (select!.onChange as (event: object) => void)({ target: { value: "t2" } });
  await new Promise(setImmediate);
  assert.deepEqual([calls, teams], [[["chooseLinearTeam", "t2"], ["drawn again"]], null]);
});

test("an app that sees no team says where to change that", () => {
  teams = [];
  assert.match(show({ ...CONNECTED, team: null }).text, /obstack sees no team in Linear/);
});

test("with a team it says where tickets go", () => {
  const { text, buttons } = show(CONNECTED);
  assert.match(text, /Every new request gets a ticket in the team Engineering, and its status shows here/);
  assert.match(text, /demo connected 2026-08-09/);
  assert.deepEqual(buttons, ["Disconnect", "Choose another team"]);
});

test("a connection that Linear refuses can only be connected again or taken away", () => {
  const broken = show({ ...CONNECTED, isBroken: true, problem: "Linear doesn't accept the connection any more. Connect it again." });
  assert.match(broken.text, /doesn't accept the connection any more/);
  assert.deepEqual(broken.buttons, ["Disconnect", "Connect Linear again"]);
  const refused = show({ ...CONNECTED, problem: "Linear took no ticket." });
  assert.deepEqual([refused.buttons, refused.text.includes("Linear took no ticket.")], [["Disconnect", "Choose another team"], true]);
});

test("the answer to disconnecting says whether it is over in Linear too", async () => {
  for (const [confirmed, word] of [[true, "disconnected"], [false, "unconfirmed"]] as const) {
    calls = [];
    answers.disconnectLinear = { ok: true, confirmed };
    await show(CONNECTED).press("Disconnect");
    assert.deepEqual(calls, [["disconnectLinear"], ["to", `/app/horus?linear=${word}#linear`]]);
  }
});

test("messages are for the Slack channel that is chosen, and an owner turns them off and on", async () => {
  const channel = { id: "c1", name: "#incidents", isSlack: true };
  assert.match(show(CONNECTED).text, /For that, choose a Slack channel under “Urgent requests”/);
  const pager = show(CONNECTED, { channel: { ...channel, isSlack: false } });
  assert.match(pager.text, /is not in Slack, so it gets none/);
  assert.deepEqual(pager.buttons, ["Disconnect", "Choose another team"]);
  for (const [tellChannel, said, label] of [[true, "#incidents gets a message when a ticket is made, done or cancelled.", "Turn off messages"], [false, "#incidents gets no messages about tickets.", "Turn on messages"]] as const) {
    calls = [];
    const { text, buttons, press } = show({ ...CONNECTED, tellChannel }, { channel });
    assert.ok(text.includes(said));
    assert.deepEqual(buttons, ["Disconnect", "Choose another team", label]);
    await press(label);
    assert.deepEqual(calls, [["setLinearMessages", !tellChannel], ["drawn again"]]);
    assert.deepEqual([show({ ...CONNECTED, tellChannel }, { channel, isOwner: false }).buttons, show({ ...CONNECTED, tellChannel }, { channel, isOwner: false }).text.includes(said)], [[], true]);
  }
  for (const connection of [null, { ...CONNECTED, team: null }, { ...CONNECTED, isBroken: true }]) assert.doesNotMatch(show(connection, { channel }).text, /#incidents|Slack/, "there are no tickets to tell about");
});

test("everybody can read it, and only an owner has a button", () => {
  for (const connection of [null, CONNECTED, { ...CONNECTED, team: null }, { ...CONNECTED, isBroken: true, problem: "It is over." }]) {
    const { text, buttons, select } = show(connection, { isOwner: false });
    assert.deepEqual([buttons, select], [[], undefined]);
    if (connection?.problem) assert.match(text, /It is over\./);
  }
  assert.match(show({ ...CONNECTED, team: null }, { isOwner: false }).text, /An owner of this workspace has to choose the team/);
});

test("a ticket is a link only when its address is Linear's, and says no status that nobody knows", () => {
  const ticket = (over = {}) => drawn(Ticket({ ticket: { identifier: "ENG-12", url: "https://linear.app/demo/issue/ENG-12", status: "In Progress", ...over } }));
  const link = (parts: ReturnType<typeof ticket>) => parts.filter((part) => typeof part === "object").find(({ type }) => type === "a")?.props;
  assert.equal(words(ticket()), "ENG-12 · In Progress");
  assert.deepEqual([link(ticket())!.href, link(ticket())!["aria-label"]], ["https://linear.app/demo/issue/ENG-12", "ENG-12 in Linear"]);
  assert.equal(words(ticket({ status: null })), "ENG-12");
  for (const url of [null, "javascript:alert(1)", "https://example.test/linear.app"]) assert.deepEqual([link(ticket({ url })), words(ticket({ url }))], [undefined, "ENG-12 · In Progress"]);
});
