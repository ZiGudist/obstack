-- The agent's third suggestion, a ticket in Linear, and what an answer of the agent used.
-- Everything here is written by the web app; ingest only owns the tables.
--
-- It runs on a live database before the app that needs it. The app that is live then goes on
-- working: it writes the two kinds it knows, and every new column can be empty. It gives up
-- rather than let every question wait behind it: run it again.
SET LOCAL lock_timeout = '5s';

-- model is the one that answered, and the numbers are what its provider counted for all
-- rounds of the turn together. Input is what was neither written to the provider's cache nor
-- read from it. All empty where no model answered, and on turns from before.
ALTER TABLE agent_turns
    ADD COLUMN model              TEXT NULL,
    ADD COLUMN input_tokens       INTEGER NULL CHECK (input_tokens >= 0),
    ADD COLUMN cache_write_tokens INTEGER NULL CHECK (cache_write_tokens >= 0),
    ADD COLUMN cache_read_tokens  INTEGER NULL CHECK (cache_read_tokens >= 0),
    ADD COLUMN output_tokens      INTEGER NULL CHECK (output_tokens >= 0);

-- issue_id is the id that the ticket gets in Linear. It is chosen with the suggestion and never
-- again, so that two clicks and an answer that got lost still make one ticket: Linear refuses
-- an id it has. asked_at is when Linear was first asked to make it: from then on it is looked
-- for before it is asked again. result_id is the ticket's number, "ENG-12", and result_url its
-- address.
ALTER TABLE agent_proposals
    DROP CONSTRAINT agent_proposals_kind_check,
    ADD CONSTRAINT agent_proposals_kind_check CHECK (kind IN ('incident', 'alert_rule', 'linear_ticket')),
    ADD COLUMN issue_id   UUID NULL,
    ADD COLUMN asked_at   TIMESTAMPTZ NULL,
    ADD COLUMN result_url TEXT NULL,
    ADD CONSTRAINT agent_proposals_issue_check CHECK ((kind = 'linear_ticket') = (issue_id IS NOT NULL));
