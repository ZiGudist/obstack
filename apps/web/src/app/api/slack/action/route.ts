import { after } from "next/server";
import { dataMode } from "@/server/data";
import { requestDeps } from "@/server/fixes/providers";
import { handlePress } from "@/server/fixes/slack-press";
import { fixesOn } from "@/server/fixes/switch";
import { takePress } from "@/server/slack/press";
import { signingSecret } from "@/server/slack/settings";

/** The answer goes out at once. Reading repositories and starting the agent take longer, and go on after it. */
export const maxDuration = 300;

/**
 * Where Slack tells of a press of a button or of a form that was sent. It is entered in the Slack
 * app's settings by hand. Whoever calls it has to have Slack's signature: there is no session
 * here. It is there on a server where Horus is off, to say so to whoever still presses a button.
 */
export async function POST(request: Request): Promise<Response> {
  const answer = (status: number) => new Response(null, { status, headers: { "cache-control": "no-store" } });
  if (dataMode === "mock" || !signingSecret()) return answer(404);
  const { status, press } = await takePress(request);
  if (press) after(() => handlePress(press, requestDeps(), fixesOn()).catch((error) => console.error("[slack] a press could not be handled:", error)));
  return answer(status);
}
