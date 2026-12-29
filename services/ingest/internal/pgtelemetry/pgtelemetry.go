// Package pgtelemetry writes traces, logs and metrics to Postgres, for a
// deployment that keeps its telemetry there (OBSTACK_TELEMETRY_STORE=postgres).
//
// ClickHouse builds its rollups in materialized views, behind every INSERT.
// Postgres has none, so each statement here stores the rows and folds them into
// their rollups together. What must be stored with the rows or not at all, their
// usage counts, goes into the same batch. Either way it is one transaction, and
// either all of it is stored or nothing is. It is one round trip too, but for running
// totals, which need a second one to read what they are compared with (counters.go), and
// for an export of more text than one statement takes (maxText).
// Only the longer steps of a metric are not made here: internal/history
// adds the minutes up once they are over. The statements are
// files so that the web app's tests seed through these exact ones
// (apps/web/src/server/testing) instead of a copy that could drift.
package pgtelemetry

import (
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
)

var (
	//go:embed spans.sql
	insertSpans string
	//go:embed logs.sql
	insertLogs string
	//go:embed metrics.sql
	insertMetrics string
)

// selectActiveSeries is write.selectWorkspaceSeries on this store: the series of
// one workspace seen in the current UTC day.
const selectActiveSeries = `
	SELECT series_hash
	  FROM telemetry.metric_series
	 WHERE workspace_id = $1
	   AND last_seen >= telemetry.utc_day_start(0)`

// DB is a pool or a connection.
type DB interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	SendBatch(ctx context.Context, b *pgx.Batch) pgx.BatchResults
	Begin(ctx context.Context) (pgx.Tx, error)
}

// opened is a connection whose transaction is open already, and ends with what is stored.
type opened struct{ DB }

// maxText is how much text the rows of one statement have. An export can hold far more
// than was sent, because each record is stored with what its resource says, and all of a
// statement is in memory at once, here and in Postgres.
const maxText = 32 << 20

// StoreSpans stores spans and updates their traces' summaries, and runs what with
// queues in the same transaction, after them.
func StoreSpans(ctx context.Context, db DB, rows []mapping.SpanRow, with ...func(*pgx.Batch)) error {
	return store(ctx, db, "spans", with, insertSpans, rows, spanArgs)
}

func spanArgs(rows []mapping.SpanRow) []any {
	n := len(rows)
	text := newColumns(n, 22)
	starts, durations := make([]int64, n), make([]int64, n)
	inputTokens, outputTokens := make([]int64, n), make([]int64, n)
	costs := make([]float64, n)
	for i := range rows {
		r := &rows[i]
		text.add(i,
			r.WorkspaceID, r.TraceID, r.SpanID, r.ParentSpanID, r.Name, r.Service,
			r.StatusCode, r.StatusMessage, r.Layer,
			r.GenAISystem, r.GenAIRequestModel, r.GenAIResponseModel, r.FinishReason, r.Prompt, r.Completion,
			r.K8sNamespace, r.K8sPod, r.K8sNode, jsonMap(r.Attributes), r.PeerSystem, r.PeerName, r.Environment)
		starts[i] = r.StartTime.UnixNano()
		durations[i] = clampDuration(starts[i], r.DurationNS)
		inputTokens[i], outputTokens[i] = int64(r.InputTokens), int64(r.OutputTokens)
		costs[i] = r.CostUSD
	}
	return []any{
		text[0], text[1], text[2], text[3], text[4], text[5],
		starts, durations, text[6], text[7], text[8],
		text[9], text[10], text[11], inputTokens, outputTokens,
		costs, text[12], text[13], text[14],
		text[15], text[16], text[17], text[18], text[19], text[20], text[21]}
}

// StoreLogs is StoreSpans for log records.
func StoreLogs(ctx context.Context, db DB, rows []mapping.LogRow, with ...func(*pgx.Batch)) error {
	return store(ctx, db, "logs", with, insertLogs, rows, logArgs)
}

func logArgs(rows []mapping.LogRow) []any {
	n := len(rows)
	text := newColumns(n, 13)
	times := make([]int64, n)
	severities := make([]int16, n)
	for i := range rows {
		r := &rows[i]
		text.add(i,
			r.WorkspaceID, r.TraceID, r.SpanID, r.SeverityText, r.Body, r.Service, r.Prompt, r.Completion,
			r.K8sNamespace, r.K8sPod, r.K8sContainer, jsonMap(r.Attributes), jsonMap(r.ResourceAttributes))
		times[i] = r.Timestamp.UnixNano()
		severities[i] = int16(r.SeverityNumber)
	}
	return []any{
		text[0], times, text[1], text[2], severities, text[3],
		text[4], text[5], text[6], text[7], text[8], text[9], text[10], text[11], text[12]}
}

// StoreMetrics is StoreSpans for metric points, which it folds into the 1m rollup
// and the series table.
func StoreMetrics(ctx context.Context, db DB, rows []mapping.MetricRow, with ...func(*pgx.Batch)) error {
	return store(ctx, db, "metric points", with, insertMetrics, rows, metricArgs)
}

