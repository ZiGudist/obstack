import { cutText } from "@/lib/log-line";

/**
 * The browser title of a page about one thing. The name is often another
 * system's text, so it can be any length and hold line breaks. Next escapes it.
 */
export function titleOf(name: string): string {
  const line = name.replace(/\s+/g, " ").trim();
  const cut = cutText(line, 100);
  return `${cut === line ? line : `${cut}…`} — obstack`;
}
