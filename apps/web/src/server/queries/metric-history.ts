import "server-only";

/**
 * Metrics over time on Postgres, without reading each of their minutes.
 *
 * `metric_points_5m` and `metric_points_15m` have one row for a series and an interval,
 * with the columns of its minutes added up. ingest fills them some minutes after an
 * interval has ended, and `telemetry.history_until` says up to when that is done. What
 * comes later is in the minutes, so a reader takes both, in one statement: the job that
 * fills them can end between two statements, and an interval would be missing or be
 * counted twice.
 */
export type HistoryStep = 5 | 15;

export const historyTable = (step: HistoryStep): string => `telemetry.metric_points_${step}m`;

/**
 * Where the history ends and the minutes begin: read once for the whole statement, and
 * never before the range starts. `sinceNs` has to be the start of an interval. `untilNs`
 * is where the range ends. An interval that goes on after it is left to the minutes,
 * because its row has all of them.
 */
export const historyUntilPg = (step: string, sinceNs: string, untilNs: string): string => `history AS MATERIALIZED (
    SELECT greatest(${sinceNs}, least(telemetry.history_until(${step}), telemetry.interval_start(${untilNs}, ${step}))) AS until_ns
)`;

/**
 * Which rows of a range are read from a table of the history, and which from the minutes.
 * They are added to the range itself, which has to be stated for both: the tables are
 * divided by day, and Postgres leaves out the days that a constant rules out.
 */
export const IN_HISTORY_PG = "bucket < (SELECT until_ns FROM history)";
export const AFTER_HISTORY_PG = "bucket >= (SELECT until_ns FROM history)";
