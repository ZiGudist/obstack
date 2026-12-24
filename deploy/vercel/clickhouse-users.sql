-- obstack's two ClickHouse users, for ClickHouse Cloud (D11).
--
-- The SQL form of deploy/compose/clickhouse/users.d/obstack-users.xml, which
-- Cloud has no way to load. Run it once, as `default`, before `ingest migrate`.
-- Replace both <PLACEHOLDERS> first and do not save the result in this repo.
-- Cloud wants at least 12 characters with upper case, lower case and a digit.

-- Must exist before anything can be granted on it.
CREATE DATABASE IF NOT EXISTS obstack;

-- The write path: owns the database and its tables.
CREATE USER IF NOT EXISTS obstack_ingest
    IDENTIFIED WITH sha256_password BY '<INGEST_PASSWORD>'
    SETTINGS max_execution_time = 60;

-- Cloud refuses GRANT ALL for everyone. This hands over every privilege that
-- `default` itself holds on this one database.
GRANT CURRENT GRANTS ON obstack.* TO obstack_ingest;

-- The read path. readonly = 2: queries and SET are allowed, INSERT and DDL are not.
CREATE USER IF NOT EXISTS obstack_web
    IDENTIFIED WITH sha256_password BY '<WEB_PASSWORD>'
    SETTINGS readonly = 2, max_execution_time = 30;

GRANT SELECT ON obstack.* TO obstack_web;
