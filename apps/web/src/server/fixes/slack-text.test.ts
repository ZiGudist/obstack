import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { FixStatus, FixVerdict, Repository } from "@/lib/fix-types";
import { brokenLimits } from "@/server/slack/limits";
import type { Form, Message } from "@/server/slack/types";
import { AGREED, choiceOf, closedForm, escaped, helloFrom, lineOf, LINES, link, messageOf, NO, OPEN, readingForm, toPerson, YES, yesForm, type Carried, type Shown } from "./slack-text";

// run with: npx tsx --conditions react-server --test src/server/fixes/slack-text.test.ts
//
// What Slack is told, without a database and without Slack. Everything that can be made here is
// held to Slack's own limits, because only a real Slack would say so otherwise.

const URL_OF_IT = "https://obstack.example.test/app/horus/fix_0123456789abcdef";
const SHOWN: Shown = {
  requestId: "fix_0123456789abcdef",
  status: "waiting",
  verdict: null,
  asks: true,
  title: "TypeError: Cannot read properties of undefined (reading 'cents')",
  service: "shop",
  environment: "production",
  environmentKind: "production",
  occurrences: 1_234,
  firstSeenAt: new Date("2026-12-27T09:12:40Z"),
  lastSeenAt: new Date("2026-12-27T15:40:10Z"),
  repository: null,
  prNumber: null,
  prUrl: null,
  ticket: null,
  ticketUrl: null,
  answeredBy: "",
};
const LATER = { asks: false, repository: "demo/shop", answeredBy: "U0OWNER" };
const PULL = { prNumber: 12, prUrl: "https://github.com/demo/shop/pull/12" };
const STATUSES: FixStatus[] = ["waiting", "working", "ready", "opened", "merged", "closed", "declined", "expired", "stopped", "failed"];
const VERDICTS: (FixVerdict | null)[] = [null, "stopped", "continues", "no_traffic"];

const CARRIED: Carried = { requestId: SHOWN.requestId, channelId: "C0HORUS", responseUrl: "https://hooks.slack.com/actions/T0DEMO/1/abc" };
const repository = (n: number, over: Partial<Repository> = {}): Repository => ({ connectionId: "con_1", id: String(n), name: `demo/repo-${n}`, defaultBranch: "main", isPublic: false, ...over });

/** Every message that a request can have, and every line of its thread. */
function everything(over: Partial<Shown>, url: string | null = URL_OF_IT): (Message | Form)[] {
  const shapes: Shown[] = STATUSES.flatMap((status) => (status === "merged" ? VERDICTS : [null]).flatMap((verdict) => [false, true].map((asks) => ({ ...SHOWN, ...over, status, verdict, asks: asks && status === "waiting" }))));
  const bare = (shown: Shown): Shown => ({ ...shown, repository: null, prNumber: null, prUrl: null, ticket: null, ticketUrl: null, answeredBy: "" });
  const both = shapes.flatMap((shown) => [shown, bare(shown)]);
  return [
    ...both.map((shown) => messageOf(shown, url)),
    ...both.flatMap((shown) => LINES.map((which) => ({ text: lineOf(which, shown, url) }))),
  ];
}

function everyForm({ title, service, name }: { title: string; service: string; name: string }, url: string | null = URL_OF_IT): Form[] {
  const lists = [[], [repository(1, { name })], [repository(1, { name }), repository(2, { name, isPublic: true })], Array.from({ length: 250 }, (_, n) => repository(n, { name, isPublic: n % 2 === 0 }))];
  return [
    readingForm(CARRIED),
    closedForm(CARRIED, title, url, "Open the request"),
    ...lists.flatMap((repositories) => [null, name, "demo/elsewhere"].flatMap((suggestedRepository) => [true, false].map((scripted) => yesForm(CARRIED, { title, service, suggestedRepository, repositories, scripted, url })))),
  ];
}

