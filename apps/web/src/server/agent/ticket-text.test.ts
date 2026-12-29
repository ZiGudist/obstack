import assert from "node:assert/strict";
import { test } from "node:test";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { MAX_TITLE } from "@/lib/linear-text";
import { ticketDraft } from "./ticket-text";

const APP = "https://obstack.example.test";
const TRACE = "/app/traces/4bf92f3577b34da6a3ce929d0e0e4736";
const TICKET = "https://linear.app/demo/issue/ENG-12/checkout-fails";
const BACKED = new Set([TRACE, "/app/issues/ab12?range=24h", TICKET, "https://evil.example/backed"]);
const draft = (description: string, app: string | null = APP) => ticketDraft({ title: "t", description }, BACKED, app).description;

test("links to what was read get the whole address, and every other one becomes words", () => {
  assert.equal(draft(`See [the run](${TRACE}), [alerts](/app/alerts?x=1) and [ENG-12](${TICKET}).`), `See [the run](${APP}${TRACE}), [alerts](${APP}/app/alerts?x=1) and [ENG-12](${TICKET}).`);
  assert.equal(draft(`[the run](${APP}${TRACE})`), `[the run](${APP}${TRACE})`, "the model may have written the whole address itself");
  assert.equal(draft(`[a](/app/traces/${"0".repeat(32)}), [b](https://evil.example/x), [c](https://evil.example/backed), [d](${APP}.evil.example/app/alerts)`), "a, b, c, d");
  assert.equal(draft(`[the run](${TRACE}) and [ENG-12](${TICKET})`, null), `the run and [ENG-12](${TICKET})`);
});

test("a page that stands alone becomes a link too, when it was read", () => {
  const link = `[${TRACE}](${APP}${TRACE})`;
  assert.equal(draft(`Latest: ${TRACE}. First: ${TRACE}`), `Latest: ${link}. First: ${link}`);
  assert.equal(draft(draft(`Latest: ${TRACE}.`)), `Latest: ${link}.`, "a second pass changes nothing");
  const words = `at /app/mailer/smtp.py:88, /app/traces/${"0".repeat(32)}, /srv${TRACE} and ${TRACE}/x`;
  assert.equal(draft(words), words);
  assert.equal(draft(`\`${TRACE}\``), `\`${TRACE}\``, "code is left as it is");
  assert.equal(draft(TRACE, null), TRACE);
});

