-- How many active series a workspace may have becomes a number of its plan. Every plan
-- gets 25,000, which it was for all, so this file changes nothing for anybody.
--
-- Do not lower it here. The hosted free plan takes 3,000, and that is data of the hosted
-- database, set there once by hand: step 2 of deploy/vercel/README.md. An install of
-- your own can have a `free` row that counts too, and it keeps 25,000.
--
-- The CHECK is there because the receiver reads 0 as "not known".
--
-- Receivers and pages read this table all the time, and would wait behind an ALTER that
-- waits. It gives up instead: run the migration again.
SET LOCAL lock_timeout = '3s';
ALTER TABLE plans ADD COLUMN series_limit INT NOT NULL DEFAULT 25000
    CONSTRAINT plans_series_limit_positive CHECK (series_limit > 0);