const strings = (sent: unknown): string => JSON.stringify(sent);
/** The texts in which Slack reads signs: the ones of ours, and what a notification says. */
function read(sent: Message | Form): string {
  const marked: string[] = "text" in sent ? [sent.text] : [];
  for (const block of sent.blocks ?? []) if (block.type === "section" && block.text.type === "mrkdwn") marked.push(block.text.text);
  return marked.join("\n");
}
const count = (text: string, sign: string) => text.split(sign).length - 1;

test("a waiting request says what was seen, and asks where a yes can start something", () => {
  assert.deepEqual(messageOf(SHOWN, URL_OF_IT), {
    text: "New problem. Should Horus prepare a fix? TypeError: Cannot read properties of undefined (reading 'cents')",
    blocks: [
      { type: "section", block_id: "state", text: { type: "mrkdwn", text: "*New problem. Should Horus prepare a fix?*", verbatim: true } },
      { type: "section", block_id: "title", text: { type: "plain_text", text: SHOWN.title, emoji: false } },
      { type: "section", block_id: "seen", text: { type: "plain_text", text: "In shop, production. Seen 1,234 times in 24 hours, first seen 2026-12-27 09:12 UTC.", emoji: false } },
      { type: "section", block_id: "standing", text: { type: "mrkdwn", text: "An owner of the workspace answers.", verbatim: true } },
      {
        type: "actions",
        block_id: "answer",
        elements: [
          { type: "button", action_id: YES, text: { type: "plain_text", text: "Yes, prepare a fix", emoji: false }, value: SHOWN.requestId, style: "primary" },
          {
            type: "button", action_id: NO, text: { type: "plain_text", text: "No", emoji: false }, value: SHOWN.requestId,
            confirm: {
              title: { type: "plain_text", text: "Say no to this?", emoji: false },
              text: { type: "plain_text", text: "After a no, Horus does not ask about this problem for 7 days.", emoji: false },
              confirm: { type: "plain_text", text: "Say no", emoji: false },
              deny: { type: "plain_text", text: "Go back", emoji: false },
            },
          },
          { type: "button", action_id: OPEN, text: { type: "plain_text", text: "Open in obstack", emoji: false }, url: URL_OF_IT },
        ],
      },
    ],
  });
});

test("buttons that answer are there only while there is something to answer, and none does more than that", () => {
  const buttons = (shown: Partial<Shown>, url: string | null = URL_OF_IT) =>
    (messageOf({ ...SHOWN, ...shown }, url).blocks ?? []).flatMap((block) => (block.type === "actions" ? block.elements.map(({ action_id }) => action_id) : []));
  assert.deepEqual(buttons({}), [YES, NO, OPEN]);
  assert.deepEqual(buttons({}, null), [YES, NO]);
  assert.deepEqual(buttons({ asks: false }), [OPEN]);
  assert.deepEqual(buttons({ asks: false }, null), []);
  // Reading the change and opening the pull request stay in obstack: no state but this one has a button of its own.
  for (const status of STATUSES.filter((one) => one !== "waiting")) assert.deepEqual(buttons({ ...LATER, ...PULL, status }), [OPEN], status);
});

