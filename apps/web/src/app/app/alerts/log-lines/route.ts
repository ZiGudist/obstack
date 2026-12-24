import type { LogLinesNow } from "@/components/alerts/condition-draft";
import { alertWindowMs, validateAlertCondition } from "@/lib/alert-types";
import { forWorkspace } from "@/server/clickhouse";
import { dataMode } from "@/server/data";
import { countLogLines, logServices } from "@/server/queries/logs";
import { getSessionContext } from "@/server/session";
import { ReadTimeout } from "@/server/telemetry-store";

/**
 * What the rule form asks about log lines: the services that write them, or, with a
 * `window`, how many lines a rule with these filters would count now. It counts what
 * the Logs screen would show. A read of its own for the same reasons as
 * `../attributes/route.ts`.
 */
export async function GET(request: Request): Promise<Response> {
  if (dataMode === "mock") {
    console.error("[alerts] log lines counted in mock mode — the demo has no rule form");
    return new Response(null, { status: 404 });
  }
  const session = await getSessionContext();
  if (!session) return new Response(null, { status: 401 });

  const ch = forWorkspace(session.workspaceId);
  const params = new URL(request.url).searchParams;
  if (!params.has("window")) return answer(await logServices(ch));

  const asked = validateAlertCondition({
    source: "log",
    service: params.get("service"),
    minSeverity: params.get("sev"),
    text: params.get("q"),
    window: params.get("window"),
    op: ">",
    threshold: 0,
  });
  if (!asked.ok || asked.condition.source !== "log") return new Response(null, { status: 400 });
  const { service, minSeverity, text, window } = asked.condition;
  const atMs = Date.now();
  const lines = await countLogLines(ch, {
    q: text ?? undefined,
    minSeverity: minSeverity ?? undefined,
    service: service ?? undefined,
    span: { fromMs: atMs - alertWindowMs(window), toMs: atMs + 1000 },
  }).catch((error) => {
    if (error instanceof ReadTimeout) return null;
    throw error;
  });
  return answer({ lines, atMs } satisfies LogLinesNow);
}

const answer = (body: unknown) => Response.json(body, { headers: { "cache-control": "no-store" } });
