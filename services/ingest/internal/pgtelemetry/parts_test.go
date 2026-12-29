package pgtelemetry_test

import (
	"context"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/pgtelemetry"
	"github.com/ZiGudist/obstack/services/ingest/internal/telemetrytest"
)

// watched is a pool that notes how much text each statement is given.
type watched struct {
	*pgxpool.Pool
	texts []int
}

func (w *watched) SendBatch(ctx context.Context, b *pgx.Batch) pgx.BatchResults {
	w.note(b)
	return w.Pool.SendBatch(ctx, b)
}

func (w *watched) Begin(ctx context.Context) (pgx.Tx, error) {
	tx, err := w.Pool.Begin(ctx)
	return watchedTx{tx, w}, err
}

type watchedTx struct {
	pgx.Tx
	w *watched
}

func (tx watchedTx) SendBatch(ctx context.Context, b *pgx.Batch) pgx.BatchResults {
	tx.w.note(b)
	return tx.Tx.SendBatch(ctx, b)
}

func (w *watched) note(b *pgx.Batch) {
	for _, q := range b.QueuedQueries {
		size := 0
		for _, arg := range q.Arguments {
			if texts, ok := arg.([]string); ok {
				for _, text := range texts {
					size += len(text)
				}
			}
		}
		if size > 0 {
			w.texts = append(w.texts, size)
		}
	}
}

// Forty records under a resource of a megabyte are forty megabytes to store. No statement
// has them all, and they are stored together all the same, or not at all.
func TestALargeExportIsStoredInParts(t *testing.T) {
	if !telemetrytest.Postgres() {
		return // ClickHouse takes each export as a batch of its own (internal/write)
	}
	const records = 40
	store := telemetrytest.Open(t)
	ctx := context.Background()
	resource := map[string]string{"large": strings.Repeat("r", 1<<20)}
	at := time.Now().UTC()

	var logs []mapping.LogRow
	var points []mapping.MetricRow
	for i := range records {
		logs = append(logs, mapping.LogRow{Timestamp: at, Body: fmt.Sprint(i), ResourceAttributes: resource})
		points = append(points, mapping.MetricRow{
			Name: fmt.Sprint("m", i), Type: mapping.MetricTypeSum, SeriesHash: uint64(i + 1), Timestamp: at, Value: 5,
			IsMonotonic: true, Cumulative: true, StartTime: at.Add(-time.Minute), ResourceAttributes: resource,
		})
	}
	for table, send := range map[string]func(workspaceID string, db *watched, with func(*pgx.Batch)) error{
		"logs": func(workspaceID string, db *watched, with func(*pgx.Batch)) error {
			for i := range logs {
				logs[i].WorkspaceID = workspaceID
			}
			return pgtelemetry.StoreLogs(ctx, db, logs, with)
		},
		"metric_points": func(workspaceID string, db *watched, with func(*pgx.Batch)) error {
			for i := range points {
				points[i].WorkspaceID = workspaceID
			}
			return pgtelemetry.StoreTotals(ctx, db.Pool, workspaceID, points, with)
		},
	} {
		workspaceID := fmt.Sprintf("ws_parts_%s_%d", table, at.UnixNano())
		store.Forget(t, workspaceID)
		db, queued := &watched{Pool: store.PG}, 0
		if err := send(workspaceID, db, func(b *pgx.Batch) { b.Queue("SELECT 1 / 0") }); err == nil {
			t.Errorf("%s: stored although what goes with them failed", table)
		}
		if got := store.Rows(t, table, workspaceID); got != 0 {
			t.Errorf("%s: %d rows are left of an export that failed", table, got)
		}
		if err := send(workspaceID, db, func(*pgx.Batch) { queued++ }); err != nil {
			t.Fatalf("%s: %v", table, err)
		}
		if got := store.Rows(t, table, workspaceID); got != records || queued != 1 {
			t.Errorf("%s: %d rows are stored and %d times what goes with them, want %d and 1", table, got, queued, records)
		}
		if table == "logs" && len(db.texts) != 4 {
			t.Errorf("%s: statements of %v bytes, want two for each try", table, db.texts)
		}
		for _, size := range db.texts {
			if size > 33<<20 {
				t.Errorf("%s: a statement of %d bytes", table, size)
			}
		}
	}
}

// Each name that is new to a trace writes its whole list again, so the list has an end. The
// spans behind it are stored and counted, and no name leaves the list for another.
func TestASummaryNamesTwoHundredServices(t *testing.T) {
	if !telemetrytest.Postgres() {
		return // the view of ClickHouse has no end yet
	}
	store := telemetrytest.Open(t)
	ctx := context.Background()
	at := time.Now().UTC()
	workspaceID := fmt.Sprintf("ws_names_%d", at.UnixNano())
	store.Forget(t, workspaceID)
	sent := 0
	for _, name := range []string{"z%d", "a%d"} {
		var spans []mapping.SpanRow
		for i := range 150 {
			sent++
			spans = append(spans, mapping.SpanRow{
				WorkspaceID: workspaceID, TraceID: "t", SpanID: fmt.Sprint(sent), StartTime: at, StatusCode: "ok", Layer: mapping.LayerOther,
				Service: fmt.Sprintf(name, i), GenAIRequestModel: fmt.Sprintf(name, i), GenAIResponseModel: fmt.Sprintf(name+"-1", i),
			})
		}
		if err := pgtelemetry.StoreSpans(ctx, store.PG, spans); err != nil {
			t.Fatal(err)
		}
	}
	var services, first, models, count int
	if err := store.PG.QueryRow(ctx, `
		SELECT cardinality(services), (SELECT count(*) FROM unnest(services) AS name WHERE name LIKE 'z%'), cardinality(models), span_count
		  FROM telemetry.trace_summaries WHERE workspace_id = $1`, workspaceID).Scan(&services, &first, &models, &count); err != nil {
		t.Fatal(err)
	}
	if services != 200 || first != 150 || models != 200 || count != sent {
		t.Errorf("the summary has %d services, %d of them of the first export, %d models and %d spans; want 200, 150, 200 and %d", services, first, models, count, sent)
	}
}
