import type { Span } from "./types";

export interface Carrier {
  value: string;
  carriedBy: string;
}

/** The attributes that name a user: `server/queries/user-id.ts` says why the older one goes first. */
export const USER_ID_NAMES = ["enduser.id", "user.id"];

/**
 * The value on a trace's earliest span that carries one, and the attribute it is in. On
 * one span the first of `names` that is there counts. The same rule in SQL is in
 * `server/queries/costs.ts` and `sessions.ts`.
 */
export function carrierOf(spans: Pick<Span, "id" | "startMs" | "attrs">[], names: string[]): Carrier | null {
  for (const { attrs } of spans.toSorted((a, b) => a.startMs - b.startMs || (a.id < b.id ? -1 : 1))) {
    for (const name of names) {
      const value = Object.hasOwn(attrs, name) ? String(attrs[name]) : "";
      if (value !== "") return { value, carriedBy: name };
    }
  }
  return null;
}
