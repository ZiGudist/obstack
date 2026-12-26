import "server-only";
import { clip } from "@/lib/agent-panels";
import { UNSEEN } from "@/lib/fix-text";
import { maskSecrets } from "./mask";

/** The colours a terminal is told to use. */
const COLOURS = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/** What a person would see of a text. A key with something invisible in the middle is still a key. */
export const visible = (text: string): string => text.replace(COLOURS, "").replace(/\r\n?/g, "\n").replace(UNSEEN, "").toWellFormed();

/** Text on its way into a row or out to somebody. Masked before it is cut, because half a key is no longer known as one. */
export const kept = (text: string, max: number): string => clip(maskSecrets(visible(text)).trim(), max - 1);

/** The same from the other end, for a command's output: where it stops is where it says what went wrong. */
export function keptEnd(text: string, max: number): string {
  const clean = maskSecrets(visible(text)).trimEnd();
  return (clean.length < max ? clean : `…${clean.slice(1 - max)}`).toWellFormed();
}

/** Far more than is kept of one output, and little enough to be masked at once. */
const LONGEST = 60_000;
/** Longer than any secret `maskSecrets` knows. */
const REACH = 25_000;

/**
 * One end of a text of any length, masked. A long one is cut before that, or masking it could take
 * seconds. A secret that this cuts in two is no longer known as one, so everything that such a
 * half could reach into is left out as well.
 */
export function maskedEnd(text: string, end: "first" | "last"): string {
  if (text.length <= LONGEST) return maskSecrets(visible(text));
  if (end === "first") return maskSecrets(visible(text.slice(0, LONGEST))).slice(0, -REACH);
  return maskSecrets(visible(text.slice(-LONGEST))).slice(REACH);
}
