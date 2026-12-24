import { dataForSession, dataForSessionContext, dataMode } from "@/server/data";
import { logLineResponse } from "@/server/log-line";
import { getSessionContext } from "@/server/session";

/**
 * One log line, whole, for the row that was opened on `/app/logs`. A GET because
 * a read is a read (D189). The workspace comes from the session and never from
 * the address (D96/D148).
 */
export async function GET(request: Request): Promise<Response> {
  const id = new URL(request.url).searchParams.get("id") ?? "";
  // The demo has no accounts, and its lines open too.
  if (dataMode === "mock") return logLineResponse(await dataForSession(), id);

  const session = await getSessionContext();
  // A fetch is not a navigation: a caller without a session gets the status code
  // rather than a login page.
  if (!session) return new Response(null, { status: 401 });
  return logLineResponse(dataForSessionContext(session), id);
}
