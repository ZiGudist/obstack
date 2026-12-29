import "server-only";
import { isBacked, LINK, piecesOf, untilNothingChanges } from "@/lib/agent-types";
import { clip, inCode, MAX_TITLE, oneLine } from "@/lib/linear-text";
import { maskSecrets } from "@/server/fixes/mask";
import { kept, visible } from "@/server/fixes/text";

/**
 * What a suggested ticket says, made ready when it is suggested. The model wrote it after reading
 * telemetry that strangers can write into, and a whole team opens it in Linear. So it has no secret,
 * no letter that nobody sees, and no link that an answer could not have either. What this answers is
 * what the card shows and what Linear is sent.
 */
export function ticketDraft(input: { title: string; description: string }, backed: ReadonlySet<string>, app: string | null): { title: string; description: string } {
  const clean = (text: string) => links(maskSecrets(text), backed, app);
  return {
    title: clip(oneLine(kept(input.title, MAX_TITLE)), MAX_TITLE),
    description: untilNothingChanges(clean, visible(input.description)).trim(),
  };
}

/** Linear reads all of Markdown, and an answer only four forms of it. So what could be a link in any other form is taken apart. */
function links(text: string, backed: ReadonlySet<string>, app: string | null): string {
  // An escaped backtick begins no code in Linear, and everything here takes it for one that does.
  text = text.replace(/\\+`/g, "`");
  // A bar ends the cell of a table, also inside code, and what is behind it would be read. Two backslashes before it are a pair.
  const lines = text.split("\n");
  // A line of dashes alone makes a table of one column, and a bar in the code above it would make two.
  const hasTable = lines.some((line, i) => line.includes("-") && /^[\s>|:-]*$/.test(line) && (/[|:]/.test(line) || lines[i - 1]?.replace(/`[^`\\]*`/g, "").includes("|")));
  const cell = (code: string) => code.replace(/(\\*)\|/g, (bar, back: string) => (back.length % 2 === 1 ? bar : `${back}\\|`));
  return piecesOf(text).reduce((sent, part, i) => {
    const isBlock = i % 2 === 1 && part.startsWith("```");
    const next = isBlock ? block(part) : i % 2 === 0 ? words(part, backed, app) : hasTable ? cell(part) : part;
    // The marks of a block stand on lines of their own. Elsewhere they are no block in Linear, and what is inside would be read.
    const onItsOwnLine = sent === "" || sent.endsWith("\n") || next === "" || next.startsWith("\n") || !(isBlock || sent.endsWith("```"));
    return sent + (onItsOwnLine ? "" : "\n") + next;
  }, "");
}

function words(part: string, backed: ReadonlySet<string>, app: string | null): string {
  // A backtick that is left over here would find another one further on in Linear, and what is code would be none.
  return part
    .replaceAll("`", "")
    .split(LINK)
    .map((piece, j, pieces) => {
      // Odd groups are a label, then its address.
      if (j % 3 === 2) return "";
      if (j % 3 === 0) return barePages(plain(piece), backed, app);
      const href = addressOf(pieces[j + 1], backed, app);
      return href ? `[${plain(piece)}](${href})` : plain(piece);
    })
    .join("");
}

/** The whole address of a link that may stay. A page of obstack needs this server's own in front, and is a word without it. */
function addressOf(href: string, backed: ReadonlySet<string>, app: string | null): string | null {
  const own = app !== null && href.startsWith(`${app}/app`) ? href.slice(app.length) : href;
  if (!isBacked(own, backed)) return null;
  return own.startsWith("/app") ? app && app + own : own;
}

/** A model also writes the page alone, "/app/traces/4bf9…". In obstack that can be read, and in Linear it leads nowhere. */
const barePages = (text: string, backed: ReadonlySet<string>, app: string | null): string =>
  app === null ? text : text.replace(/(?<![\w/.:-])\/app\/[\w-]+(?:\/[\w-]+)*/g, (page) => (backed.has(page) ? `[${page}](${app}${page})` : page));

const plain = (text: string): string =>
  text
    .replace(/~{3,}/g, "~~")
    .replace(/(?<!\\)\\+$/, "")
    .replace(/\](?=[(:])/g, "] ")
    .replace(/!(?=\[)/g, "")
    // Addresses, and what begins like a tag: a tag, or the other kind of block above, would take the backticks behind it for its own content.
    .replace(/(?<!\\)\\*(<[a-z!/?](?:[^<>\n|]*>|[^\s<>|]*)|(?:https?:\/\/|www\.)[^\s<>()[\]"'`|]+)/gi, (_, part: string) => inCode(part));

function block(part: string): string {
  const [, language, code] = /^```(?:(\w*)\n)?([\s\S]*?)\n?(?:```)?$/.exec(part)!;
  return `\`\`\`${language ?? ""}\n${code}\n\`\`\``;
}
