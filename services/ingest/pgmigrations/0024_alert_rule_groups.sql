-- An alert rule can count each server or container on its own: its condition then
-- names the labels that tell them apart (`groupBy`, internal/alerting/condition.go).
--
-- alert_rule_groups holds those that people were TOLD are over the threshold. One that
-- is fine has no row, and a rule without `groupBy` never has one. A row is written
-- together with the message that names it (each.go), but for quiet_since.
--
-- There is no workspace here: whose a row is, is what its rule says, and every read goes
-- through alert_rules. Two things write: an evaluation, and an edit that changes what the
-- rule watches. Both hold the lock on the rule's own row.
--
-- group_hash and not the labels is the key: a label's value can be longer than an index
-- entry may be. labels is JSON and not JSONB for 0018's reason, the stray NULs. It has
-- the labels by name. value is the number as the message said it.
--
-- reason has a second value that nothing writes yet, for a rule that says which server
-- sends nothing. It is here so that this will not need the locks below again.
--
-- alert_events.groups is whom a message named and what happened to them: for the page of
-- a server, and for a webhook. NULL on every other event.
--
-- alert_rules.unchecked_since is since when a rule's evaluations have failed, and
-- unchecked_because is why, in one word (internal/alerting/unchecked.go). Both are NULL
-- on a rule that is checked. They tell the Alerts page that a rule says nothing because
-- nobody looks, and not because all is well.
--
-- These tables are in use every minute, and what comes after a migration that waits for
-- them would wait behind it. It gives up instead: run it again. An evaluation takes
-- alert_rules first and then writes to alert_events, so the LOCK is what keeps the two
-- from waiting for each other. A page reads alert_events first and then alert_rules,
-- which is why alert_rules is changed last.
SET LOCAL lock_timeout = '3s';
LOCK TABLE alert_rules IN EXCLUSIVE MODE;

CREATE TABLE alert_rule_groups
(
    rule_id     TEXT NOT NULL REFERENCES alert_rules (id) ON DELETE CASCADE,
    group_hash  TEXT NOT NULL,
    labels      JSON NOT NULL CHECK (json_typeof(labels) = 'object'),
    reason      TEXT NOT NULL DEFAULT 'threshold' CHECK (reason IN ('threshold', 'no_data')),
    value       TEXT NOT NULL,
    since       TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- When its data was first missing. NULL while there is some.
    quiet_since TIMESTAMPTZ NULL,

    PRIMARY KEY (rule_id, group_hash)
);

-- Without a CHECK on its shape: that would read the whole table under the lock.
ALTER TABLE alert_events ADD COLUMN groups JSONB NULL;

ALTER TABLE alert_rules
    ADD COLUMN unchecked_since   TIMESTAMPTZ NULL,
    ADD COLUMN unchecked_because TEXT NULL;
