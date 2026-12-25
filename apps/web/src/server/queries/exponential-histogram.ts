import "server-only";

/**
 * The buckets of a stored exponential histogram. Its rows have none of their own: they
 * have as many counts as there are buckets here and no bounds. ingest puts every point
 * into the same ones, whatever its scale was, and
 * services/ingest/internal/mapping/exponential.go says why these.
 *
 * Each part goes from one power of two to another, with 2^scale buckets for each power
 * between them.
 */
export const ZONES = [
  { from: -20, to: -10, scale: 2 },
  { from: -10, to: 6, scale: 4 },
  { from: 6, to: 14, scale: 3 },
  { from: 14, to: 40, scale: 2 },
];

/** The first is 0, because what is not above zero is counted at it. */
export const EXPONENTIAL_BOUNDS: number[] = [
  0,
  ...ZONES.flatMap(({ from, to, scale }) =>
    Array.from({ length: (to - from) * 2 ** scale }, (_, i) => 2 ** (from + i / 2 ** scale)),
  ),
  2 ** ZONES[ZONES.length - 1].to,
];

const COUNTS = EXPONENTIAL_BOUNDS.length + 1;

/**
 * The bounds that belong to the added up counts of histograms of one kind, or null if
 * there are none: then there is no percentile to show.
 */
export function commonBounds(bounds: number[], counts: number[]): number[] | null {
  if (bounds.length === counts.length - 1) return bounds;
  return bounds.length === 0 && counts.length === COUNTS ? EXPONENTIAL_BOUNDS : null;
}

/** Whether a point on Postgres is an exponential histogram's. The cheap half comes first. */
export const IS_EXPONENTIAL_PG = `bounds = '{}' AND cardinality(hist_counts) = ${COUNTS}`;

/**
 * What adds the counts of exponential histograms up on Postgres, in a fifth of the time
 * that `telemetry.sum_counts` takes: that function takes the arrays apart and puts them
 * together again for every row.
 *
 * `counts` is a column that a subquery has made with `hist_counts || '{}'`, behind an
 * `OFFSET 0`. Read from the table as it is, the array would be decompressed for each of
 * its elements.
 */
export function sumExponentialCountsPg(counts: string): string {
  return `ARRAY[${Array.from({ length: COUNTS }, (_, i) => `sum(${counts}[${i + 1}])`).join(", ")}]`;
}
