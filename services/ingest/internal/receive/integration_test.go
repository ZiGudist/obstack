package receive_test

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"os"
	"reflect"
	"regexp"
	"testing"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/plog/plogotlp"
	"go.opentelemetry.io/collector/pdata/pmetric"

	"github.com/ZiGudist/obstack/services/ingest/internal/accountstest"
	"github.com/ZiGudist/obstack/services/ingest/internal/auth"
	"github.com/ZiGudist/obstack/services/ingest/internal/migrate"
	"github.com/ZiGudist/obstack/services/ingest/internal/receive"
	"github.com/ZiGudist/obstack/services/ingest/internal/write"
	"github.com/ZiGudist/obstack/services/ingest/migrations"
)

// The launch receivers end to end, against a real ClickHouse: the vendors'
// captured payloads POSTed over HTTP to a real receiver wired to the real
// batch writer, asserted as rows in obstack.logs.
//
// This is the bar D254 set for S4.2 — real local requests, not activation
// claims. It is what makes "the mapping rides the existing log write path"
// something the suite knows rather than something the code comments say: the
// records here pass through the same consume path, the same writer and the same
// schema every OTLP export does.
//
// OBSTACK_TEST_CLICKHOUSE_DSN names it. There is no default: a usual port can be
// another program's database. Without it, or without a server there that answers,
// these tests skip.
func receiveTestDSN() string { return os.Getenv("OBSTACK_TEST_CLICKHOUSE_DSN") }

// connectReceiveClickHouse probes against `default` — the database migrate.Run
// itself boots against, since `obstack` does not exist until the migrations
// create it — then applies the schema and returns an assertion connection.
func connectReceiveClickHouse(t *testing.T) driver.Conn {
	t.Helper()
	if receiveTestDSN() == "" {
		t.Skip("OBSTACK_TEST_CLICKHOUSE_DSN is not set; it names the ClickHouse that these tests may use")
	}

	opts, err := clickhouse.ParseDSN(receiveTestDSN())
	if err != nil {
		t.Fatalf("parse test DSN: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	probeOpts := *opts
	probeOpts.Auth.Database = "default"
	probe, err := clickhouse.Open(&probeOpts)
	if err != nil {
		t.Fatalf("open clickhouse: %v", err)
	}
	if err := probe.Ping(ctx); err != nil {
		probe.Close()
		t.Skipf("no ClickHouse at %s (%v); start deploy/compose to run the receiver integration tests", receiveTestDSN(), err)
	}
	probe.Close()

	if _, err := migrate.Run(ctx, receiveTestDSN(), migrations.FS); err != nil {
		t.Fatalf("apply schema: %v", err)
	}

	conn, err := clickhouse.Open(opts)
	if err != nil {
		t.Fatalf("open clickhouse: %v", err)
	}
	t.Cleanup(func() { conn.Close() })
	return conn
}

// startWritingServer wires a receiver to the REAL batch writer, so what these
// tests exercise is the production path and not a recorder standing in for it.
func startWritingServer(t *testing.T, workspace string) *receive.Server {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	writer, err := write.New(ctx, write.Config{
		DSN:  receiveTestDSN(),
		Pool: accountstest.Pool(t, accountstest.DSN(t)),
		// Short, so a test waiting for the timer does not wait a second.
		FlushInterval: 100 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("new writer: %v", err)
	}
	t.Cleanup(func() {
		closeCtx, cancelClose := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancelClose()
		if err := writer.Close(closeCtx); err != nil {
			t.Errorf("writer close: %v", err)
		}
	})

	srv := receive.New(receive.Config{
		GRPCAddr: "127.0.0.1:0",
		HTTPAddr: "127.0.0.1:0",
		Auth:     auth.New(testResolver{testKey: workspace}),
		Consumer: writer,
	})
	if err := srv.Start(); err != nil {
		t.Fatalf("start receivers: %v", err)
	}
	t.Cleanup(func() {
		shutdownCtx, cancelShutdown := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancelShutdown()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			t.Errorf("shutdown: %v", err)
		}
	})
	return srv
}

// freshenTimestamps rewrites the fixtures' `timestamp` values to now.
//
// The fixtures keep the vendors' published payloads verbatim, and those
// payloads are dated 2019 — older than the 90-day outer TTL migration 0004
// applies, so ClickHouse drops those rows while forming the part and the
// mapping would look broken when it is the retention bound doing exactly its
// job (measured 2026-08-23: rows past a table TTL never reach a part, no merge
// involved). Only the instant moves; every other byte of the payload, including
// the trace context these tests assert on, is the vendor's own.
func freshenTimestamps(body []byte, at time.Time) []byte {
	ms := at.UnixMilli()
	return timestampPattern.ReplaceAll(body, []byte(fmt.Sprintf(`"timestamp":%d`, ms)))
}

// Matches `"timestamp": 1573817187330` in both the spaced and compact spellings
// the two encodings use.
var timestampPattern = regexp.MustCompile(`"timestamp":\s*\d+`)

// newReceiveWorkspace gives each test its own workspace id — the leading
// ordering-key column — and cleans its rows up afterwards.
func newReceiveWorkspace(t *testing.T, conn driver.Conn) string {
	t.Helper()
	workspace := fmt.Sprintf("ws_recv_%d", time.Now().UnixNano())
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if err := conn.Exec(ctx,
			"ALTER TABLE obstack.logs DELETE WHERE workspace_id = ?", workspace); err != nil {
			t.Logf("cleanup for %s: %v", workspace, err)
		}
	})
	return workspace
}

