/**
 * Horus in the demo: one request in each state that matters, about the errors its other
 * screens show. The runs they quote are the ones a visitor can open.
 */

import type { FixPage, FixProblem, FixRequest, FixRequestSummary, FixesPage, FixStep, Repository } from "@/lib/fix-types";
import { NOW } from "./generate";
import { alertChannels } from "./intelligence";
import { members } from "./workspace";
import { oomTrace, rateTrace, slowTrace } from "./stories";

const OWNER = members[0].name;
const MEMBER = members[1].name;

/** "13:22" of the demo's day, or a whole time for another day. */
const at = (time: string): string => (time.includes("T") ? `${time}:00.000Z` : `2026-08-09T${time.length === 5 ? `${time}:00` : time}.000Z`);

function record(...lines: [time: string, actor: FixStep["actor"], kind: FixStep["kind"], text: string, detail?: string, who?: string][]): FixStep[] {
  return lines.map(([time, actor, kind, text, detail = "", who = OWNER], i) => ({
    id: String(i + 1),
    at: at(time),
    actor,
    who: actor === "person" ? who : null,
    kind,
    text,
    detail,
  }));
}

const problem = (key: string, title: string, service: string, occurrences: number, seen: [first: string, last: string], rest: Partial<FixProblem> = {}): FixProblem => ({
  key,
  source: "error",
  main: true,
  title,
  service,
  occurrences,
  traceId: null,
  firstSeenAt: at(seen[0]),
  lastSeenAt: at(seen[1]),
  ...rest,
});

/** What nobody has decided yet. The first problem gives the request its title and its times. */
function request(
  id: string,
  problems: [FixProblem, ...FixProblem[]],
  rest: Partial<FixRequest> & Pick<FixRequest, "status" | "environment" | "environmentKind" | "evidence" | "steps">,
): FixRequest {
  const [{ title, service, occurrences, firstSeenAt, lastSeenAt }] = problems;
  return {
    id,
    urgency: "quiet",
    title,
    service,
    occurrences,
    firstSeenAt,
    lastSeenAt,
    createdAt: rest.steps[0].at,
    updatedAt: rest.steps[rest.steps.length - 1].at,
    repository: null,
    prUrl: null,
    verdict: null,
    openedBy: null,
    decidedBy: null,
    decidedAt: null,
    problems,
    suggestedRepository: null,
    repositoryPublic: null,
    baseBranch: null,
    costUsd: 0,
    result: null,
    refused: null,
    outcome: "",
    branch: null,
    prNumber: null,
    verdictAt: null,
    ...rest,
  };
}

/** The text of a pull request, in the form in which the product writes it. */
const pullRequest = ({ wrong, changed, tested, unsure }: { wrong: string; changed: string; tested: string[]; unsure: string[] }): string =>
  [
    "### What was wrong",
    wrong,
    "### What changed",
    changed,
    "### What was tested",
    tested.map((line) => `- ${line}`).join("\n"),
    "### What is not certain",
    unsure.map((line) => `- ${line}`).join("\n") || "Horus named nothing.",
    "---",
    "Prepared by Horus, an agent of obstack, from a problem it saw. A person in your team approved the work and asked for this pull request. obstack does not merge it or deploy it: please review it like any other change.",
  ].join("\n\n");

