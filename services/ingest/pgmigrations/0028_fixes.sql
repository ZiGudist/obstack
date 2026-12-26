-- Fixes: obstack sees a problem in one of a workspace's environments, asks to work
-- on it, and an agent prepares a change that a person reviews. Everything here is
-- written by the web app; ingest only owns the tables.

-- No row means the default: obstack does not look for problems until an owner says so.
-- channel_id is where an urgent request is announced; without one it is only on the page.
-- checked_at is when the workspace was last looked at, and moving it is the claim: of two
-- schedulers that arrive together, one gets the workspace.
CREATE TABLE IF NOT EXISTS fix_settings
(
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces (id) ON DELETE CASCADE,
    watching     BOOLEAN NOT NULL DEFAULT false,
    channel_id   TEXT NULL REFERENCES notification_channels (id) ON DELETE SET NULL,
    checked_at   TIMESTAMPTZ NULL,
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS fix_settings_checked_at_idx
    ON fix_settings (checked_at NULLS FIRST) WHERE watching;

-- What an owner says an environment's name means. A name without a row is read by
-- lib/environments.ts, which knows the usual spellings.
CREATE TABLE IF NOT EXISTS environment_groups
(
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    name         TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
    kind         TEXT NOT NULL CHECK (kind IN ('production', 'staging', 'development')),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, name)
);

-- An installation of obstack's GitHub App on a customer's account. installation_id is
-- not a secret: without the app's private key, which is never in the database, it opens
-- nothing. A row is written only after GitHub has confirmed that the person connecting
-- it can see that installation. host_user_id is that person's number on GitHub: the
-- installation keeps its access when they lose theirs, so GitHub is asked about them
-- again before anything is done through it.
CREATE TABLE IF NOT EXISTS git_connections
(
    id              TEXT PRIMARY KEY,
    workspace_id    TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    host            TEXT NOT NULL CHECK (host IN ('github')),
    installation_id TEXT NOT NULL CHECK (installation_id <> ''),
    account         TEXT NOT NULL CHECK (account <> ''),
    host_user_id    TEXT NOT NULL CHECK (host_user_id <> ''),
    connected_by    TEXT NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (workspace_id, host, installation_id)
);

