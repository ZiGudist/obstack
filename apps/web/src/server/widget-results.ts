import "server-only";
import { queryMetricSeries } from "@/server/queries/metrics";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { ReadTimeout } from "@/server/telemetry-store";
import { widgetQuery } from "@/lib/widget-view";
import type { DashboardWidget, WidgetLoad } from "@/lib/dashboard-types";

/**
 * The one shared read behind every dashboard/overview surface (D428):
 * `queryMetricSeries` for every widget in parallel, index-aligned with the
 * input, each widget's own failure isolated to `{ ok: false }` for that slot
 * — a bad or slow widget never takes the rest of the page down with it
 * (`WidgetLive` says for that card alone that it could not be loaded, or that
 * it was too much for one read).
 */
export async function loadWidgetResults(
  ch: ScopedClickHouse,
  widgets: DashboardWidget[],
): Promise<WidgetLoad[]> {
  return Promise.all(
    widgets.map(
      async (w): Promise<WidgetLoad> => {
        try {
          return { ok: true, result: await queryMetricSeries(ch, widgetQuery(w)) };
        } catch (error) {
          return { ok: false, tooMuch: error instanceof ReadTimeout };
        }
      },
    ),
  );
}
