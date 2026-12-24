/**
 * The two ways to use the app: led by the agent, or the regular dashboard.
 * One cookie holds the choice, so a live page knows it before it reads anything
 * and the prerendered demo can apply it before the first paint.
 */
export type View = "agent" | "classic";

export const VIEW_COOKIE = "obstack_view";

/** With no model behind it the agent cannot lead, so the regular dashboard is what a new visitor gets. */
export function defaultView(agent: "demo" | "ready" | "scripted" | "none"): View {
  return agent === "none" ? "classic" : "agent";
}

export function viewOf(value: string | null | undefined, fallback: View): View {
  return value === "agent" || value === "classic" ? value : fallback;
}

/** The choice out of a `document.cookie` string. */
export function viewInCookies(cookies: string, fallback: View): View {
  return viewOf(new RegExp(`(?:^|; )${VIEW_COOKIE}=(\\w+)`).exec(cookies)?.[1], fallback);
}

export function viewCookie(view: View): string {
  return `${VIEW_COOKIE}=${view}; path=/; max-age=31536000; samesite=lax`;
}

/** Runs while the page is parsed, straight after the shell's opening tag. */
export const VIEW_SCRIPT = `{var m=/(?:^|; )${VIEW_COOKIE}=(agent|classic)/.exec(document.cookie),s=document.getElementById("app-shell");if(m&&s)s.dataset.view=m[1]}`;