-- One request to work on one problem.
--
--   waiting -> working -> ready -> opened -> merged
--      |          |         |         |
--   declined   stopped    stopped   closed        and failed from any of the working ones
--   expired
--
-- evidence quotes telemetry, so it must not outlive what the plan keeps: it is emptied
-- at evidence_expires_at, and so is every detail of its steps. The request and its steps
-- stay, because they are the record of who agreed to what and what was done. JSON and not
-- JSONB, as in 0018: JSONB refuses the stray NULs and half characters that log lines carry.
--
-- run_secret is the sealed key the running agent reads the repository with, kept only so
-- that it can be cancelled when the work ends, and emptied then. lease_until is the claim
-- on a request while one process moves it on: that takes calls to other services, which a
-- transaction must not be held open for. A request that was stopped while its agent was
-- being asked for keeps both: until the claim is over there can still be a run to end.
--
-- may_give_back says that the month's count holds this request and no agent has run for
-- it. Whoever gives it back takes that away in the same statement, so it is given back once.
CREATE TABLE IF NOT EXISTS fix_requests
(
    id                  TEXT PRIMARY KEY,
    workspace_id        TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    status              TEXT NOT NULL DEFAULT 'waiting' CHECK (status IN
        ('waiting', 'working', 'ready', 'opened', 'merged', 'closed', 'declined', 'expired', 'stopped', 'failed')),
    urgency             TEXT NOT NULL CHECK (urgency IN ('now', 'quiet')),
    title               TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 200),
    service             TEXT NOT NULL DEFAULT '',
    environment         TEXT NOT NULL DEFAULT '',
    environment_kind    TEXT NOT NULL CHECK (environment_kind IN ('production', 'staging', 'development', 'unknown')),
    -- NULL when obstack opened it itself.
    opened_by           TEXT NULL,
    evidence            JSON NULL CHECK (evidence IS NULL OR json_typeof(evidence) = 'object'),
    evidence_expires_at TIMESTAMPTZ NOT NULL,
    suggested_repository TEXT NULL,

    decided_by          TEXT NULL,
    decided_at          TIMESTAMPTZ NULL,
    connection_id       TEXT NULL REFERENCES git_connections (id) ON DELETE SET NULL,
    repository_id       TEXT NULL,
    repository          TEXT NULL,
    repository_public   BOOLEAN NULL,
    base_branch         TEXT NULL,
    base_sha            TEXT NULL,

    run_ref             TEXT NULL,
    run_cursor          TEXT NULL,
    run_secret          TEXT NULL,
    run_deadline        TIMESTAMPTZ NULL,
    lease_until         TIMESTAMPTZ NULL,
    may_give_back       BOOLEAN NOT NULL DEFAULT false,
    cost_usd            DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
    result              JSON NULL CHECK (result IS NULL OR json_typeof(result) = 'object'),
    -- Why it stopped, failed or expired, as the sentence the page shows.
    outcome             TEXT NOT NULL DEFAULT '' CHECK (char_length(outcome) <= 1000),

    opened_pr_by        TEXT NULL,
    branch              TEXT NULL,
    pr_number           INTEGER NULL,
    pr_url              TEXT NULL,
    merged_at           TIMESTAMPTZ NULL,
    -- What obstack saw after the merge. NULL while it is still looking.
    verdict             TEXT NULL CHECK (verdict IN ('stopped', 'continues', 'no_traffic')),
    verdict_at          TIMESTAMPTZ NULL,

    created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
    ended_at            TIMESTAMPTZ NULL,

    CHECK ((decided_by IS NULL) = (decided_at IS NULL)),
    -- Nothing past the wait without a person who said yes, and to what.
    CHECK (status NOT IN ('working', 'ready', 'opened', 'merged', 'closed', 'stopped', 'failed')
           OR (decided_by IS NOT NULL AND repository IS NOT NULL AND repository_id IS NOT NULL)),
    -- No pull request without a person who asked for it.
    CHECK (pr_url IS NULL OR opened_pr_by IS NOT NULL),
    CHECK (status NOT IN ('opened', 'merged', 'closed') OR pr_url IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS fix_requests_workspace_id_created_at_idx
    ON fix_requests (workspace_id, created_at DESC);
-- What a scheduler has to move on.
CREATE INDEX IF NOT EXISTS fix_requests_live_idx
    ON fix_requests (status, updated_at) WHERE status IN ('waiting', 'working', 'ready', 'opened', 'merged');
CREATE INDEX IF NOT EXISTS fix_requests_evidence_expires_at_idx
    ON fix_requests (evidence_expires_at) WHERE evidence IS NOT NULL;
CREATE INDEX IF NOT EXISTS fix_requests_connection_id_idx
    ON fix_requests (connection_id) WHERE connection_id IS NOT NULL;

-- What a request is about: the problem it was opened for, and those seen beside it while
-- it is open, which join it instead of opening another. live is true while the request is
-- open, and the partial index on it is what makes "one problem, one open request" a rule
-- of the database and not of the code that writes to it. told is true once people know of
-- it: a message said it, or one of them asked for it. An urgent one is said once.
CREATE TABLE IF NOT EXISTS fix_problems
(
    request_id    TEXT NOT NULL REFERENCES fix_requests (id) ON DELETE CASCADE,
    workspace_id  TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    problem_key   TEXT NOT NULL CHECK (problem_key <> ''),
    source        TEXT NOT NULL CHECK (source IN ('error', 'rule', 'slo')),
    live          BOOLEAN NOT NULL DEFAULT true,
    -- The one the request was opened for.
    main          BOOLEAN NOT NULL,
    told          BOOLEAN NOT NULL DEFAULT false,
    title         TEXT NOT NULL,
    service       TEXT NOT NULL DEFAULT '',
    occurrences   BIGINT NOT NULL DEFAULT 1 CHECK (occurrences >= 1),
    trace_id      TEXT NULL,
    first_seen_at TIMESTAMPTZ NOT NULL,
    last_seen_at  TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (request_id, problem_key)
);

CREATE UNIQUE INDEX IF NOT EXISTS fix_problems_one_open_idx
    ON fix_problems (workspace_id, problem_key) WHERE live;
CREATE INDEX IF NOT EXISTS fix_problems_workspace_id_problem_key_idx
    ON fix_problems (workspace_id, problem_key);

-- The record: everything that was asked, agreed and done, in order. Rows are only ever
-- added. detail is what a command printed. It can quote telemetry, so it is emptied with
-- the evidence, at evidence_expires_at of its request. person_id is a soft reference to
-- the library-shaped "user" table, as in 0018.
CREATE TABLE IF NOT EXISTS fix_steps
(
    id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    request_id   TEXT NOT NULL REFERENCES fix_requests (id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    actor        TEXT NOT NULL CHECK (actor IN ('obstack', 'agent', 'person')),
    person_id    TEXT NULL,
    kind         TEXT NOT NULL CHECK (kind IN
        ('opened', 'seen', 'approved', 'declined', 'started', 'read', 'command', 'edit', 'note',
         'finished', 'stopped', 'failed', 'expired', 'pull_request', 'merged', 'closed', 'checked')),
    text         TEXT NOT NULL CHECK (char_length(text) BETWEEN 1 AND 2000),
    detail       TEXT NOT NULL DEFAULT '' CHECK (char_length(detail) <= 8000),
    CHECK ((actor = 'person') = (person_id IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS fix_steps_request_id_id_idx ON fix_steps (request_id, id);
-- What is still to be emptied.
CREATE INDEX IF NOT EXISTS fix_steps_detail_idx ON fix_steps (request_id) WHERE detail <> '';

-- How many fixes the hosted agent may do for a workspace each month. No row means none
-- where plans apply. It is a table of its own and not a column of plans, because the first
-- workspaces get it one by one, before a plan includes it.
CREATE TABLE IF NOT EXISTS fix_allowances
(
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces (id) ON DELETE CASCADE,
    monthly      INTEGER NOT NULL CHECK (monthly >= 0),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 0006's explain_runs, for fixes: counted in one statement that checks the limit.
CREATE TABLE IF NOT EXISTS fix_runs
(
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    period_start DATE NOT NULL,
    used         INTEGER NOT NULL DEFAULT 0,
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, period_start)
);
