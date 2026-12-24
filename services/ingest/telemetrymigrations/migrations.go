// Package telemetrymigrations embeds the schema traces, logs and metrics are
// kept in when Postgres is the telemetry store (OBSTACK_TELEMETRY_STORE=postgres).
//
// It is a set of its own, in a schema of its own, rather than more files in
// pgmigrations: a deployment that stores telemetry in ClickHouse applies every
// file there, and must not end up with these tables.
package telemetrymigrations

import "embed"

// Schema is where the set lives. Everything that reads or writes these tables
// names it (`telemetry.spans`) instead of setting search_path, because the
// services reach Postgres through a transaction pooler that keeps no session.
const Schema = "telemetry"

// FS holds the migration files, applied in filename order by pgmigrate.RunIn.
//
//go:embed *.sql
var FS embed.FS
