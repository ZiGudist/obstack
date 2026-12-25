import { dataForSession, dataForSessionContext, dataMode } from "@/server/data";
import { olderLogsResponse } from "@/server/log-line";
import { getSessionContext } from "@/server/session";

/**
 * The next older lines of `/app/logs`, for its button at the end of the list. It
 * is not the page again: that would read the filters' options and the servers
 * once more, and start at the newest line. Whose lines they are comes from the
 * session, as in `../line/route.ts`.
 */
export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  if (dataMode === "mock") return olderLogsResponse(await dataForSession(), params);

  const session = await getSessionContext();
  if (!session) return new Response(null, { status: 401 });
  return olderLogsResponse(dataForSessionContext(session), params);
}
