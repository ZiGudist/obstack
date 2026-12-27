import { dataMode } from "@/server/data";
import { isOwner } from "@/server/fixes/access";
import { fixesOn } from "@/server/fixes/switch";
import { letGo } from "@/server/fixes/ticket-store";
import { connect, isState, theLinear } from "@/server/linear/connect";
import { queryRows } from "@/server/postgres";
import { getSessionContext } from "@/server/session";

/** What the page says about the way back. It is chosen here, so nothing from the address reaches the page. */
type Result = "connected" | "not_owner" | "expired" | "declined" | "failed";

const go = (location: string) => new Response(null, { status: 303, headers: { location, "cache-control": "no-store" } });
/** Always to the same page of this app, whatever the address asked for. */
const back = (result: Result) => go(`/app/horus?linear=${result}#linear`);

/**
 * Where Linear sends an owner back to, with a `code` and with the `state` they left with. The state
 * is good only for the person and the workspace it was made for, so a link that somebody else made
 * connects nothing.
 */
export async function GET(request: Request): Promise<Response> {
  const linear = theLinear();
  if (!fixesOn() || dataMode === "mock" || !linear.available()) return new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
  const session = await getSessionContext();
  if (!session) return go("/login");
  if (!(await isOwner(session, queryRows))) return back("not_owner");

  const asked = new URL(request.url).searchParams;
  if (!isState(asked.get("state") ?? "", session)) return back("expired");
  if (asked.get("error") === "access_denied") return back("declined");
  const code = asked.get("code") ?? "";
  if (!/^[\w.~-]{1,500}$/.test(code)) return back("failed");
  try {
    await connect(session, code, linear, (linearId, query) => letGo(session.workspaceId, linearId, query));
    return back("connected");
  } catch (error) {
    console.error("[linear] a workspace could not be connected:", error);
    return back("failed");
  }
}