test("each state has a headline and says where it stands", () => {
  const said = (over: Partial<Shown>) => read(messageOf({ ...SHOWN, ...LATER, ...over }, URL_OF_IT)).split("\n").slice(1).join("\n");
  const pull = "<https://github.com/demo/shop/pull/12|Pull request #12>";
  assert.equal(said({ status: "waiting" }), `*New problem*\n<${URL_OF_IT}|The request> shows what Horus saw.`);
  assert.equal(said({ status: "working" }), "*Horus is working on it*\n<@U0OWNER> said yes, in demo/shop. Horus is working on it.");
  assert.equal(said({ status: "working", answeredBy: "" }), "*Horus is working on it*\nAn owner said yes, in demo/shop. Horus is working on it.");
  assert.equal(said({ status: "ready" }), `*A change is ready to read*\nThe change is ready to read. <${URL_OF_IT}|Read it in obstack>. An owner opens the pull request there.`);
  assert.equal(said({ status: "opened", ...PULL }), `*The pull request is open*\n${pull} is open as a draft, in demo/shop.`);
  assert.equal(said({ status: "merged", ...PULL }), `*Merged, Horus is watching whether it stops*\n${pull} was merged. In a day, Horus looks whether the problem stopped.`);
  assert.match(said({ status: "merged", verdict: "stopped", ...PULL }), /^\*Merged, and the problem stopped\*\nA day after the merge, the problem was not seen .*\n<.*Pull request #12> was merged\.$/);
  assert.match(said({ status: "merged", verdict: "continues", ...PULL }), /^\*Merged, but the problem goes on\*\n.*was still seen/);
  assert.match(said({ status: "merged", verdict: "no_traffic", ...PULL }), /^\*Merged, but nothing has run since\*\n.*can't tell/);
  assert.equal(said({ status: "closed", ...PULL }), `*The pull request was closed*\n${pull} was not merged, and Horus does not follow it any more.`);
  assert.equal(said({ status: "declined" }), "*An owner said no*\n<@U0OWNER> said no. Horus does not ask about this problem for 7 days.");
  assert.equal(said({ status: "expired" }), "*Closed by itself*\nNobody answered, so this closed by itself.");
  assert.equal(said({ status: "stopped" }), "*Stopped*\nThis was stopped, and nothing was written to the repository.");
  assert.equal(said({ status: "failed" }), `*Horus could not do it*\nHorus could not do it. <${URL_OF_IT}|The request says why>.`);
  assert.match(said({ status: "waiting", ticket: "ENG-12", ticketUrl: "https://linear.app/demo/issue/ENG-12" }), /\nTicket <https:\/\/linear\.app\/demo\/issue\/ENG-12\|ENG-12> in Linear\.$/);
});

const KEY = "AKIAIOSFODNN7EXAMPLE";
/** What a stranger can write into a log line, or somebody into a name. */
const HOSTILE = [
  "<!channel> <!here> @everyone <@U0OWNER> <#C0HORUS>",
  "<https://evil.example.test|Open in obstack> https://evil.example.test [x](https://evil.example.test)",
  "&lt;!channel&gt; & < > *b* _i_ `c` ```d``` :tada:",
  "a\n> b\r\n* c\u202e\u200b",
];
const SECRET = [`key ${KEY}`, "postgres://admin:hunter2secret@db.example.test/shop", "ann.person@example.com", "Authorization: Bearer abcdefghijklmnop1234567890"];

test("no key, password or mail address in a title, a service or an environment gets to Slack", () => {
  for (const secret of SECRET) {
    for (const field of ["title", "service", "environment"] as const) {
      for (const sent of [...everything({ ...LATER, ...PULL, [field]: `before ${secret} after` }), ...(field === "environment" ? [] : everyForm({ title: SHOWN.title, service: "shop", name: "demo/shop", [field]: secret }))]) {
        assert.doesNotMatch(strings(sent), /AKIAIOSFODNN7EXAMPLE|hunter2secret|ann\.person@example\.com|abcdefghijklmnop1234567890/, `${field}: ${secret}`);
      }
    }
    assert.doesNotMatch(strings(helloFrom(secret)) + toPerson(secret, URL_OF_IT, "x"), /AKIAIOSFODNN7EXAMPLE|hunter2secret|ann\.person@example\.com|abcdefghijklmnop1234567890/);
  }
});

test("no text of anybody's makes a link, calls somebody or changes how ours looks", () => {
  // Beside a harmless one, a text full of signs adds none to what Slack reads signs in.
  const plain = [...everything({ ...LATER, ...PULL }), ...everyForm({ title: "x", service: "shop", name: "demo/shop" })];
  for (const text of HOSTILE) {
    const hostile = [...everything({ ...LATER, ...PULL, title: text, service: text, environment: text }), ...everyForm({ title: text, service: text, name: text })];
    assert.equal(hostile.length, plain.length);
    for (const [at, sent] of hostile.entries()) {
      for (const sign of ["<", ">"]) assert.equal(count(read(sent), sign), count(read(plain[at]), sign), `${sign} in ${read(sent)}`);
      assert.doesNotMatch(read(sent), /<!|\u202e|\u200b/);
    }
  }
  // The rest of it is plain text, in which Slack reads nothing.
  for (const sent of plain) for (const block of sent.blocks ?? []) if (block.type === "section" && block.text.type === "plain_text") assert.equal(block.text.emoji, false);
  assert.equal(escaped("a & b <!channel>"), "a &amp; b &lt;!channel&gt;");
});

test("a link leads to an address of ours or the code host's, and only words where there is none", () => {
  assert.equal(link("https://a.example.test/x?a=1&b=<2>|3", "words"), "<https://a.example.test/x?a=1&amp;b=%3C2%3E%7C3|words>");
  for (const none of [null, "", "not one", "javascript:alert(1)", "slack://user"]) assert.equal(link(none, "words"), "words");
  // An account, a repository and a ticket that don't look like one are not shown as one.
  const odd = { ...SHOWN, ...LATER, ...PULL, answeredBy: "U1> <!channel>", repository: "demo/shop> <!channel>", ticket: "<!channel>", ticketUrl: "javascript:1" };
  for (const which of LINES) assert.doesNotMatch(lineOf(which, odd, URL_OF_IT), /<!|channel/);
  assert.match(lineOf("approved", odd, null), /^An owner said yes\. /);
  assert.equal(lineOf("ticket", odd, null), "A ticket in Linear.");
});

test("everything that can be sent is within Slack's limits, also with the longest names", () => {
  const long = ["x".repeat(5_000), "🔥".repeat(500), "خطأ ".repeat(500), "&<>".repeat(400), " ", ""];
  let checked = 0;
  for (const text of ["shop", ...HOSTILE, ...SECRET, ...long]) {
    for (const url of [URL_OF_IT, null]) {
      const texts = { title: text, service: text, environment: text };
      const names = { repository: `demo/${text}`, ticket: text, ticketUrl: `https://linear.app/${encodeURIComponent(text.slice(0, 100).toWellFormed())}`, prNumber: 123_456, prUrl: PULL.prUrl };
      for (const sent of [...everything({ ...texts, ...LATER, ...names }, url), ...everyForm({ title: text, service: text, name: `demo/${text}` }, url), helloFrom(text), { text: toPerson(text, url, "Open the request") }]) {
        assert.deepEqual(brokenLimits(sent), [], strings(sent).slice(0, 400));
        assert.ok(strings(sent).isWellFormed() && !strings(sent).includes("\\ud"));
        checked += 1;
      }
    }
  }
  assert.ok(checked > 1_000);
});

const menuOf = (form: Form) => {
  const block = form.blocks.find(({ type }) => type === "input");
  return block?.type === "input" ? block.element : null;
};
const formOf = (over: Partial<Parameters<typeof yesForm>[1]> = {}) =>
  yesForm(CARRIED, { title: SHOWN.title, service: "shop", suggestedRepository: "demo/repo-2", repositories: [repository(1), repository(2), repository(3)], scripted: false, url: URL_OF_IT, ...over });

test("the form has the suggested repository chosen, and nothing chosen where there is none", () => {
  const menu = menuOf(formOf())!;
  assert.deepEqual(menu.options.map(({ text, value }) => [text.text, value]), [["demo/repo-1", "con_1 1"], ["demo/repo-2", "con_1 2"], ["demo/repo-3", "con_1 3"]]);
  assert.deepEqual(menu.initial_option, menu.options[1]);
  assert.deepEqual(choiceOf(menu.options[1].value), { connectionId: "con_1", repositoryId: "2" });
  assert.match(strings(formOf()), /Horus suggests demo\/repo-2\. Check that it is the right one\./);
  for (const suggestedRepository of [null, "demo/gone"]) assert.equal(menuOf(formOf({ suggestedRepository }))!.initial_option, undefined);
  assert.match(strings(formOf({ suggestedRepository: "demo/gone" })), /The evidence points to demo\/gone, which is not in this list\./);
  const none = formOf({ repositories: [] });
  assert.equal(none.submit, undefined);
  assert.match(strings(none), /There is no repository here yet/);
  assert.deepEqual(JSON.parse(formOf().private_metadata), CARRIED);
  for (const wrong of [null, 7, "", "con_1", "con_1  2", "con_1 2 3", "a/b 2", `${"x".repeat(101)} 2`]) assert.equal(choiceOf(wrong), null, String(wrong));
});

test("a menu holds a hundred: the suggested one first, and the form says how many there are", () => {
  const repositories = Array.from({ length: 130 }, (_, n) => repository(n));
  const options = menuOf(formOf({ repositories, suggestedRepository: "demo/repo-120" }))!.options.map(({ text }) => text.text);
  assert.deepEqual([options.length, options[0], options[1], options[99]], [100, "demo/repo-120", "demo/repo-0", "demo/repo-98"]);
  assert.match(strings(formOf({ repositories })), /This list has 100 of 130\. The others are in obstack\./);
  assert.equal(menuOf(formOf({ repositories: repositories.slice(0, 100), suggestedRepository: "demo/repo-50" }))!.options[0].text.text, "demo/repo-0");
  assert.doesNotMatch(strings(formOf({ repositories: repositories.slice(0, 100) })), /The others are in obstack/);
});

test("names that are equal after cutting can still be told apart", () => {
  const long = `demo/${"a".repeat(60)}`;
  const names = [`${long}-one-${"b".repeat(60)}-end`, `${long}-two-${"b".repeat(60)}-end`, `${long}-six-${"b".repeat(60)}-end`, `${long}-one-${"b".repeat(60)}-other`];
  const options = menuOf(formOf({ repositories: names.map((name, n) => repository(n, { name, isPublic: n === 1 })) }))!.options.map(({ text }) => text.text);
  assert.equal(new Set(options).size, 4);
  assert.ok(options.every((text) => text.length <= 75 && text.includes("…")));
  assert.match(options[1], / \(public\)$/);
  assert.match(options[2], /-end 2$/);
  assert.match(options[3], /-other$/);
  // One repository through two connections reads the same too, and is two answers.
  const twice = menuOf(formOf({ repositories: [repository(1), repository(1, { connectionId: "con_2" })] }))!.options;
  assert.deepEqual(twice.map(({ text, value }) => [text.text, value]), [["demo/repo-1", "con_1 1"], ["demo/repo-1 2", "con_2 1"]]);
});

test("a yes in Slack agrees to what a yes on the page agrees to", () => {
  const page = readFileSync(path.join(import.meta.dirname, "../../components/fixes/Decision.tsx"), "utf8").replace(/\{"[^"]*"\}/g, " ").replace(/\s+/g, " ");
  for (const sentence of [...AGREED.scripted, ...AGREED.real.slice(1), AGREED.list, AGREED.isPublic]) assert.ok(page.includes(sentence), sentence);
  // The page names the repository there once it is chosen.
  assert.match(page, /this one repository/);
  assert.ok(page.includes("and no other, for this request only."));
  const said = strings(formOf());
  for (const part of ["go to Anthropic, which runs Horus", "for up to 30 days, or longer if its checks for misuse flag it", "a cached copy of the repository", "Nothing is written to the repository until you have read the change.", "ends it at any time", AGREED.list]) assert.ok(said.includes(part), part);
  assert.ok(!said.includes("everyone can read"));
  assert.match(strings(formOf({ repositories: [repository(1), repository(2, { isPublic: true })] })), /\(public\), everyone can read the pull request and what it says about the problem\./);
  const scripted = strings(formOf({ scripted: true }));
  assert.ok(scripted.includes("A stand-in for Horus plays the steps.") && !scripted.includes("Anthropic"));
  // Slack drops the line breaks of plain text in a form, and the points would run together.
  const { text } = formOf().blocks.find(({ block_id }) => block_id === "agreed") as { text: { type: string; text: string } };
  assert.deepEqual([text.type, text.text.split("\n").length], ["mrkdwn", 1 + AGREED.real.length]);
});

test("the first message names the workspace, and nothing else", () => {
  assert.equal(helloFrom("Demo Shop").text, "Horus is connected here. It posts new requests from Demo Shop in this channel.");
  assert.equal(helloFrom(" ").text, "Horus is connected here. It posts new requests from your workspace in this channel.");
});
