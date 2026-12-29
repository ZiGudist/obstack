import "server-only";
import { CONTACT_EMAIL } from "./community";
import { siteOrigin } from "./site";

/**
 * The host of the app that we run. It is written here and is not a setting: `/terms` is
 * a contract with us, so an app at any other address may not show it as its own.
 * `server/ingest-endpoint.ts` knows our own demo by it too.
 */
export const OUR_APP = "app.obstack.dev";
/** The website, which keeps both pages while nothing leads from it to an app. */
const OUR_SITE = "obstack.dev";

/**
 * Whether this build shows `/terms` and `/privacy`, and links to them. Two things decide:
 *
 *   - `CONTACT_EMAIL` holds an address, because both pages tell people to write there;
 *   - this is our own website or our own hosted app. The website knows itself by its
 *     address (`site.ts`), and the app by `BETTER_AUTH_URL`.
 *
 * Without either, both pages answer 404 and nothing names them.
 *
 * `OBSTACK_APP_ONLY` marks the container image, but only while it is built, and the
 * sign-up page asks on every request. That is why the address decides, and not this alone.
 */
export function legalPagesLive(
  email: string = CONTACT_EMAIL,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (email === "" || env.OBSTACK_APP_ONLY === "1") return false;
  if (env.OBSTACK_DATA_MODE !== "live") {
    const site = siteOrigin(env);
    return site !== null && new URL(site).host === OUR_SITE;
  }
  const app = env.BETTER_AUTH_URL?.trim() ?? "";
  return URL.canParse(app) && new URL(app).host === OUR_APP;
}