func metricArgs(rows []mapping.MetricRow) []any {
	n := len(rows)
	text := newColumns(n, 9)
	hashes, times := make([]int64, n), make([]int64, n)
	values, hSums, hCounts := make([]float64, n), make([]float64, n), make([]float64, n)
	for i := range rows {
		r := &rows[i]
		text.add(i,
			r.WorkspaceID, r.Name, r.Type, r.Unit, r.Service,
			arrayLiteral(r.Bounds, func(v float64) string { return strconv.FormatFloat(v, 'g', -1, 64) }),
			arrayLiteral(r.BucketCounts, func(v uint64) string { return strconv.FormatUint(v, 10) }),
			jsonMap(r.Attributes), jsonMap(r.ResourceAttributes))
		hashes[i] = int64(r.SeriesHash) // the same 64 bits
		times[i] = r.Timestamp.UnixNano()
		values[i], hSums[i], hCounts[i] = r.Value, r.HSum, float64(r.HCount)
	}
	return []any{
		text[0], text[1], text[2], text[3], text[4], hashes,
		times, values, text[5], text[6], hSums, hCounts, text[7], text[8]}
}

// ActiveSeries reads the series of one workspace that count against its cap.
func ActiveSeries(ctx context.Context, db DB, workspaceID string) ([]uint64, error) {
	rows, err := db.Query(ctx, selectActiveSeries, workspaceID)
	if err != nil {
		return nil, fmt.Errorf("query active series: %w", err)
	}
	hashes, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return nil, fmt.Errorf("read active series: %w", err)
	}
	out := make([]uint64, len(hashes))
	for i, hash := range hashes {
		out[i] = uint64(hash)
	}
	return out, nil
}

// store sends the rows' statement, if there are any, and what with queues as one
// batch. Postgres runs a batch as one transaction, and PgBouncer keeps it on one
// server connection, because it ends in a single Sync. Rows with more text than
// maxText are several statements in a transaction of their own, one after the other.
//
// It is sent once more if the first try never left this process: that is what a
// pooled connection which died during a pause looks like. One that was sent is not
// repeated, because it may have been stored, and neither is one in a transaction that
// was open before, which died with its connection.
func store[T any, P interface {
	*T
	Size() int
}](ctx context.Context, db DB, what string, with []func(*pgx.Batch), sql string, rows []T, argsOf func([]T) []any) error {
	next := func(rows []T) (b *pgx.Batch, rest []T) {
		b = &pgx.Batch{}
		if len(rows) > 0 {
			n, size := 1, P(&rows[0]).Size()
			for ; n < len(rows); n++ {
				if size += P(&rows[n]).Size(); size > maxText {
					break
				}
			}
			b.Queue(sql, argsOf(rows[:n])...)
			rest = rows[n:]
		}
		if len(rest) == 0 {
			for _, queue := range with {
				queue(b)
			}
		}
		return b, rest
	}
	_, isOpen := db.(opened)
	send := func() error {
		b, rest := next(rows)
		if b.Len() == 0 {
			return nil
		}
		all := func(db DB) error {
			for {
				if err := db.SendBatch(ctx, b).Close(); err != nil || len(rest) == 0 {
					return err
				}
				b, rest = next(rest)
			}
		}
		if isOpen || len(rest) == 0 {
			return all(db)
		}
		return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error { return all(tx) })
	}
	err := send()
	if err != nil && !isOpen && pgconn.SafeToRetry(err) && ctx.Err() == nil {
		err = send()
	}
	if err != nil {
		return fmt.Errorf("store %s: %w", what, err)
	}
	return nil
}

// columns is a batch turned sideways: one []string per text column.
type columns [][]string

func newColumns(rows, count int) columns {
	c := make(columns, count)
	for i := range c {
		c[i] = make([]string, rows)
	}
	return c
}

func (c columns) add(row int, values ...string) {
	for i, v := range values {
		c[i][row] = storable(v)
	}
}

// storable replaces what Postgres refuses in text and jsonb and ClickHouse keeps:
// NUL characters, and bytes that are not UTF-8. One of them would otherwise cost
// the whole batch.
func storable(s string) string {
	if utf8.ValidString(s) && strings.IndexByte(s, 0) < 0 {
		return s
	}
	return strings.ReplaceAll(strings.ToValidUTF8(s, "�"), "\x00", "�")
}

func jsonMap(m map[string]string) string {
	if len(m) == 0 {
		return "{}"
	}
	clean := make(map[string]string, len(m))
	for k, v := range m {
		clean[storable(k)] = storable(v)
	}
	b, err := json.Marshal(clean)
	if err != nil { // a map of strings always marshals
		return "{}"
	}
	return string(b)
}

func arrayLiteral[T any](values []T, format func(T) string) string {
	parts := make([]string, len(values))
	for i, v := range values {
		parts[i] = format(v)
	}
	return "{" + strings.Join(parts, ",") + "}"
}

// clampDuration keeps the end of a span inside a bigint, with a day to spare for
// the windows the queries put around it. The longest duration left still ends in
// the year 2262.
func clampDuration(start int64, duration uint64) int64 {
	room := uint64(math.MaxInt64 - 24*time.Hour)
	if start > 0 {
		room -= uint64(start)
	}
	return int64(min(duration, room))
}