const outOfMemory = request(
  "FIX-36",
  [
    problem("oom", "OOMKilled: agent-worker exceeded 512Mi during streaming", "agent-worker", 3, ["12:31:08", "13:22:45"], { traceId: oomTrace.id }),
    problem("truncated", "LLM completion truncated (finish_reason=truncated)", "agent-worker", 3, ["12:31:08", "13:22:45"], { main: false, traceId: oomTrace.id }),
    problem("reply-502", "POST /v1/tickets/{id}/reply: 502 Bad Gateway", "gateway", 3, ["12:31:09", "13:22:46"], { main: false, traceId: oomTrace.id }),
  ],
  {
    status: "waiting",
    urgency: "now",
    environment: "production",
    environmentKind: "production",
    suggestedRepository: "loopwork/agent-worker",
    evidence: {
      facts: [
        { label: "Runs affected", value: "3 of 1,204 in the last 24 hours" },
        { label: "People affected", value: "2, both at Meridian Labs" },
        { label: "Where it begins", value: "draft_reply in agent-worker" },
        { label: "Began", value: "12:31 UTC, 51 minutes after a deploy" },
      ],
      runs: [
        {
          traceId: oomTrace.id,
          title: "POST /v1/tickets/{id}/reply, 4.9 s, failed",
          text: [
            "POST /v1/tickets/{id}/reply  gateway  4,940 ms  ERROR 502 Bad Gateway",
            "  auth.verify + pg.query tickets  gateway  26 ms  ok",
            "  support-agent.run  agent-worker  4,860 ms  ERROR step draft_reply failed: completion truncated",
            "    classify_intent  agent-worker  402 ms  ok",
            "    search_kb  tools  311 ms  ok",
            "    fetch_customer  tools  187 ms  ok",
            "    draft_reply  agent-worker  3,390 ms  ERROR stream aborted: connection reset (finish_reason=truncated)",
            "",
            "Pod agent-worker-7d9fb-kx2rq: OOMKilled at +4,210 ms, memory limit 512Mi, restart #3 in 1h",
          ].join("\n"),
        },
      ],
      logs: [
        { at: at("13:22:42"), severity: "WARN", service: "agent-worker", body: "memory pressure: rss 447MiB / limit 512Mi" },
        { at: at("13:22:44"), severity: "WARN", service: "agent-worker", body: "memory pressure: rss 498MiB / limit 512Mi" },
        { at: at("13:22:45"), severity: "FATAL", service: "agent-worker", body: 'OOMKilled: container "app" in pod agent-worker-7d9fb-kx2rq exceeded memory limit (512Mi)' },
        { at: at("13:22:45"), severity: "ERROR", service: "agent-worker", body: "draft_reply: stream aborted — connection reset by peer" },
        { at: at("13:22:45"), severity: "ERROR", service: "agent-worker", body: "support-agent.run failed: no retry budget remaining (max_retries=0 for streaming steps)" },
      ],
      changes: [{ at: at("11:40"), title: "deploy f4a2c91: tightened draft_reply system prompt", who: "nour", ref: "f4a2c91", href: null }],
      missing: [],
    },
    steps: record(
      ["13:23", "obstack", "opened", "Opened this request: a new error, seen 3 times so far."],
      ["13:24", "obstack", "seen", "Also seen here: POST /v1/tickets/{id}/reply: 502 Bad Gateway"],
    ),
  },
);

const badTicketIds = request(
  "FIX-35",
  [problem("uuid-lines", 'Log lines: "invalid input syntax for type uuid"', "loopwork-web", 1, ["10:20", "13:28"], { source: "rule" })],
  {
    status: "waiting",
    environment: "staging",
    environmentKind: "staging",
    suggestedRepository: "loopwork/web",
    evidence: {
      facts: [
        { label: "Alert rule", value: "Import errors in staging" },
        { label: "Measured", value: "26 lines in 60 minutes, more than 10" },
        { label: "Fires since", value: "10:20 UTC, in 4 different hours" },
      ],
      runs: [],
      logs: [
        { at: at("13:12:04"), severity: "INFO", service: "loopwork-web", body: "ticket search: q=TK-58213 filter=customer" },
        { at: at("13:12:04"), severity: "ERROR", service: "loopwork-web", body: 'ticket search failed: invalid input syntax for type uuid: "TK-58213"' },
        { at: at("13:28:37"), severity: "ERROR", service: "loopwork-web", body: 'ticket search failed: invalid input syntax for type uuid: "TK-58291"' },
      ],
      changes: [{ at: at("09:52"), title: "deploy 2be90c4: search tickets by customer", who: "omar", ref: "2be90c4", href: null }],
      missing: ["The runs: this service sends its log lines and no traces."],
    },
    steps: record(["13:20", "obstack", "opened", "Opened this request: the alert rule “Import errors in staging” is firing."]),
  },
);

