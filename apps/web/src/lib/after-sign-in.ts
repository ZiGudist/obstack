/** Billing & usage, where a plan is changed. Without the tab, Settings opens on General. */
export const BILLING_PAGE = "/app/settings?tab=billing";

/**
 * Where somebody goes after signing in or up, when the link that brought them there
 * asked for a page. `/pricing` does: its reader wants the plan, not the empty overview.
 *
 * `?next=` holds a name from this list and never an address, so no link can send a person
 * who has just signed in to somewhere else. A name that is not here counts as none.
 */
const PAGES = { billing: BILLING_PAGE } as const;

export type AfterSignIn = keyof typeof PAGES;

export const NEXT_PARAM = "next";

/** From a query or a form field, where anything can stand. */
export function afterSignIn(raw: unknown): AfterSignIn | null {
  const name = Array.isArray(raw) ? raw[0] : raw;
  return typeof name === "string" && Object.hasOwn(PAGES, name) ? (name as AfterSignIn) : null;
}

export const pageAfterSignIn = (next: AfterSignIn | null): string => (next ? PAGES[next] : "/app");

/** `/login` and `/signup` lead to each other and back to themselves, and keep it on the way. */
export function withNext(path: "/login" | "/signup", next: AfterSignIn | null, error?: string): string {
  const query = new URLSearchParams({ ...(error ? { error } : {}), ...(next ? { [NEXT_PARAM]: next } : {}) }).toString();
  return query ? `${path}?${query}` : path;
}
