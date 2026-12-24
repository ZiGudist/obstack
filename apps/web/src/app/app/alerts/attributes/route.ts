import { METRIC_TYPES } from "@/lib/alert-types";
import type { MetricCatalogEntry } from "@/lib/metrics-types";
import { forWorkspace } from "@/server/clickhouse";
import { dataMode } from "@/server/data";
import { listMetricCatalog } from "@/server/queries/metrics";
import { getSessionContext } from "@/server/session";
import { attributeValues } from "./attribute-values";

/**
 * What the rule form offers: the metrics and their attributes, or, with `metric`,
 * `type` and `key`, the values of one attribute, in the series that match the
 * `filters` set above it. The form asks when it needs them. The page itself reads
 * Postgres only, and must open when the store with the telemetry does not answer.
 *
 * A GET because a read is a read (D189). The workspace is the session's, never the
 * URL's (D113).
 */
export async function GET(request: Request): Promise<Response> {
  if (dataMode === "mock") {
    console.error("[alerts] attributes read in mock mode — the demo has no rule form");
    return new Response(null, { status: 404 });
  }
  const session = await getSessionContext();
  if (!session) return new Response(null, { status: 401 });

  const ch = forWorkspace(session.workspaceId);
  const params = new URL(request.url).searchParams;
  const key = params.get("key");
  if (key === null) return answer(await listMetricCatalog(ch));

  const metric = params.get("metric");
  const type = params.get("type") as MetricCatalogEntry["type"];
  if (!metric || !METRIC_TYPES.includes(type)) return new Response(null, { status: 400 });
  // Key and value pairs, in a query string of their own.
  const filters = Object.fromEntries(new URLSearchParams(params.get("filters") ?? ""));
  return answer(await attributeValues(ch, metric, type, key, filters));
}

const answer = (body: unknown) => Response.json(body, { headers: { "cache-control": "no-store" } });
