/** How a text of anybody's is written into an issue in Linear, which reads Markdown, and which address of Linear's is one. Client-safe. */

/** For a title or a name, in bytes of UTF-8. */
export const MAX_TITLE = 200;

/** At most `max` bytes, never cut inside a character. */
export function clip(text: string, max: number): string {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= max) return text;
  return `${new TextDecoder().decode(bytes.subarray(0, max - 3), { stream: true })}…`;
}

export const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** One backtick more than the longest run in the text, so that the text can't end its own code. */
export const fence = (text: string, least: number) =>
  "`".repeat(Math.max(least, 1 + Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length))));

export function inCode(text: string): string {
  const mark = fence(text, 1);
  return mark.length > 1 ? `${mark} ${text} ${mark}` : `${mark}${text}${mark}`;
}

/** What the signs in an error's title mean, or "" when it has none. */
export const signsIn = (title: string): string =>
  /<(num|str)>/.test(title) ? "obstack puts `<num>` for ids and numbers and `<str>` for quoted text, to count the same error together." : "";

/** An address in Linear itself, or null for every other one: it comes with an answer from outside, and people click on it. */
export function linearHref(address: string | null): string | null {
  if (address === null || address.length > 500 || !URL.canParse(address)) return null;
  const { protocol, host, username, password, href } = new URL(address);
  return protocol === "https:" && host === "linear.app" && !username && !password ? href : null;
}
