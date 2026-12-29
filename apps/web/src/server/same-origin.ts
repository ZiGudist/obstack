/**
 * Whether a request comes from a page of this app. The session cookie is `SameSite=Lax`, which keeps
 * every other website out, but not another app under the same domain. Next compares the origin for
 * server actions and not for route handlers, so each POST route that reads a session asks this first
 * (`same-origin.test.ts`).
 */
export function isFromThisApp(headers: Headers): boolean {
  const site = headers.get("sec-fetch-site");
  if (site) return site === "same-origin";
  // A browser sends that one to https and to localhost only. Without it, as Next compares.
  const origin = headers.get("origin");
  if (!origin) return true;
  const host = headers.get("x-forwarded-host")?.split(",")[0].trim() || headers.get("host");
  return URL.canParse(origin) && new URL(origin).host === host;
}
