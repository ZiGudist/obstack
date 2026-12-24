-- Rate limits: the web app's shared count of attempts at signup, login, the
-- account page's two secret-touching writes and the MCP endpoint (D339/D645/
-- D713). It lived in the web process's memory while there was one web process;
-- many short-lived instances each keeping their own count would multiply every
-- limit by the number of instances, so the count moves here.
--
-- One row per `<action>:<subject>`, holding the times of the attempts still
-- inside that action's window: a sliding window, not a fixed bucket. The
-- policies themselves (how many, how long) stay in the web's
-- `server/rate-limit.ts` and arrive as parameters, so `hits` is bounded by the
-- largest `max` there and no number is stated twice.
--
-- The statement of record is one UPSERT in that file, 0006's shape: the count
-- is judged and spent under the row lock, so two attempts arriving together
-- cannot both take the last place. No advisory lock and no session state, which
-- is what lets it run through a transaction-mode pooler.
--
-- For signup and login the subject is a client address, so a row is not kept
-- past its use: `expires_at` is when its newest attempt leaves the window, and
-- the web deletes expired rows as new windows open. The index is that sweep's.
CREATE TABLE IF NOT EXISTS rate_limits
(
    key        TEXT PRIMARY KEY,
    hits       TIMESTAMPTZ[] NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS rate_limits_expires_at_idx ON rate_limits (expires_at);
