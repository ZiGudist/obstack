import { dataMode } from "@/server/data";
import { isOwner } from "@/server/fixes/access";
import { requestDeps } from "@/server/fixes/providers";
import { greet, tellSlackSoon } from "@/server/fixes/slack";
import { forgetRefusals } from "@/server/fixes/slack-store";
import { fixesOn } from "@/server/fixes/switch";
import { queryRows } from "@/server/postgres";
import { getSessionContext, type SessionContext } from "@/server/session";
import { connect, isState, linkAccount, theSlack, usesSlack } from "@/server/slack/connect";
import { TeamTaken, type Slack } from "@/server/slack/types";

/** What the page says about the way back. It is chosen here, so nothing from the address reaches the page. */
type Result = "connected" | "unsaid" | "linked" | "not_owner" | "expired" | "declined" | "failed" | "team_taken" | "account_taken" | "other_team";

const nowhere = () => new Response(null, { status: 404, headers: { "cache-control": "no-store" } });
const go = (location: string) => new Response(null, { status: 303, headers: { location, "cache-control": "no-store" } });
/** Always to the same page of this app, whatever the address asked for. */
const back = (result: Result) => go(`/app/horus?slack=${result}#slack`);

/**
 * Where Slack sends somebody back to, with a `code` and with the `state` they left with: an owner
 * who connects the workspace, or one who says which Slack account is theirs. The state says which
 * of the two it is. It is good only for the person and the workspace it was made for, so a link
 * that somebody else made connects nothing and links nobody.
 */
export async function GET(request: Request): Promise<Response> {
  const slack = theSlack();
  if (!fixesOn() || dataMode === "mock" || !slack.available()) return nowhere();
  const session = await getSessionContext();
  if (!session) return go("/login");
  if (!usesSlack(session.workspaceId, slack)) return nowhere();
  if (!(await isOwner(session, queryRows))) return back("not_owner");

  const asked = new URL(request.url).searchParams;
  const state = asked.get("state") ?? "";
  const connects = isState("connect", state, session);
  if (!connects && !isState("link", state, session)) return back("expired");
  if (asked.get("error") === "access_denied") return back("declined");
  const code = asked.get("code") ?? "";
  if (!/^[\w.~-]{1,500}$/.test(code)) return back("failed");
  try {
    if (connects) return back(await connectTo(session, code, slack));
    const linked = await linkAccount(session, state, code, slack);
    return back(linked === "taken" ? "account_taken" : linked);
  } catch (error) {
    if (error instanceof TeamTaken) return back("team_taken");
    console.error(`[slack] ${connects ? "a workspace could not be connected" : "an account could not be linked"}:`, error);
    return back("failed");
  }
}

async function connectTo(session: SessionContext, code: string, slack: Slack): Promise<Result> {
  const access = await connect(session, code, slack);
  // From here on it is connected, whatever comes of the first message.
  try {
    await forgetRefusals(session.workspaceId, queryRows);
    if (!(await greet(access, slack))) return "unsaid";
  } catch (error) {
    console.error("[slack] the first message could not be sent:", error);
    return "unsaid";
  }
  tellSlackSoon(session.workspaceId, requestDeps());
  return "connected";
}