const knowledgeTimeouts = request(
  "FIX-34",
  [
    problem("search-kb", "search_kb: timeout after 5000ms", "tools", 26, ["09:14:02", "12:58:10"], { traceId: slowTrace.id }),
    problem("low-context", "review_reply: confidence 0.41 is under the limit of 0.7", "agent-worker", 9, ["09:14:19", "12:58:26"], { main: false, traceId: slowTrace.id }),
  ],
  {
    status: "working",
    environment: "production",
    environmentKind: "production",
    openedBy: MEMBER,
    decidedBy: OWNER,
    decidedAt: at("13:36"),
    repository: "loopwork/tools",
    repositoryPublic: false,
    baseBranch: "main",
    suggestedRepository: "loopwork/tools",
    costUsd: 0.46,
    // Without an address: a made-up one would lead to somebody else's Linear.
    ticket: { identifier: "ENG-118", url: null, status: "In Progress" },
    evidence: {
      facts: [
        { label: "Runs affected", value: "9 of 1,204 in the last 24 hours" },
        { label: "Where it begins", value: "search_kb in tools, three tries of 5 s each" },
        { label: "What people saw", value: "an answer after 16 s, written without the knowledge base" },
      ],
      runs: [
        {
          traceId: slowTrace.id,
          title: "POST /v1/chat, 16.4 s, answered",
          text: [
            "POST /v1/chat  gateway  16,420 ms  ok",
            "  support-agent.run  agent-worker  16,350 ms  ok, completed via fallback path (no KB context)",
            "    classify_intent  agent-worker  380 ms  ok",
            "    search_kb  tools  5,000 ms  ERROR timeout after 5000ms (attempt 1/3)",
            "    search_kb  tools  5,000 ms  ERROR timeout after 5000ms (attempt 2/3)",
            "    search_kb  tools  5,000 ms  ERROR timeout after 5000ms (attempt 3/3)",
          ].join("\n"),
        },
      ],
      logs: [
        { at: at("12:57:54"), severity: "WARN", service: "kb-service", body: "reindex in progress — queries queued" },
        { at: at("12:57:59"), severity: "ERROR", service: "tools", body: "search_kb timed out after 5000ms (attempt 1/3)" },
        { at: at("12:58:10"), severity: "ERROR", service: "tools", body: "search_kb timed out after 5000ms (attempt 3/3)" },
      ],
      changes: [],
      missing: [],
    },
    steps: record(
      ["13:34", "person", "opened", "Asked for a fix.", "", MEMBER],
      ["13:34", "obstack", "note", "Made ticket ENG-118 in Linear."],
      ["13:36", "person", "approved", "Said yes in Slack, in loopwork/tools."],
      ["13:36", "obstack", "started", "Started Horus on loopwork/tools, from main at 9c41d07. It can read that repository and nothing else."],
      ["13:37", "agent", "read", "Read tools/search_kb.py and tools/http.py"],
      ["13:38", "agent", "note", "Every try waits the full 5 seconds, also while the knowledge base says that it is rebuilding its index."],
      [
        "13:38",
        "agent",
        "command",
        "Ran pytest tests/test_search_kb.py",
        "tests/test_search_kb.py ....F                                    [100%]\n\n=================================== FAILURES ===================================\n__________________ test_does_not_wait_for_an_index_rebuild ___________________\n\n    async def test_does_not_wait_for_an_index_rebuild(kb):\n        kb.reindexing = True\n        with pytest.raises(KnowledgeBaseBusy):\n>           await search_kb(\"sso okta\", client=kb.client)\nE           Failed: DID NOT RAISE KnowledgeBaseBusy\n\n========================= 1 failed, 4 passed in 5.31s ==========================",
      ],
      ["13:39", "agent", "edit", "Changed tools/search_kb.py"],
    ),
  },
);

