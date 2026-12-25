-- What a span calls outside its own service: a database, a queue, an outside API or
-- a model provider. internal/mapping/peers.go fills both columns and says when two
-- calls go to the same one. A row stored before this migration has '' and means
-- "not known", which is why nothing here reads the old attributes back.
--
-- Parts that are on disk already stay as they are.
ALTER TABLE obstack.spans
    ADD COLUMN IF NOT EXISTS peer_system LowCardinality(String) AFTER k8s_node,
    ADD COLUMN IF NOT EXISTS peer_name   LowCardinality(String) AFTER peer_system;
