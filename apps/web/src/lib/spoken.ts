import { LINK } from "./agent-types";

/** About twenty seconds of speech. The rest of an answer is on the screen. */
const LONGEST = 340;

/**
 * An answer the way a person would say it: no code, no addresses, no ids, and
 * only as much as someone listens to. `more` is true when the screen holds
 * something that was not said.
 */
export function spoken(answer: string): { text: string; more: boolean } {
  const withoutCode = answer.replace(/```[\s\S]*?(?:```|$)/g, "\n\n");
  const paragraphs = withoutCode
    .split(/\n{2,}/)
    .map((part) =>
      part
        .replace(LINK, "$1")
        .replace(/\*\*|`/g, "")
        .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{12,}\b/gi, "")
        .split("\n")
        .map((line) => line.replace(/^\s*(?:[-*]|\d+\.) /, "").trim())
        .filter(Boolean)
        .map((line) => (/[.!?:;,]$/.test(line) ? line : `${line}.`))
        .join(" ")
        .replace(/_/g, " ")
        .replace(/\s+/g, " ")
        .replace(/ ([.,;:!?])/g, "$1")
        .trim(),
    )
    .filter(Boolean);
  const first = paragraphs[0] ?? "";
  const said: string[] = [];
  let length = 0;
  for (const sentence of sentences(first)) {
    if (said.length > 0 && length + sentence.length > LONGEST) break;
    said.push(sentence);
    length += sentence.length;
  }
  const text = said.join(" ");
  return { text, more: paragraphs.length > 1 || text.length < first.length || withoutCode !== answer };
}

/** Sentences, without breaking inside "3.2s" or "/v1/tickets". */
export function sentences(text: string): string[] {
  return text.split(/(?<=[.!?])\s+(?=\S)/).filter(Boolean);
}