/** Made with `git diff`, so that its line numbers are right. */
const RETRY_PATCH = `diff --git a/agent_worker/llm/retry.py b/agent_worker/llm/retry.py
--- a/agent_worker/llm/retry.py
+++ b/agent_worker/llm/retry.py
@@ -4,7 +4,7 @@ import asyncio
 
 from agent_worker.errors import RateLimited
 
-MAX_ATTEMPTS = 5
+MAX_ATTEMPTS = 2
 BASE_DELAY_S = 0.5
 
 
@@ -12,7 +12,9 @@ async def with_retries(call, *, deadline):
     for attempt in range(1, MAX_ATTEMPTS + 1):
         try:
             return await call()
-        except RateLimited:
-            if attempt == MAX_ATTEMPTS:
+        except RateLimited as limited:
+            # The provider says when it takes calls again. Asking sooner only adds load.
+            delay = limited.retry_after or BASE_DELAY_S * 2 ** (attempt - 1)
+            if attempt == MAX_ATTEMPTS or delay >= deadline.remaining():
                 raise
-            await asyncio.sleep(BASE_DELAY_S * 2 ** (attempt - 1))
+            await asyncio.sleep(delay)
diff --git a/tests/llm/test_retry.py b/tests/llm/test_retry.py
--- a/tests/llm/test_retry.py
+++ b/tests/llm/test_retry.py
@@ -13,4 +13,16 @@ async def test_returns_the_first_answer(sleeps):
 async def test_gives_up_after_the_last_attempt(sleeps):
     with pytest.raises(RateLimited):
         await with_retries(failing_call(9), deadline=FakeDeadline(60))
-    assert sleeps == [0.5, 1, 2, 4]
+    assert sleeps == [0.5]
+
+
+async def test_waits_as_long_as_the_provider_asks(sleeps):
+    call = failing_call(1, retry_after=3)
+    assert await with_retries(call, deadline=FakeDeadline(10)) == "ok"
+    assert sleeps == [3]
+
+
+async def test_does_not_wait_past_the_deadline(sleeps):
+    with pytest.raises(RateLimited):
+        await with_retries(failing_call(1, retry_after=21), deadline=FakeDeadline(10))
+    assert sleeps == []
`;

const RETRY_DOUBTS = [
  "Two tries is a guess. If the provider often recovers within a second, three may be better.",
  "The import still shares its limit with live traffic. This change makes that less bad and does not solve it.",
];

