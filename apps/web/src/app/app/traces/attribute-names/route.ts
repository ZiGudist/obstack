import { namesRangeHours } from "@/lib/attribute-names";
import { dataForSession, dataForSessionContext, dataMode } from "@/server/data";
import { getSessionContext } from "@/server/session";

/**
 * The attribute names that the filter of Traces and "cost by" of Costs offer. The browser
 * asks when one of the two fields is used, so neither page waits for them. Whose spans they
 * come from is the session's to say, as in `../../logs/older/route.ts`.
 */
export async function GET(request: Request): Promise<Response> {
  const session = dataMode === "mock" ? null : await getSessionContext();
  if (dataMode !== "mock" && !session) return new Response(null, { status: 401 });

  const hours = namesRangeHours(new URL(request.url).searchParams.get("range"));
  if (hours === null) return new Response(null, { status: 400 });

  const data = dataMode === "mock" ? await dataForSession() : dataForSessionContext(session);
  return Response.json(await data.getAttributeNames(hours), { headers: { "cache-control": "no-store" } });
}
