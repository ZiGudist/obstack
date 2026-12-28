import "server-only";
import type { JobsSeen } from "@/components/alerts/job-seen";
import type { ScopedClickHouse } from "@/server/clickhouse";
import { forStore } from "@/server/telemetry-store";

/** How many names the form offers. A service that puts an id into the names of its traces has many. */
const MAX_JOBS = 500;

/** The names are read once, when somebody opens the form, over everything that is kept: a job of every
 *  week ran a week ago. */
const JOBS_TIMEOUT_S = 10;

/** Those that are not web requests come first, so that they are the ones that are left when there are too many. */
const JOBS_SQL = `
SELECT
    job                                                   AS name,
    job_service                                           AS service,
    toUInt8(max(method != ''))                            AS request,
    toString(toUnixTimestamp64Milli(max(ended)))          AS last_run_ms
FROM (
    SELECT
        max(max_end)                 AS ended,
        argMinIfMerge(root_name)     AS job,
        argMinIfMerge(root_method)   AS method,
        argMinIfMerge(root_service)  AS job_service
    FROM obstack.trace_summaries
    WHERE workspace_id = {workspace_id:String}
    GROUP BY workspace_id, trace_id
)
WHERE job != ''
GROUP BY job, job_service
ORDER BY request, max(ended) DESC, name, service
LIMIT {limit:UInt32}`;

const JOBS_SQL_PG = `
SELECT
    root_name                               AS name,
    root_service                            AS service,
    max((root_method <> '')::int)           AS request,
    (max(max_end) / 1000000)::text          AS last_run_ms
FROM telemetry.trace_summaries
WHERE workspace_id = {workspace_id:String} AND root_name <> ''
GROUP BY root_name, root_service
ORDER BY request, max(max_end) DESC, name, service
LIMIT {limit:UInt32}`;

/** Every name that the root of a trace had, with its service and its last run: what a rule on a job can watch. */
export async function jobsSeen(ch: ScopedClickHouse): Promise<JobsSeen> {
  const rows = await ch.queryRows<{ name: string; service: string; request: number; last_run_ms: string }>(
    forStore(JOBS_SQL, JOBS_SQL_PG),
    { limit: MAX_JOBS + 1 },
    JOBS_TIMEOUT_S,
  );
  return {
    jobs: rows.slice(0, MAX_JOBS).map((row) => ({
      name: row.name,
      service: row.service,
      lastRunAt: Math.min(Number(row.last_run_ms), Date.now()),
      request: Number(row.request) === 1,
    })),
    more: rows.length > MAX_JOBS,
  };
}