const rateLimit = request(
  "FIX-33",
  [
    problem("provider-429", "LLM provider: 429 rate_limit_exceeded", "agent-worker", 35, ["13:05:02", "13:06:04"], { traceId: rateTrace.id }),
    problem("bulk-504", "POST /v1/tickets/bulk: 504 deadline exceeded", "gateway", 41, ["13:05:12", "13:06:14"], { main: false, traceId: rateTrace.id }),
    problem("rule-error-rate", "Error rate: 14.2% > 5%", "", 1, ["13:06:10", "13:30:10"], { main: false, source: "rule" }),
  ],
  {
    status: "ready",
    urgency: "now",
    environment: "production",
    environmentKind: "production",
    decidedBy: OWNER,
    decidedAt: at("13:12"),
    repository: "loopwork/agent-worker",
    repositoryPublic: false,
    baseBranch: "main",
    suggestedRepository: "loopwork/agent-worker",
    costUsd: 1.18,
    result: {
      title: "Stop retrying a rate limit that has not ended",
      body: pullRequest({
        wrong:
          "The retry loop in `agent_worker/llm/retry.py` ignores the Retry-After header. During the import at 13:05 UTC every request asked 5 times while the provider still refused, which made the load worse and used up the gateway's 10 seconds.",
        changed: "- waits as long as Retry-After says\n- gives up at once when that is longer than the request has left\n- tries 2 times instead of 5",
        tested: ["`pytest tests/llm`: passed", "`ruff check agent_worker tests`: passed"],
        unsure: RETRY_DOUBTS,
      }),
      cause:
        "The retry loop in agent_worker/llm/retry.py ignores the Retry-After header. During the import at 13:05 UTC every request asked 5 times while the provider still refused, which made the load worse and used up the gateway's 10 seconds.",
      tests: [
        { command: "pytest tests/llm", passed: true },
        { command: "ruff check agent_worker tests", passed: true },
      ],
      unsure: RETRY_DOUBTS,
      patch: RETRY_PATCH,
      files: [
        { path: "agent_worker/llm/retry.py", change: "changed", added: 6, removed: 4 },
        { path: "tests/llm/test_retry.py", change: "changed", added: 13, removed: 1 },
      ],
    },
    evidence: {
      facts: [
        { label: "Runs affected", value: "41 of 1,204 in the last 24 hours" },
        { label: "People affected", value: "3 customers, all of them importing" },
        { label: "Where it begins", value: "classify_intent in agent-worker" },
      ],
      runs: [
        {
          traceId: rateTrace.id,
          title: "POST /v1/tickets/bulk, 10.0 s, failed",
          text: [
            "POST /v1/tickets/bulk  gateway  10,000 ms  ERROR 504 deadline exceeded",
            "  support-agent.run  agent-worker  9,950 ms  ERROR deadline exceeded during retry backoff",
            "    classify_intent  agent-worker  192 ms  ERROR 429 rate_limit_exceeded (attempt 1/5), backoff 500ms",
            "    classify_intent  agent-worker  204 ms  ERROR 429 rate_limit_exceeded (attempt 2/5), backoff 1s",
            "    classify_intent  agent-worker  216 ms  ERROR 429 rate_limit_exceeded (attempt 3/5), backoff 2s",
            "    classify_intent  agent-worker  228 ms  ERROR 429 rate_limit_exceeded (attempt 4/5), backoff 4s",
            "    classify_intent  agent-worker  240 ms  ERROR 429 rate_limit_exceeded (attempt 5/5)",
          ].join("\n"),
        },
      ],
      logs: [
        { at: at("13:05:15"), severity: "WARN", service: "agent-worker", body: "queue depth 214 (normal <10) — worker concurrency saturated" },
        { at: at("13:05:21"), severity: "WARN", service: "agent-worker", body: "provider 429 rate_limit_exceeded — retry 4/5 in 4000ms (Retry-After: 21s, ignored)" },
        { at: at("13:05:26"), severity: "ERROR", service: "agent-worker", body: "gateway deadline exceeded (10s) — request abandoned mid-backoff" },
      ],
      changes: [
        { at: at("13:04"), title: "zendesk-migration backfill started", who: "omar", ref: null, href: null },
        { at: at("11:40"), title: "deploy f4a2c91: tightened draft_reply system prompt", who: "nour", ref: "f4a2c91", href: null },
      ],
      missing: [],
    },
    steps: record(
      ["13:07", "obstack", "opened", "Opened this request: the alert rule “Error rate” is firing."],
      ["13:07", "obstack", "seen", "Also seen here: POST /v1/tickets/bulk: 504 deadline exceeded"],
      ["13:12", "person", "approved", "Said yes, in loopwork/agent-worker."],
      ["13:12", "obstack", "started", "Started Horus on loopwork/agent-worker, from main at f4a2c91. It can read that repository and nothing else."],
      ["13:14", "agent", "read", "Read agent_worker/llm/client.py and agent_worker/llm/retry.py"],
      ["13:16", "agent", "note", "The loop waits by its own clock and never looks at Retry-After, which was 21 seconds."],
      ["13:19", "agent", "edit", "Changed agent_worker/llm/retry.py and tests/llm/test_retry.py"],
      ["13:21", "agent", "command", "Ran pytest tests/llm", "..............                                                           [100%]\n14 passed in 0.86s"],
      ["13:22", "agent", "command", "Ran ruff check agent_worker tests", "All checks passed!"],
      ["13:23", "obstack", "finished", "The change is ready to read: 2 files, 19 lines added and 5 removed. obstack checked that it fits the code and adds no secret."],
    ),
  },
);