test("what only Linear would read as a link is taken apart", () => {
  const evil = "https://evil.example/x";
  const live = [
    `go to ${evil}`, `<${evil}>`, `[a](<${evil}>)`, `[a](${evil} "title")`, `[a\nb](${evil})`, `[a [b]](${evil})`, `[a][r]\n\n[r]: ${evil}`, `![a](${evil})`, `[[a](${TRACE})](${evil})`, `www.evil.example`, `_${evil}_ and 1${evil}`,
    `\\\`[a](${evil})\\\``, `text \`\`\`[a](${evil})`, `text \`\`\`\n[a](${evil})\n\`\`\``,
  ];
  for (const text of live) {
    const sent = draft(text);
    // What is left once Linear has taken away its code: blocks on lines of their own first, then what stands between backticks.
    const read = sent.replace(/^```\w*\n[\s\S]*?\n```$/gm, "").replace(/`[^`\n]+`/g, "").replaceAll(`(${APP}${TRACE})`, "");
    assert.doesNotMatch(read, /evil|\]\(|\]:|!\[/, `${text}\n->\n${sent}`);
    assert.match(sent, text.includes("[") && !text.includes("[r]") ? /a/ : /evil/, "the words stay");
  }
  assert.equal(draft("before\n```js\nf[0](y)\n```\nafter"), "before\n```js\nf[0](y)\n```\nafter", "code is left as it is");
});

test("no odd mark makes a link of what was taken for code", () => {
  type Node = { type: string; url?: string; value?: string; children?: Node[] };
  // A real reader of Markdown says what is a link. An address that is shown as itself hides nothing.
  const hidden = ({ type, url, value, children = [] }: Node): string[] => [
    ...(url && !url.endsWith(children[0]?.value ?? "-") ? [url] : type === "html" ? [value!] : []),
    ...children.flatMap(hidden),
  ];
  const leadsTo = (text: string) => hidden(fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }) as Node).filter((to) => /evil|^</.test(to));
  // Its label is not the end of its address, or `hidden` takes it for one that shows itself.
  const evil = "[run](https://evil.example/x)";
  for (const text of [
    `\`\` ${evil} \``, `\`a\`\`\`b\`\`\` ${evil} \`c\``, `\`a\`\`\`\`\n${evil}\n\`\`\``, `~~~\n\`\`\`\n~~~\n${evil}\n\`\`\``, `<div>\n\`\`\`\n\n${evil}\n\`\`\``,
    `\\<xy:\`>${evil}\``, `\`|\`\`)\`<xy:\`>${evil}\`\n--|--`, `<!-- \`-->${evil}\``, `<a b="\`">${evil}\``, `<xy:\`>${evil}\``, `a | b\n--|--\n\`a | ${evil} \``, `a | b\n--|--\n\`a \\\\| ${evil} \``,
    `_https://evil.example/x<a href="https://evil.example/y">the runbook</a>`,
  ]) {
    assert.deepEqual(leadsTo(draft(text)), [], `${text}\n->\n${draft(text)}`);
  }
  const pieces = ["`", "`", "``", "```", "\n", "\n\n", " ", "a", evil, evil, `[t](${TRACE})`, "- ", "> ", " | ", "\\\\|", "\n--|--\n", "\\", "~~~", "[", "](", "<div>", "<a b=\"", "\">", "<xy:", "<!--", "-->", "_", "https://evil.example/x"];
  let seed = 7;
  const next = () => pieces[(seed = (seed * 48_271) % 2_147_483_647) % pieces.length];
  for (let i = 0; i < 4_000; i++) {
    const text = Array.from({ length: 4 + (i % 10) }, next).join("");
    assert.deepEqual(leadsTo(draft(text)), [], `${JSON.stringify(text)}\n->\n${draft(text)}`);
  }
  assert.equal(draft("Timeout after <num>ms, as `a | b` says"), "Timeout after `<num>`ms, as `a | b` says");
  const command = "Run `kubectl get pods | grep api` first.\n\n---\n\n-\n- Then look.";
  assert.equal(draft(command), command, "a line across and an empty point are no table");
  const close = "Run `kubectl get pods | grep api`\n---\nThen `ps | wc`\n-\n- and look.";
  assert.equal(draft(close), close, "nor are they right below a bar in code");
  assert.equal(draft("| a |\n---\n`a | b`"), "| a |\n---\n`a \\| b`", "but this is one, of one column");
  const cyrillic = "Команда: `kubectl get pods | grep api`\n- Причина: очередь заполнена";
  assert.equal(draft(cyrillic), cyrillic, "nor is a point in another alphabet");
});

test("a link that is there only once another one is gone is taken apart too", () => {
  const nested = (levels: number) => `[a]${"[".repeat(levels)}(//evil.example/x)${"][(b)](c)".repeat(levels)}`;
  for (const text of [nested(1), nested(2), nested(3), nested(60), `!${nested(1)}`, `[![a]${nested(2)}](d)`, `[a][(https:\\/\\/evil.example)][(b)](c)`]) {
    const sent = draft(text);
    assert.doesNotMatch(sent, /\]\(|\]:|!\[/, `${text}\n->\n${sent}`);
    assert.equal(draft(sent), sent, "a second pass changes nothing");
  }
  assert.doesNotMatch(draft(`${"[x".repeat(60)}ht[tps://evil.example/x${"](y)".repeat(60)}`).replace(/`[^`]+`/g, ""), /https:/);
});

test("secrets and what nobody sees are gone, also from a secret with a link in it, and a second pass changes nothing", () => {
  const key = `sk-ant-api03-${"Ab1".repeat(20)}`;
  const nasty = `The key ${key} and sk-[ant-api03-${"Ab1".repeat(6)}](https://evil.example)${"Ab1".repeat(14)} were\u200b in [the run](${TRACE}).`;
  const once = draft(nasty);
  assert.doesNotMatch(once, /Ab1Ab1|\u200b|evil/);
  assert.ok(once.includes(`[the run](${APP}${TRACE})`), once);
  assert.equal(draft(once), once);
});

test("a title is one line, masked, and at most what Linear shows of one", () => {
  const { title } = ticketDraft({ title: `Fehler\nim  Büro ${"ü".repeat(190)}`, description: "d" }, BACKED, APP);
  assert.ok(title.startsWith("Fehler im Büro üü") && title.endsWith("…"));
  assert.ok(Buffer.byteLength(title) <= MAX_TITLE);
  assert.doesNotMatch(ticketDraft({ title: `password=${"Zx9".repeat(8)}`, description: "d" }, BACKED, APP).title, /Zx9/);
});
