-- Horus makes a ticket in Linear for each request and shows where it stands. Everything
-- here is written by the web app; ingest only owns the tables.

-- A workspace's access to one workspace in Linear. linear_id and linear_name are that one's.
-- The team is where tickets go: none until an owner has chosen one, and only requests opened
-- since team_since get a ticket, so that connecting does not file everything there is.
--
-- access_token and refresh_token are sealed by the web app, and Linear replaces both at each
-- refresh. The sealed text is different every time, so it also says which pair a process had
-- when it asked Linear something: what comes back is written only while that pair is still
-- here. refreshing_until is the claim on asking for the next pair, because two processes that
-- both ask would take the answer from each other.
--
-- problem is why nothing is asked of Linear until somebody connects it again. refused is why
-- Linear took no ticket the last time obstack stopped trying. looked_at is when a scheduler
-- last took the workspace, and moving it is the claim, as in fix_settings.
CREATE TABLE IF NOT EXISTS linear_connections
(
    workspace_id     TEXT PRIMARY KEY REFERENCES workspaces (id) ON DELETE CASCADE,
    linear_id        TEXT NOT NULL CHECK (linear_id <> ''),
    linear_name      TEXT NOT NULL CHECK (linear_name <> ''),
    team_id          TEXT NULL,
    team_key         TEXT NULL,
    team_name        TEXT NULL,
    team_since       TIMESTAMPTZ NULL,
    access_token     TEXT NOT NULL,
    refresh_token    TEXT NOT NULL,
    expires_at       TIMESTAMPTZ NOT NULL,
    refreshing_until TIMESTAMPTZ NULL,
    problem          TEXT NOT NULL DEFAULT '',
    refused          TEXT NOT NULL DEFAULT '',
    tell_channel     BOOLEAN NOT NULL DEFAULT true,
    looked_at        TIMESTAMPTZ NULL,
    connected_by     TEXT NOT NULL,
    connected_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((team_id IS NULL) = (team_since IS NULL)),
    CHECK (team_id IS NULL OR (team_key IS NOT NULL AND team_name IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS linear_connections_looked_at_idx
    ON linear_connections (looked_at NULLS FIRST) WHERE problem = '';

-- The ticket of a request. issue_id is made here and written down before Linear is asked, so
-- that an answer that got lost never leads to a second ticket. identifier is NULL until Linear
-- has said that the ticket is there. Two requests can have the same one: a problem that comes
-- back while its ticket is still open gets no other.
--
-- try_at is until when nobody else may work on it: a claim while somebody does, and a wait
-- after Linear said no. tries counts those, for the step that is next. attached and
-- pull_request_attached say that there is nothing left to do about that link, because it is
-- there or because Linear refused it for good.
--
-- followed is whether Linear is still asked where it stands, and asked_at when it last
-- answered. closed_at is when obstack first saw it done or cancelled. say_made and say_closed
-- are messages that are still to be sent, and they are taken in the transaction that sends them.
--
-- A ticket outlives the connection, as a link. That is why linear_id is here too, and why it
-- refers to nothing.
CREATE TABLE IF NOT EXISTS fix_tickets
(
    request_id            TEXT PRIMARY KEY REFERENCES fix_requests (id) ON DELETE CASCADE,
    workspace_id          TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    linear_id             TEXT NOT NULL,
    issue_id              UUID NOT NULL,
    identifier            TEXT NULL CHECK (identifier <> ''),
    url                   TEXT NULL,
    state_name            TEXT NOT NULL DEFAULT '',
    state_type            TEXT NOT NULL DEFAULT '',
    attached              BOOLEAN NOT NULL DEFAULT false,
    pull_request_attached BOOLEAN NOT NULL DEFAULT false,
    tries                 INTEGER NOT NULL DEFAULT 0 CHECK (tries >= 0),
    try_at                TIMESTAMPTZ NULL,
    problem               TEXT NOT NULL DEFAULT '',
    followed              BOOLEAN NOT NULL DEFAULT true,
    missing               BOOLEAN NOT NULL DEFAULT false,
    asked_at              TIMESTAMPTZ NULL,
    closed_at             TIMESTAMPTZ NULL,
    say_made              BOOLEAN NOT NULL DEFAULT false,
    say_closed            BOOLEAN NOT NULL DEFAULT false,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS fix_tickets_followed_idx
    ON fix_tickets (workspace_id, issue_id) WHERE followed;
-- What a scheduler has to say.
CREATE INDEX IF NOT EXISTS fix_tickets_to_say_idx
    ON fix_tickets (workspace_id) WHERE say_made OR say_closed;
