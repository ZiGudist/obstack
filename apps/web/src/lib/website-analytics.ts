/**
 * Whether this build counts visits with Vercel Web Analytics.
 *
 * Only the public website does: the mock build, deployed to production on
 * Vercel. The signed-in app (`live`), previews, and every copy somebody hosts
 * themselves load no analytics script and send nothing.
 */
export function countsVisits(env: Record<string, string | undefined>): boolean {
  return env.VERCEL_ENV === "production" && env.OBSTACK_DATA_MODE === "mock";
}
