-- The agent: conversations a person has with it, the investigations it opens
-- itself when an alert fires, and the changes it may only PROPOSE.
--
-- agent_threads holds both kinds. owner_id is the person who opened a
-- conversation, and only they read it; NULL means the agent opened it for an
-- alert, and the whole workspace reads it. Like 0016's, it is a soft TEXT
-- reference to the library-shaped "user" table.
--
-- alert_event_id is UNIQUE, and that constraint is the claim: two processes
-- that see the same alert both insert, one wins, and one investigation is paid
-- for. It is SET NULL because the retention sweep deletes old alert events and
-- a finding still says something after its event is gone.
--
-- expires_at is when a thread is deleted. A thread quotes telemetry, so it must
-- not outlive what the plan keeps: the web sets it to the plan's retention from
-- the last message and deletes expired rows as new ones are written.
CREATE TABLE IF NOT EXISTS agent_threads
(
    id             TEXT PRIMARY KEY,
    workspace_id   TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    owner_id       TEXT NULL,
    alert_event_id TEXT NULL UNIQUE REFERENCES alert_events (id) ON DELETE SET NULL,
    title          TEXT NOT NULL CHECK (title <> ''),
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at     TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS agent_threads_workspace_id_updated_at_idx
    ON agent_threads (workspace_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS agent_threads_expires_at_idx ON agent_threads (expires_at);

-- One row per question. transcript is the exact list of model messages the turn
-- added, replayed unchanged on the next turn (the model rejects an edited
-- history), and it is written only for an answered turn. steps and panels are
-- what the page draws; the browser never receives the transcript.
--
-- JSON and not JSONB, on purpose: JSONB reorders keys, which would edit the
-- history, and it refuses the stray NULs and half characters that log lines carry.
CREATE TABLE IF NOT EXISTS agent_turns
(
    id           TEXT PRIMARY KEY,
    thread_id    TEXT NOT NULL REFERENCES agent_threads (id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    asked_by     TEXT NULL,
    question     TEXT NOT NULL CHECK (question <> ''),
    outcome      TEXT NOT NULL DEFAULT 'running'
        CHECK (outcome IN ('running', 'answered', 'stopped', 'failed', 'refused')),
    answer       TEXT NOT NULL DEFAULT '',
    steps        JSON NOT NULL DEFAULT '[]' CHECK (json_typeof(steps) = 'array'),
    panels       JSON NOT NULL DEFAULT '[]' CHECK (json_typeof(panels) = 'array'),
    transcript   JSON NOT NULL DEFAULT '[]' CHECK (json_typeof(transcript) = 'array'),
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at  TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS agent_turns_thread_id_created_at_idx ON agent_turns (thread_id, created_at);
-- One answer at a time per thread: a second question waits for the first.
CREATE UNIQUE INDEX IF NOT EXISTS agent_turns_one_running_idx
    ON agent_turns (thread_id) WHERE outcome = 'running';

-- What the agent asked to change. The agent only ever writes 'pending'; a
-- signed-in person's click is what moves a row on and does the thing it names.
CREATE TABLE IF NOT EXISTS agent_proposals
(
    id           TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    thread_id    TEXT NOT NULL REFERENCES agent_threads (id) ON DELETE CASCADE,
    turn_id      TEXT NOT NULL REFERENCES agent_turns (id) ON DELETE CASCADE,
    kind         TEXT NOT NULL CHECK (kind IN ('incident', 'alert_rule')),
    input        JSONB NOT NULL CHECK (jsonb_typeof(input) = 'object'),
    status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'dismissed')),
    result_id    TEXT NULL,
    decided_by   TEXT NULL,
    decided_at   TIMESTAMPTZ NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS agent_proposals_thread_id_idx ON agent_proposals (thread_id, created_at);

-- No row means the default: the agent watches the workspace's alerts.
CREATE TABLE IF NOT EXISTS agent_settings
(
    workspace_id TEXT PRIMARY KEY REFERENCES workspaces (id) ON DELETE CASCADE,
    watch_alerts BOOLEAN NOT NULL
);

-- When each person last opened the bell, which is what "new" is counted from.
CREATE TABLE IF NOT EXISTS agent_seen
(
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id      TEXT NOT NULL,
    seen_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, user_id)
);
