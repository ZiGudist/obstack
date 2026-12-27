import "server-only";
import { CODE_SPANS, isBacked, LINK } from "@/lib/agent-types";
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
    // Twice: a secret can have had a link in the middle, and is one only now that the link is gone.
    description: clean(clean(visible(input.description))).trim(),
  };
}

/** Linear reads all of Markdown, and an answer only four forms of it. So what could be a link in any other form is taken apart. */
function links(text: string, backed: ReadonlySet<string>, app: string | null): string {
  // An escaped backtick begins no code in Linear, and everything here takes it for one that does.
  return text
    .replace(/\\+`/g, "`")
    .split(CODE_SPANS)
    .map((part, i, all) => {
      if (i % 2 === 1) return part.startsWith("```") ? block(part, all[i - 1], all[i + 1]) : part;
      // Odd groups are a label, then its address.
      return part
        .split(LINK)
        .map((piece, j, pieces) => {
          if (j % 3 === 2) return "";
          if (j % 3 === 0) return barePages(plain(piece), backed, app);
          const href = addressOf(pieces[j + 1], backed, app);
          return href ? `[${plain(piece)}](${href})` : plain(piece);
        })
        .join("");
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
    .replace(/\](?=[(:])/g, "] ")
    .replace(/!(?=\[)/g, "")
    .replace(/\b(?:https?:\/\/|www\.)[^\s<>()[\]"'`]+/gi, inCode);

/** Its marks on lines of their own. Elsewhere they are no block in Linear, and what is inside would be read. */
function block(part: string, before: string, after: string): string {
  const [, language, code] = /^```(?:(\w*)\n)?([\s\S]*?)\n?(?:```)?$/.exec(part)!;
  return `${before === "" || before.endsWith("\n") ? "" : "\n"}\`\`\`${language ?? ""}\n${code}\n\`\`\`${!after || after.startsWith("\n") ? "" : "\n"}`;
}