// awaitLogRows polls for the batcher's flush rather than sleeping for it.
func awaitLogRows(t *testing.T, conn driver.Conn, workspace string, want uint64) uint64 {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	var count uint64
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		row := conn.QueryRow(ctx, "SELECT count() FROM obstack.logs WHERE workspace_id = ?", workspace)
		if err := row.Scan(&count); err != nil {
			t.Fatalf("count logs for %s: %v", workspace, err)
		}
		if count >= want {
			return count
		}
		time.Sleep(200 * time.Millisecond)
	}
	return count
}

func TestVercelDrainLandsRowsInClickHouse(t *testing.T) {
	conn := connectReceiveClickHouse(t)
	workspace := newReceiveWorkspace(t, conn)
	srv := startWritingServer(t, workspace)

	resp := post(t, srv, httpRequest{
		path:        vercelPath,
		contentType: contentTypeJSON,
		body:        freshenTimestamps(vercelFixture(t, "logs.ndjson"), time.Now()),
		bearer:      "Bearer " + testKey,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}

	if got := awaitLogRows(t, conn, workspace, 2); got != 2 {
		t.Fatalf("landed %d rows in obstack.logs, want the fixture's 2", got)
	}

	// The trace context the payload measurably carried is on the row, so a
	// drain-delivered line joins the trace it belongs to — the whole point of
	// extracting it (D254).
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var traced uint64
	row := conn.QueryRow(ctx,
		"SELECT count() FROM obstack.logs WHERE workspace_id = ? AND trace_id = ?",
		workspace, "1b02cd14bb8642fd092bc23f54c7ffcd")
	if err := row.Scan(&traced); err != nil {
		t.Fatalf("count traced rows: %v", err)
	}
	if traced != 1 {
		t.Errorf("%d rows carry the payload's trace id, want exactly the lambda line", traced)
	}

	// And the line that carried none landed trace-less rather than being joined
	// to something invented.
	var traceless uint64
	row = conn.QueryRow(ctx,
		"SELECT count() FROM obstack.logs WHERE workspace_id = ? AND trace_id = ''", workspace)
	if err := row.Scan(&traceless); err != nil {
		t.Fatalf("count trace-less rows: %v", err)
	}
	if traceless != 1 {
		t.Errorf("%d rows landed trace-less, want the build line", traceless)
	}
}

func TestCloudWatchLandsRowsInClickHouse(t *testing.T) {
	conn := connectReceiveClickHouse(t)
	workspace := newReceiveWorkspace(t, conn)
	srv := startWritingServer(t, workspace)

	resp := post(t, srv, httpRequest{
		path:        cloudWatchPath,
		contentType: contentTypeJSON,
		body:        freshenTimestamps(cloudWatchFixture(t, "data-message.json"), time.Now()),
		bearer:      "Bearer " + testKey,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}

	if got := awaitLogRows(t, conn, workspace, 3); got != 3 {
		t.Fatalf("landed %d rows in obstack.logs, want the fixture's 3", got)
	}

	// Service resolution survives the round trip: the log group is what these
	// rows group by in the product.
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	var service string
	row := conn.QueryRow(ctx,
		"SELECT any(service) FROM obstack.logs WHERE workspace_id = ?", workspace)
	if err := row.Scan(&service); err != nil {
		t.Fatalf("read service: %v", err)
	}
	if service != "CloudTrail" {
		t.Errorf("service = %q, want the log group's name", service)
	}
}

// A record with no time at all is stored at the time it arrived, whichever
// transport brought it.
func TestLogsWithoutATimestampLandInClickHouse(t *testing.T) {
	conn := connectReceiveClickHouse(t)
	workspace := newReceiveWorkspace(t, conn)
	srv := startWritingServer(t, workspace)

	export := func(body string) plogotlp.ExportRequest {
		ld := plog.NewLogs()
		ld.ResourceLogs().AppendEmpty().ScopeLogs().AppendEmpty().LogRecords().AppendEmpty().Body().SetStr(body)
		return plogotlp.NewExportRequestFromLogs(ld)
	}
	before := time.Now()

	resp := post(t, srv, httpRequest{
		path: "/v1/logs", contentType: contentTypeProto, bearer: "Bearer " + testKey,
		body: mustMarshal(t, export("over http").MarshalProto),
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	ctx, cancel := exportContext(t, "Bearer "+testKey)
	defer cancel()
	if _, err := plogotlp.NewGRPCClient(dial(t, srv)).Export(ctx, export("over grpc")); err != nil {
		t.Fatalf("grpc export: %v", err)
	}

	if got := awaitLogRows(t, conn, workspace, 2); got != 2 {
		t.Fatalf("landed %d rows in obstack.logs, want one from each transport", got)
	}
	awaitAnswer(t, conn, workspace, fmt.Sprintf(
		"SELECT count() FROM obstack.logs WHERE workspace_id = ? AND toUnixTimestamp64Nano(timestamp) BETWEEN %d AND %d",
		before.UnixNano(), time.Now().UnixNano()), uint64(2))
}

// newReceiveMetricsWorkspace is newReceiveWorkspace for the D363 metrics
// tables: its own workspace_id, cleaned up the same way on the way out.
func newReceiveMetricsWorkspace(t *testing.T, conn driver.Conn) string {
	t.Helper()
	workspace := fmt.Sprintf("ws_recv_metrics_%d", time.Now().UnixNano())
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		for _, table := range []string{"metric_points", "metric_points_1m", "metric_points_1h", "metric_series"} {
			if err := conn.Exec(ctx,
				"ALTER TABLE obstack."+table+" DELETE WHERE workspace_id = ?", workspace); err != nil {
				t.Logf("cleanup of %s for %s: %v", table, workspace, err)
			}
		}
	})
	return workspace
}

// awaitMetricPointRows polls obstack.metric_points for the batcher's flush
// rather than sleeping for it, the awaitLogRows pattern for the metrics table.
func awaitMetricPointRows(t *testing.T, conn driver.Conn, workspace string, want uint64) uint64 {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	var count uint64
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		row := conn.QueryRow(ctx, "SELECT count() FROM obstack.metric_points WHERE workspace_id = ?", workspace)
		if err := row.Scan(&count); err != nil {
			t.Fatalf("count metric_points for %s: %v", workspace, err)
		}
		if count >= want {
			return count
		}
		time.Sleep(200 * time.Millisecond)
	}
	return count
}

// awaitAnswer asks until the answer is want, and fails with the last one after
// 30 seconds. ClickHouse shows a row in metric_points before it has passed the
// row through the views, so the tables they fill come a moment later: often too
// short a moment to notice, but not on a busy server.
func awaitAnswer[T any](t *testing.T, conn driver.Conn, workspace, query string, want T) {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()

	for deadline := time.Now().Add(30 * time.Second); ; time.Sleep(50 * time.Millisecond) {
		var got T
		err := conn.QueryRow(ctx, query, workspace).Scan(&got)
		if err == nil && reflect.DeepEqual(got, want) {
			return
		}
		if (err != nil && !errors.Is(err, sql.ErrNoRows)) || time.Now().After(deadline) {
			t.Fatalf("got %v (error: %v), want %v, from %s", got, err, want, query)
		}
	}
}

// mixedMetricsFixture builds one export carrying all three D363 temperaments
// under one resource: a gauge (emits every round), a cumulative monotonic sum
// and a cumulative histogram (both register on round one and emit their
// delta from round two on) — write's own mixedMetricsExport, adapted here so
// this seam test drives the real HTTP/OTLP wire encoding rather than calling
// the Writer directly.
func mixedMetricsFixture(ts, startTime time.Time, sumValue float64, bucketCounts []uint64, histSum float64, histCount uint64) pmetric.Metrics {
	md := pmetric.NewMetrics()
	rm := md.ResourceMetrics().AppendEmpty()
	rm.Resource().Attributes().PutStr("service.name", "demo-agent")
	sm := rm.ScopeMetrics().AppendEmpty()

	gauge := sm.Metrics().AppendEmpty()
	gauge.SetName("it.recv.queue.depth")
	gdp := gauge.SetEmptyGauge().DataPoints().AppendEmpty()
	gdp.SetDoubleValue(42)
	gdp.SetTimestamp(pcommon.NewTimestampFromTime(ts))

	sum := sm.Metrics().AppendEmpty()
	sum.SetName("it.recv.requests.total")
	s := sum.SetEmptySum()
	s.SetAggregationTemporality(pmetric.AggregationTemporalityCumulative)
	s.SetIsMonotonic(true)
	sdp := s.DataPoints().AppendEmpty()
	sdp.SetDoubleValue(sumValue)
	sdp.SetStartTimestamp(pcommon.NewTimestampFromTime(startTime))
	sdp.SetTimestamp(pcommon.NewTimestampFromTime(ts))

	hist := sm.Metrics().AppendEmpty()
	hist.SetName("it.recv.request.duration")
	h := hist.SetEmptyHistogram()
	h.SetAggregationTemporality(pmetric.AggregationTemporalityCumulative)
	hdp := h.DataPoints().AppendEmpty()
	hdp.ExplicitBounds().FromRaw([]float64{0.1, 0.5, 1})
	hdp.BucketCounts().FromRaw(bucketCounts)
	hdp.SetSum(histSum)
	hdp.SetCount(histCount)
	hdp.SetStartTimestamp(pcommon.NewTimestampFromTime(startTime))
	hdp.SetTimestamp(pcommon.NewTimestampFromTime(ts))

	return md
}

// TestOTLPMetricsLandInClickHouseThroughTheRealWriter is the seam this task
// was missing: a real OTLP metrics export, POSTed over HTTP with a valid key,
// through a receiver wired to the REAL batch writer (startWritingServer,
// not a recorder standing in for it) — landing rows in metric_points, the 1m
// rollup (GROUP BY + matching combinators, the house query rule), and
// metric_series, exactly the way a real SDK's export would.
func TestOTLPMetricsLandInClickHouseThroughTheRealWriter(t *testing.T) {
	conn := connectReceiveClickHouse(t)
	workspace := newReceiveMetricsWorkspace(t, conn)
	srv := startWritingServer(t, workspace)

	base := time.Now().UTC().Add(-time.Minute)
	startTime := base.Add(-time.Hour)

	// Round one: the cumulative sum/histogram register their baselines and
	// emit no row (D363 §1 first-observation rule); the gauge emits.
	exportMetrics(t, srv, mixedMetricsFixture(base, startTime, 1000, []uint64{5, 10, 3}, 18, 18))
	// Round two, a second later: both cumulative series emit their delta.
	exportMetrics(t, srv, mixedMetricsFixture(base.Add(time.Second), startTime, 1400, []uint64{7, 14, 5}, 26, 26))

	// 2 gauge rows + 1 sum delta + 1 histogram delta = 4.
	if got := awaitMetricPointRows(t, conn, workspace, 4); got != 4 {
		t.Fatalf("landed %d rows in obstack.metric_points, want 4", got)
	}

	// The 1m rollup: plain-aggregate/-Merge combinators matching each column's
	// declared aggregate function, grouped by series key — never FINAL, never
	// a bare SELECT (the trace_summaries house rule, packet §3).
	awaitAnswer(t, conn, workspace, `
		SELECT sum(sum_delta) FROM obstack.metric_points_1m
		WHERE workspace_id = ? AND name = 'it.recv.requests.total'
		GROUP BY workspace_id, name, series_hash`, float64(400)) // 1400-1000
	awaitAnswer(t, conn, workspace, `
		SELECT sumForEachMerge(hist_counts) FROM obstack.metric_points_1m
		WHERE workspace_id = ? AND name = 'it.recv.request.duration'
		GROUP BY workspace_id, name, series_hash`, []uint64{2, 4, 2})

	// metric_series: the catalog/cardinality source (packet §3) — one series
	// per metric name here. Counted with uniqExact rather than count(): this is
	// an AggregatingMergeTree, and two flushes land two parts, each carrying
	// its own un-merged row for the gauge — a bare count() would read 4 the
	// moment the two exports fall in different batcher ticks (measured on the
	// pinned engine: two INSERTs for one series => count() = 2, uniqExact = 1).
	awaitAnswer(t, conn, workspace,
		"SELECT uniqExact(series_hash) FROM obstack.metric_series WHERE workspace_id = ?", uint64(3))
}
