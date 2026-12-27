import { LOOKS } from "./look";

const PLACES = ["top bar", "headline", "page end", "demo", "pricing", "contact", "guide end"] as const;

/**
 * What the public website counts besides page views: these events, and every value
 * each of them may carry. This list is the whole of it, and the names stay as they
 * are, because the counts so far are filed under them.
 *
 * Nothing a visitor typed, selected or copied goes in here. The types take these
 * values and no other text.
 */
export const WEBSITE_EVENTS = {
  "Sign-up clicked": { place: PLACES },
  // `sendEvent` adds `page`, the path without its query string.
  "Setup copied": { what: ["agent prompt", "docs code"] },
  "Section reached": { section: ["product", "infrastructure", "agents", "connections", "pricing", "end"] },
  "Question asked in the demo": {},
  "Community link clicked": { which: ["GitHub", "Discord"], place: PLACES },
  "Look chosen": { look: LOOKS },
  // A visit that began at a link we posted, `?ref=x` for one on X. The place is in the
  // name, because Vercel's command line counts events by name and not by value.
  "Came from x": {},
  "Came from x-reply": {},
  "Came from hn": {},
  "Came from reddit": {},
  "Came from linkedin": {},
  "Came from facebook": {},
  "Came from whatsapp": {},
  "Came from telegram": {},
  "Came from discord": {},
  "Came from slack": {},
  "Came from github": {},
  "Came from dev": {},
  "Came from newsletter": {},
  "Came from message": {},
} as const satisfies Record<string, Record<string, readonly string[]>>;

type Values = typeof WEBSITE_EVENTS;
export type WebsiteEvent = keyof Values;
export type EventData<E extends WebsiteEvent> = {
  -readonly [K in keyof Values[E]]: Values[E][K] extends readonly (infer V)[] ? V : never;
};

/** Where a browser keeps that its owner asked not to be counted (`countChoice`). */
export const COUNT = "obstack_count";

/** Whether this visit is one of our own: an automated browser, or one that opened `?count=off`. */
export function leftOut(): boolean {
  if (navigator.webdriver || new URLSearchParams(location.search).has("count")) return true;
  try {
    return localStorage.getItem(COUNT) === "off";
  } catch {
    // A browser that keeps nothing was never told not to count.
    return false;
  }
}

/**
 * Counts one thing a visitor did, on the public website only. `window.va` is there
 * when the root layout rendered `WebsiteAnalytics`, so the components that the
 * signed-in app shows too may call this and nothing leaves that app.
 */
export function sendEvent<E extends WebsiteEvent>(
  name: E,
  ...[data]: keyof Values[E] extends never ? [] : [data: EventData<E>]
): void {
  if (!window.va || leftOut()) return;
  window.va("event", { name, data: name === "Setup copied" ? { ...data, page: location.pathname } : data });
}
