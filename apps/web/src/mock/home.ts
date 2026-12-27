import { homeHealth, type HomeHealth } from "@/lib/home-health";
import type { Issue } from "@/lib/issues-types";
import { sentences, spoken } from "@/lib/spoken";
import { demoThread } from "./agent";
import { NOW } from "./generate";
import { statCards } from "./metrics";
import { allTraces } from "./traces";

const HOUR = 3_600_000;
const INCIDENT_RUN = "c9d4e71f3a2b8c56";

/**
 * The demo's traces are a sample. For the layers its incident ran through, this
 * is the whole hour as its other screens count it: the alert's 41 failed
 * requests, each with its agent run, and the 35 refusals on the issues list.
 */
const WHOLE_HOUR: Partial<Record<Issue["layer"], number>> = { api: 41, agent: 41, llm: 35 };

/** The demo company's last hour, counted from its own traces by the rules a real workspace gets. */
export function demoHomeHealth(): HomeHealth {
  const issues = new Map<string, Issue>();
  for (const trace of allTraces) {
    const started = Date.parse(trace.startedAt);
    if (started < NOW - HOUR || started > NOW) continue;
    for (const span of trace.spans) {
      if (span.status !== "error") continue;
      // One retry of five is the same error as the other four.
      const title = (span.statusMessage ?? span.name).replace(/ \(attempt.*$/, "");
      const key = `${span.service} ${span.layer} ${title}`;
      const known = issues.get(key);
      const at = new Date(started + span.startMs).toISOString();
      if (!known) {
        const spark = [...Array<number>(23).fill(0), 1];
        issues.set(key, { fingerprint: key, title, service: span.service, layer: span.layer, count: 1, spark, firstSeenAt: at, lastSeenAt: at, status: "new", exampleTraceId: trace.id });
        continue;
      }
      known.count += 1;
      known.spark[23] += 1;
      if (at > known.lastSeenAt) Object.assign(known, { lastSeenAt: at, exampleTraceId: trace.id });
    }
  }
  for (const [layer, errors] of Object.entries(WHOLE_HOUR)) {
    const here = [...issues.values()].filter((issue) => issue.layer === layer);
    const main = here.find((issue) => issue.exampleTraceId === INCIDENT_RUN) ?? here[0];
    main.count = main.spark[23] = errors - here.reduce((sum, issue) => sum + (issue === main ? 0 : issue.count), 0);
  }
  const found = demoThread("demo-error-rate")!;
  return homeHealth({
    inbox: [
      {
        id: found.id,
        title: found.title,
        detail: "",
        severity: "critical",
        at: found.updatedAt,
        isNew: true,
        thread: { id: found.id, outcome: found.outcome, finding: sentences(spoken(found.turns[0].answer).text)[0] },
        request: null,
      },
    ],
    incidents: [],
    issues: [...issues.values()],
    issuesCut: false,
    requests: Number(statCards[0].value.replace(/\D/g, "")),
    nowMs: NOW,
  });
}
