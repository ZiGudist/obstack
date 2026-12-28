import assert from "node:assert/strict";
import test from "node:test";
import type { JobInterval } from "@/lib/alert-types";
import { conditionFrom, draftFrom, EMPTY_DRAFT, jobAlertHref, startForJob } from "./condition-draft";
import { jobHint, type JobSeen, type JobsSeen } from "./job-seen";

// run with: npm test --workspace apps/web

const NOW = Date.parse("2026-12-28T12:00:00Z");
const HOUR = 3_600_000;
const seen = (more: boolean, ...jobs: Partial<JobSeen>[]): JobsSeen => ({
  jobs: jobs.map((j) => ({ name: "Nightly backup", service: "cron", lastRunAt: NOW - 10 * HOUR, request: false, ...j })),
  more,
});
const draft = (job: string, service = "", every: JobInterval = "25h") => ({ ...EMPTY_DRAFT, source: "job" as const, job, service, every });
const hint = (d: ReturnType<typeof draft>, names: JobsSeen | null, failed = false) => jobHint(d, names, failed, NOW);

test("a name that no run has is warned about, and one that has runs says when the last was", () => {
  const names = seen(false, {}, { service: "cron-b", lastRunAt: NOW - 30 * HOUR });
  const known = hint(draft("Nightly backup", "cron"), names);
  assert.equal(known.warning, undefined);
  assert.match(known.text, /^It last ran at 2026-12-28 02:00 UTC\. Alerts when no run has ended for 25 hours,/);
  assert.match(known.text, /A failed run counts as a run/);
  // Without a service it is the newest of both, as the evaluator reads it.
  assert.match(hint(draft("Nightly backup"), names).text, /^It last ran at 2026-12-28 02:00 UTC/);

  for (const [job, service, says] of [
    ["Nightly bakcup", "", /^obstack has no run of Nightly bakcup\. Is it spelled exactly so\?/],
    ["nightly backup", "cron", /^obstack has no run of nightly backup from cron\./],
    ["Nightly backup ", "cron", /^obstack has no run of /],
    ["Nightly backup", "elsewhere", /^obstack has no run of Nightly backup from elsewhere\./],
  ] as const) {
    assert.match(hint(draft(job, service), names).warning ?? "", says, job);
  }
  assert.match(hint(draft("Other"), seen(true, {})).warning ?? "", /not among the names in the list, which does not have all of them/);
});

test("a rule that would alert at once says so", () => {
  const names = seen(false, { service: "cron-b", lastRunAt: NOW - 30 * HOUR });
  assert.equal(hint(draft("Nightly backup", "cron-b"), names).warning, "It last ran at 2026-12-27 06:00 UTC, so this rule alerts at once.");
  assert.equal(hint(draft("Nightly backup", "cron-b", "8d"), names).warning, undefined);
});

test("while the names are read nothing is called wrong, and when they cannot be read it says that", () => {
  assert.equal(hint(draft("Nightly backup"), null).warning, undefined);
  assert.match(hint(draft("Nightly backup"), null, true).warning ?? "", /could not be read/);
  assert.match(hint(draft(""), seen(false)).text, /^Choose the job\./);
});

test("the link from a run opens the form for its name, as it is", () => {
  const href = jobAlertHref("Sync / A&B +1", "n8n 2");
  const asked = new URL(href, "https://obstack.test").searchParams;
  const start = startForJob(asked.get("job")!, asked.get("service")!);
  assert.equal(start?.name, "Sync / A&B +1");
  assert.deepEqual(conditionFrom(start!.draft), { source: "job", job: "Sync / A&B +1", service: "n8n 2", every: "25h" });
  assert.equal(jobAlertHref("a", ""), "/app/alerts?job=a");
  assert.equal(startForJob(" ", "n8n"), null);
  // A name with a space at its end is another name, and stays one.
  const spaced = { source: "job", job: "backup ", service: null, every: "1h" } as const;
  assert.deepEqual(conditionFrom(draftFrom(spaced)), spaced);
});
