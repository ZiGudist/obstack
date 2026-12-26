import { dataMode } from "@/server/data";
import { isOwner } from "@/server/fixes/access";
import { hasLeft, LEFT, LEFT_OPTIONS, leftNow } from "@/server/fixes/connect";
import { providers } from "@/server/fixes/providers";
import { readState, sealChoice, signState } from "@/server/fixes/seal";
import { addConnection, isConnected } from "@/server/fixes/store";
import { fixesOn } from "@/server/fixes/switch";
import { FixRefusal } from "@/server/fixes/types";
import { queryRows } from "@/server/postgres";
import { getSessionContext } from "@/server/session";

/** What the page says about the way back. It is chosen here, so nothing from the address reaches the page. */
type Result = "connected" | "asked" | "not_owner" | "expired" | "refused" | "failed";

const go = (location: string, cookie?: string) =>
  new Response(null, { status: 303, headers: { location, "cache-control": "no-store", ...(cookie === undefined ? {} : { "set-cookie": cookie }) } });
/** Always to the same page of this app, whatever the address asked for. */
const back = (result: Result) => go(`/app/fixes?github=${result}#github`);

const leaving = (value: string, seconds: number) => `${LEFT}=${value}; Path=${LEFT_OPTIONS.path}; Max-Age=${seconds}; HttpOnly; SameSite=Lax`;

/**
 * Where the code host sends an owner back to, from two of its pages.
 *
 * From the page where they say who they are they come with a `code` and with the `state` they left
 * with. The host then lists what they can see: with nothing there they go on to the page for
 * installing, and otherwise they choose an account on our own page.
 *
 * From the page for installing they come with an `installation_id` that proves nothing. It is only
 * signed into a new state, and they say who they are again, where the host can ask for a click.
 * Only an installation that the host then finds in their own list is connected.
 *
 * They also come from there when they chose other repositories on the host. If this workspace has
 * that installation already, there is nothing to connect and nothing to ask. Somebody who left
 * from our own page to install is asked all the same: they can be taking the connection over from
 * a person who lost their access.
 */
export async function GET(request: Request): Promise<Response> {
  if (!fixesOn() || dataMode === "mock") return new Response(null, { status: 404 });
  const session = await getSessionContext();
  if (!session) return go("/login");
  if (!(await isOwner(session, queryRows))) return back("not_owner");

  const asked = new URL(request.url).searchParams;
  const [installed, code] = [asked.get("installation_id") ?? "", asked.get("code") ?? ""];
  // On GitHub, a person who may not install an app can ask somebody who may. There is nothing to connect until they say yes.
  if (asked.get("setup_action") === "request") return back("asked");

  try {
    const { host } = providers();
    const state = readState(asked.get("state") ?? "", session);
    if (!state) {
      if (!/^\d{1,20}$/.test(installed)) return back("expired");
      // A `code` that comes along is not used: without a state, nobody knows who asked for it.
      const known = hasLeft(request.headers.get("cookie"), session);
      if (!known && (await isConnected(session.workspaceId, installed, queryRows))) return back("connected");
      return go(host.authorizeUrl(signState(known ? { ...session, installationId: installed } : session)), leaving("", 0));
    }
    if (!/^[\w-]{1,200}$/.test(code)) return back("failed");

    const accounts = await host.installations(code, state.installationId ?? undefined);
    if (state.installationId === null) {
      if (accounts.length === 0) return go(host.installUrl(), leaving(leftNow(session), LEFT_OPTIONS.maxAge));
    } else {
      const account = accounts.find(({ installationId }) => installationId === state.installationId);
      if (!account) return back("refused");
      if (!account.problem) {
        const { installationId, account: name, hostUserId } = account;
        await addConnection({ workspaceId: session.workspaceId, installationId, account: name, hostUserId, connectedBy: session.userId }, queryRows);
        return back("connected");
      }
      // Our page says why.
    }
    return go(`/app/fixes?${new URLSearchParams({ choose: sealChoice(accounts, session) })}#github`);
  } catch (error) {
    console.error("[fixes] a code host could not be connected:", error);
    return back(error instanceof FixRefusal ? "refused" : "failed");
  }
}
