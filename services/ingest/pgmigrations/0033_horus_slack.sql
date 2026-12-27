-- Horus in Slack: each request is a message in one channel, an owner can answer it there, and
-- its progress goes into the message's thread. Everything here is written by the web app;
-- ingest only owns the tables.

-- A workspace's access to one team in Slack, which is what Slack calls a workspace, and the
-- channel in it that Horus writes in. Slack gives an app one token for each team, so a second
-- workspace with the same team would share this one: that is why team_id is unique.
--
-- access_token is sealed by the web app. app_id is the app that Slack made the token for: a press
-- of a button is taken only when it names this team, this app and this channel.
--
-- posting_since is from when on a request gets a message, so that connecting, or choosing
-- another channel, does not post everything there is. problem is why nothing is asked of Slack
-- until somebody connects it again. refused is why Horus can't write in the channel, until an
-- owner presses Try again. wait_until is how long Slack has asked to be left alone. looked_at
-- is when a scheduler last took the workspace, and moving it is the claim, as in fix_settings.
CREATE TABLE IF NOT EXISTS slack_connections
(
    workspace_id  TEXT PRIMARY KEY REFERENCES workspaces (id) ON DELETE CASCADE,
    team_id       TEXT NOT NULL UNIQUE CHECK (team_id <> ''),
    team_name     TEXT NOT NULL CHECK (team_name <> ''),
    app_id        TEXT NOT NULL CHECK (app_id <> ''),
    channel_id    TEXT NOT NULL CHECK (channel_id <> ''),
    channel_name  TEXT NOT NULL CHECK (channel_name <> ''),
    access_token  TEXT NOT NULL,
    posting_since TIMESTAMPTZ NOT NULL DEFAULT now(),
    problem       TEXT NOT NULL DEFAULT '',
    refused       TEXT NOT NULL DEFAULT '',
    wait_until    TIMESTAMPTZ NULL,
    looked_at     TIMESTAMPTZ NULL,
    connected_by  TEXT NOT NULL,
    connected_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS slack_connections_looked_at_idx
    ON slack_connections (looked_at NULLS FIRST) WHERE problem = '' AND refused = '';

-- Whose Slack account is whose, in one workspace: one for each person, and one person for each.
-- A row is written only after somebody who was signed in to obstack has signed in to Slack too.
-- It says who presses a button and not what they may do: that is asked of their membership,
-- each time. The rows go with the connection.
CREATE TABLE IF NOT EXISTS slack_accounts
(
    workspace_id  TEXT NOT NULL REFERENCES slack_connections (workspace_id) ON DELETE CASCADE,
    user_id       TEXT NOT NULL,
    slack_user_id TEXT NOT NULL CHECK (slack_user_id <> ''),
    linked_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (workspace_id, user_id),
    UNIQUE (workspace_id, slack_user_id)
);

-- The message of a request. ts is its name in Slack, together with the channel, and NULL until
-- Slack has said that it is there. shown is the state that the message shows, as the web app
-- writes it, and said the lines that its thread has. Both are written after Slack has answered,
-- and compared with the request: what differs is still to be done, however it came about.
--
-- try_at is until when nobody else may work on it: a claim while somebody does, and a wait after
-- Slack said no. tries counts those. given_up is the end of trying.
--
-- answered_by is the Slack account that said yes or no there, and empty when that was done in
-- obstack. The message outlives the connection, and a new connection to the same team goes on
-- with it. That is why team_id is here too, and why it refers to nothing.
CREATE TABLE IF NOT EXISTS fix_slack_messages
(
    request_id   TEXT PRIMARY KEY REFERENCES fix_requests (id) ON DELETE CASCADE,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    team_id      TEXT NOT NULL,
    channel_id   TEXT NOT NULL,
    ts           TEXT NULL CHECK (ts <> ''),
    shown        TEXT NOT NULL DEFAULT '',
    said         TEXT[] NOT NULL DEFAULT '{}',
    answered_by  TEXT NOT NULL DEFAULT '',
    tries        INTEGER NOT NULL DEFAULT 0 CHECK (tries >= 0),
    try_at       TIMESTAMPTZ NULL,
    given_up     BOOLEAN NOT NULL DEFAULT false,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS fix_slack_messages_workspace_idx
    ON fix_slack_messages (workspace_id) WHERE NOT given_up;