const oldSecret = request(
  "FIX-31",
  [problem("webhook-signature", "Webhook: invalid signature from zendesk (stale secret)", "gateway", 13, ["2026-08-04T06:12", "2026-08-04T09:40"])],
  {
    status: "merged",
    urgency: "now",
    environment: "production",
    environmentKind: "production",
    decidedBy: OWNER,
    decidedAt: at("2026-08-04T08:21"),
    repository: "loopwork/gateway",
    repositoryPublic: false,
    baseBranch: "main",
    suggestedRepository: "loopwork/gateway",
    costUsd: 0.87,
    branch: "obstack/fix-31",
    prNumber: 212,
    prUrl: "https://git.loopwork.example/gateway/pull/212",
    verdict: "stopped",
    verdictAt: at("2026-08-05T09:48"),
    evidence: {
      facts: [
        { label: "Runs affected", value: "13 of 310 webhooks" },
        { label: "Where it begins", value: "webhook.verify_signature in gateway" },
      ],
      runs: [],
      logs: [{ at: at("2026-08-04T06:12"), severity: "WARN", service: "gateway", body: "webhook refused: invalid signature (source=zendesk)" }],
      changes: [{ at: at("2026-08-04T06:05"), title: "Zendesk webhook signing secret rotated", who: "salma", ref: null, href: null }],
      missing: [],
    },
    result: {
      title: "Accept the old webhook secret while a new one is rolled out",
      body: pullRequest({
        wrong: "The gateway kept one webhook secret. During a rotation Zendesk still signs with the one before it, so 13 webhooks were refused.",
        changed: "The signature is checked against the current secret and then against the one before it.",
        tested: ["`npm test -- webhooks`: passed"],
        unsure: [],
      }),
      cause: "The gateway kept one webhook secret. During a rotation Zendesk still signs with the one before it, so those webhooks were refused.",
      tests: [{ command: "npm test -- webhooks", passed: true }],
      unsure: [],
      patch: `diff --git a/src/webhooks/verify.ts b/src/webhooks/verify.ts
--- a/src/webhooks/verify.ts
+++ b/src/webhooks/verify.ts
@@ -8,5 +8,6 @@ const sign = (secret: string, body: string) =>
 
 export function isSigned(body: string, signature: string, secrets: WebhookSecrets): boolean {
-  return safeEqual(sign(secrets.current, body), signature);
+  // Zendesk signs with the previous secret until its own rotation is through.
+  return [secrets.current, secrets.previous].some((secret) => secret && safeEqual(sign(secret, body), signature));
 }
 
`,
      files: [{ path: "src/webhooks/verify.ts", change: "changed", added: 2, removed: 1 }],
    },
    steps: record(
      ["2026-08-04T08:15", "obstack", "opened", "Opened this request: a new error, seen 9 times so far."],
      ["2026-08-04T08:21", "person", "approved", "Said yes, in loopwork/gateway."],
      ["2026-08-04T08:21", "obstack", "started", "Started Horus on loopwork/gateway, from main at 71be3d8. It can read that repository and nothing else."],
      ["2026-08-04T08:26", "agent", "edit", "Changed src/webhooks/verify.ts"],
      ["2026-08-04T08:29", "agent", "command", "Ran npm test -- webhooks", "Test Files  1 passed (1)\n     Tests  6 passed (6)"],
      ["2026-08-04T08:30", "obstack", "finished", "The change is ready to read: 1 file, 2 lines added and 1 removed. obstack checked that it fits the code and adds no secret."],
      ["2026-08-04T09:02", "person", "pull_request", "Opened pull request #212 as a draft, on the branch obstack/fix-31."],
      ["2026-08-04T09:41", "obstack", "merged", "Pull request #212 was merged. In a day, Horus looks whether the problem stopped."],
      ["2026-08-05T09:48", "obstack", "checked", "A day after the merge, the problem was not seen in the last 12 hours, and the service is still in use."],
    ),
  },
);

