-- What a span calls outside its own service: a database, a queue, an outside API or
-- a model provider. internal/mapping/peers.go fills both columns and says when two
-- calls go to the same one. A row stored before this migration has '' and means
-- "not known", which is why nothing here reads the old attributes back.
--
-- A constant default is kept in the catalog, so no row is rewritten. The ALTER still
-- needs the table to itself for a moment. Behind a long read it would wait, and every
-- receiver would wait behind it, so it gives up instead: run the migration again.
SET LOCAL lock_timeout = '3s';
ALTER TABLE spans
    ADD COLUMN IF NOT EXISTS peer_system text COLLATE pg_c_utf8 NOT NULL DEFAULT '',
    ADD COLUMN IF NOT EXISTS peer_name   text COLLATE pg_c_utf8 NOT NULL DEFAULT '';
