import "server-only";
import { SILENCE_LOOKBACK_MINUTES, SLO_SILENCE_WINDOW_MINUTES, stoppedFor } from "@/lib/silence";
import { TRACES_UNREAD, tracesStopped, type SloRow, type SloSilence } from "@/lib/slo-types";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { traceArrivals } from "@/server/queries/arrivals";

/**
 * Which objectives have lost their traces, by the objective's id. Without traces
 * nothing fails, so the status and the budget stay as they were, and only this says
 * that they are about the past.
 *
 * The evaluator's own numbers say whether there were traces at all: an objective
 * that has counted none is never in here. After a day without any there is no
 * rhythm left to judge by, but those numbers still show that there was data, so
 * that it is gone is then said without a judgement.
 *
 * It asks for the last minutes first and reads a day only for the services that are
 * missing from them, which is usually none. It never throws: the page has the
 * objectives from Postgres, and shows them when the telemetry store is down.
 */
export async function readSloSilence(ch: ScopedClickHouse, slos: SloRow[]): Promise<Map<string, SloSilence>> {
  const counted = slos.filter((slo) => slo.onSchedule && slo.totalCount);
  const services = (of: SloRow[]) => [...new Set(of.map((slo) => slo.indicator.service))];
  try {
    if (counted.length === 0) return new Map();
    const lately = await traceArrivals(ch, services(counted), SLO_SILENCE_WINDOW_MINUTES);
    const missing = counted.filter((slo) => !lately.has(slo.indicator.service));
    if (missing.length === 0) return new Map();

    const day = await traceArrivals(ch, services(missing), SILENCE_LOOKBACK_MINUTES);
    return new Map(
      missing.flatMap((slo) => {
        const minutesAgo = day.get(slo.indicator.service);
        const minutes = minutesAgo ? stoppedFor(minutesAgo, SLO_SILENCE_WINDOW_MINUTES) : null;
        return minutesAgo && minutes === null ? [] : [[slo.id, tracesStopped(minutes)]];
      }),
    );
  } catch (error) {
    console.error("[slos] the traces of the objectives could not be read", error);
    return new Map(counted.map((slo) => [slo.id, TRACES_UNREAD]));
  }
}