const deadlocks = request(
  "FIX-28",
  [problem("deadlock", "Postgres: deadlock_detected (40P01) on tickets batch update", "sync-worker", 12, ["2026-08-01T02:00", "2026-08-01T13:10"])],
  {
    status: "declined",
    environment: "staging",
    environmentKind: "staging",
    decidedBy: OWNER,
    decidedAt: at("2026-08-01T14:05"),
    evidence: null,
    steps: record(
      ["2026-08-01T13:15", "obstack", "opened", "Opened this request: the same error 12 times in 5 different hours."],
      ["2026-08-01T14:05", "person", "declined", "Said no. Horus will not ask about this again for 7 days."],
    ),
  },
);

const requests: FixRequest[] = [outOfMemory, badTicketIds, knowledgeTimeouts, rateLimit, oldSecret, deadlocks];

const summary = (full: FixRequest): FixRequestSummary => {
  const { id, status, urgency, title, service, environment, environmentKind, occurrences } = full;
  const { firstSeenAt, lastSeenAt, createdAt, updatedAt, repository, prUrl, verdict, ticket } = full;
  return { id, status, urgency, title, service, environment, environmentKind, occurrences, firstSeenAt, lastSeenAt, createdAt, updatedAt, repository, prUrl, verdict, ticket };
};

const shared = { fixer: "ready", allowance: { monthly: null, used: 4 }, isOwner: true } as const;

export const demoFixes: FixesPage = {
  ...shared,
  requests: requests.map(summary),
  settings: { watching: true, channelId: "ch-incidents", checkedAt: at("13:37") },
  environments: [
    { name: "production", kind: "production", chosen: false, services: ["gateway", "agent-worker", "tools", "llm-router", "sync-worker"] },
    { name: "staging", kind: "staging", chosen: false, services: ["loopwork-web", "sync-worker"] },
    { name: "prod-replay", kind: "development", chosen: true, services: ["agent-worker"] },
  ],
  unnamedServices: ["notifier"],
  channels: alertChannels.map(({ id, name, kind }) => ({ id, name, isSlack: kind === "slack_webhook" })),
  connections: [{ id: "git-loopwork", account: "loopwork", connectedAt: at("2026-07-28T10:04") }],
  // Connected a few minutes ago, so only the request that was opened since has a ticket.
  linear: {
    connection: { workspace: "Loopwork", team: { id: "team-engineering", key: "ENG", name: "Engineering" }, problem: null, isBroken: false, tellChannel: true, connectedAt: at("13:31") },
  },
  // Connected before the two newest requests, and the yes to one of them came from there.
  slack: {
    connection: { team: "Loopwork", channel: "#horus", problem: null, isBroken: false, connectedAt: at("13:10") },
    isLinked: true,
    linkedOwners: 1,
  },
};

export const demoRepositories: Repository[] = ["agent-worker", "gateway", "tools", "web"].map((name, i) => ({
  connectionId: "git-loopwork",
  id: String(i + 1),
  name: `loopwork/${name}`,
  isPublic: false,
  defaultBranch: "main",
}));

export function demoFix(id: string): FixPage | null {
  const found = requests.find((one) => one.id === id);
  return found ? { ...shared, request: found } : null;
}

/** The sample request about an error of the demo's Issues page, by its fingerprint. */
const ABOUT: Record<string, FixRequest> = {
  "search_kb timeout after 5000ms": knowledgeTimeouts,
  "provider 429 rate_limit_exceeded": rateLimit,
  "OOMKilled agent-worker 512Mi": outOfMemory,
  "completion truncated finish_reason": outOfMemory,
  "webhook signature invalid zendesk": oldSecret,
};

export const demoFixFor = (fingerprint: string): string | null => ABOUT[fingerprint]?.id ?? null;

/** The demo's own time, by which its pages say how long ago something was. */
export const demoNowMs = NOW;
