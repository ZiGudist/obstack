package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"go.opentelemetry.io/collector/pdata/pmetric/pmetricotlp"
	"go.opentelemetry.io/collector/pdata/ptrace/ptraceotlp"

	"github.com/ZiGudist/obstack/services/ingest/internal/config"
	"github.com/ZiGudist/obstack/services/ingest/internal/keystore"
	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/pgmigrate"
	"github.com/ZiGudist/obstack/services/ingest/internal/telemetrytest"
	"github.com/ZiGudist/obstack/services/ingest/pgmigrations"
	"github.com/ZiGudist/obstack/services/ingest/telemetrymigrations"
)

// The serverless mode end to end: the wiring runServerless builds, a real
// telemetry store and a real Postgres, requests over HTTP. What is asserted is always
// read back the moment the response arrives. There is no sleep and no polling
// here, because an instance that has answered may never run again.

const testCronSecret = "cron-secret-for-tests-only"

// gate stands between the service and one of its databases so that a test can
// take that database away from the service alone. It also counts connections, which is how "this
// tick never touched ClickHouse" is observed rather than inferred.
type gate struct {
	ln     net.Listener
	target string
	dials  atomic.Int64
	epoch  atomic.Int64
	asked  atomic.Int64 // what was sent into a stranded connection, but for goodbyes

	mu     sync.Mutex
	closed bool
	conns  map[net.Conn]struct{}
}

func newGate(t *testing.T, target string) *gate {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	g := &gate{ln: ln, target: target, conns: map[net.Conn]struct{}{}}
	t.Cleanup(func() { ln.Close(); g.shut() })
	go func() {
		for {
			client, err := ln.Accept()
			if err != nil {
				return
			}
			g.dials.Add(1)
			go g.pipe(client)
		}
	}()
	return g
}

func (g *gate) pipe(client net.Conn) {
	defer client.Close()
	server, err := net.Dial("tcp", g.target)
	if err != nil {
		return
	}
	defer server.Close()

	g.mu.Lock()
	if g.closed {
		g.mu.Unlock()
		return
	}
	g.conns[client], g.conns[server] = struct{}{}, struct{}{}
	g.mu.Unlock()

	epoch := g.epoch.Load()
	done := make(chan struct{}, 2)
	goodbye := []byte{'X', 0, 0, 0, 4} // Postgres' Terminate
	forward := func(dst, src net.Conn) {
		defer func() { done <- struct{}{} }()
		buf := make([]byte, 32<<10)
		for {
			n, err := src.Read(buf)
			if err != nil {
				return
			}
			if g.epoch.Load() != epoch {
				if src == client && !bytes.Equal(buf[:n], goodbye) {
					g.asked.Add(1)
				}
				continue // stranded: swallowed, and nobody is told
			}
			if _, err := dst.Write(buf[:n]); err != nil {
				return
			}
		}
	}
	go forward(server, client)
	go forward(client, server)
	<-done

	g.mu.Lock()
	delete(g.conns, client)
	delete(g.conns, server)
	g.mu.Unlock()
}

// strand makes every open connection go silent without closing it, and lets new
// ones through. It is what an instance finds when it was frozen long enough for
// the other end and the network between to forget its connections.
func (g *gate) strand() { g.epoch.Add(1) }

// shut drops every open connection and lets no new one through.
func (g *gate) shut() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.closed = true
	for c := range g.conns {
		c.Close()
	}
}

func (g *gate) open() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.closed = false
}

// slsEnv is one running serverless process with a workspace and an ingest key.
type slsEnv struct {
	url       string
	gate      *gate // to the telemetry store; the same one as pgGate where that is Postgres
	pgGate    *gate
	store     *telemetrytest.Store
	pg        *pgxpool.Pool
	workspace string
	keyID     string
	token     string
}

func startServerless(t *testing.T) *slsEnv {
	t.Helper()
	return startWith(t, func(*config.Config) {})
}

// startWith is startServerless with a change to the configuration.
func startWith(t *testing.T, change func(*config.Config)) *slsEnv {
	t.Helper()
	requirePostgres(t)
	store := telemetrytest.Open(t)
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	return startOn(t, store, scopedPostgres(ctx, t), change)
}

// startAlone is startServerless for a test that runs the jobs over all workspaces: with
// telemetry in Postgres it has a database of its own. To the nightly clean-up the
// workspaces of every other test are gone, and it deletes what they have from before last
// week.
func startAlone(t *testing.T) *slsEnv {
	t.Helper()
	if !telemetrytest.Postgres() {
		return startServerless(t)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	own := telemetrytest.OwnPostgres(t, telemetrymigrations.FS)
	dsn := own.Config().ConnString()
	if _, err := pgmigrate.Run(ctx, dsn, pgmigrations.FS); err != nil {
		t.Fatalf("postgres migrations: %v", err)
	}
	return startOn(t, &telemetrytest.Store{PG: own}, dsn, func(*config.Config) {})
}

func startOn(t *testing.T, store *telemetrytest.Store, pgDSN string, change func(*config.Config)) *slsEnv {
	t.Helper()
	pg, err := pgxpool.New(context.Background(), pgDSN)
	if err != nil {
		t.Fatalf("open postgres: %v", err)
	}
	t.Cleanup(pg.Close)

	pgURL, err := url.Parse(pgDSN)
	if err != nil {
		t.Fatalf("parse postgres DSN: %v", err)
	}

	id := fmt.Sprintf("%d", time.Now().UnixNano())
	e := &slsEnv{
		pgGate: newGate(t, pgURL.Host), store: store, pg: pg,
		workspace: "ws_sls_" + id, keyID: "key_sls_" + id, token: "ok_test_sls_" + id,
	}
	cfg := config.Config{Serverless: true, CronSecret: testCronSecret, PostgresTelemetry: telemetrytest.Postgres()}
	if cfg.PostgresTelemetry {
		e.gate = e.pgGate
	} else {
		chURL, err := url.Parse(testDSN())
		if err != nil {
			t.Fatalf("parse test DSN: %v", err)
		}
		e.gate = newGate(t, chURL.Host)
		chURL.Host = e.gate.ln.Addr().String()
		cfg.ClickHouseDSN = chURL.String()
	}
	change(&cfg)
	e.exec(t, "INSERT INTO workspaces (id, org_id) VALUES ($1, 'org_sls')", e.workspace)
	hash := sha256.Sum256([]byte(e.token))
	e.exec(t, "INSERT INTO api_keys (id, workspace_id, name, prefix, token_hash) VALUES ($1, $2, 'sls', 'ok_test', $3)",
		e.keyID, e.workspace, hex.EncodeToString(hash[:]))

	pgURL.Host = e.pgGate.ln.Addr().String()

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}
	e.url = "http://" + ln.Addr().String()
	serveCtx, stop := context.WithCancel(context.Background())
	served := make(chan error, 1)
	go func() {
		served <- serveServerless(serveCtx, cfg, pgURL.String(), ln)
	}()
	t.Cleanup(func() {
		stop()
		if err := <-served; err != nil {
			t.Errorf("serverless process: %v", err)
		}
	})
	return e
}

// scopedPostgres is the schema-per-test isolation of the other packages.
func scopedPostgres(ctx context.Context, t *testing.T) string {
	t.Helper()
	name := fmt.Sprintf("serverless_test_%d", time.Now().UnixNano())
	admin := func(sql string) error {
		conn, err := pgx.Connect(context.Background(), testPostgresDSN())
		if err != nil {
			return err
		}
		defer conn.Close(context.Background())
		_, err = conn.Exec(context.Background(), sql)
		return err
	}
	if err := admin("CREATE SCHEMA " + name); err != nil {
		t.Fatalf("create schema: %v", err)
	}
	t.Cleanup(func() {
		if err := admin("DROP SCHEMA " + name + " CASCADE"); err != nil {
			t.Errorf("drop schema: %v", err)
		}
	})
	u, err := url.Parse(testPostgresDSN())
	if err != nil {
		t.Fatalf("parse postgres DSN: %v", err)
	}
	q := u.Query()
	q.Set("search_path", name)
	u.RawQuery = q.Encode()
	if _, err := pgmigrate.Run(ctx, u.String(), pgmigrations.FS); err != nil {
		t.Fatalf("postgres migrations: %v", err)
	}
	return u.String()
}

func (e *slsEnv) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := e.pg.Exec(context.Background(), sql, args...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

func (e *slsEnv) post(t *testing.T, path, body string) *http.Response {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, e.url+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+e.token)
	return do(t, req)
}

func (e *slsEnv) cron(t *testing.T, job, authorization string) int {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, e.url+"/cron/"+job, nil)
	if err != nil {
		t.Fatal(err)
	}
	if authorization != "" {
		req.Header.Set("Authorization", authorization)
	}
	return do(t, req).StatusCode
}

func do(t *testing.T, req *http.Request) *http.Response {
	t.Helper()
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", req.Method, req.URL.Path, err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	resp.Body = io.NopCloser(bytes.NewReader(body))
	return resp
}

func (e *slsEnv) rows(t *testing.T, table string) uint64 {
	t.Helper()
	return e.store.Rows(t, table, e.workspace)
}

// usage reads the billed spans and logs, and the key's accepted count.
func (e *slsEnv) usage(t *testing.T) (spans, logs, accepted int64) {
	t.Helper()
	if err := e.pg.QueryRow(context.Background(), `
		SELECT (SELECT coalesce(sum(spans), 0)::bigint FROM usage_ledger WHERE workspace_id = $1),
		       (SELECT coalesce(sum(logs), 0)::bigint FROM usage_ledger WHERE workspace_id = $1),
		       (SELECT coalesce(sum(accepted), 0)::bigint FROM api_key_health WHERE key_id = $2)`,
		e.workspace, e.keyID).Scan(&spans, &logs, &accepted); err != nil {
		t.Fatalf("read usage: %v", err)
	}
	return spans, logs, accepted
}

func traceJSON(at time.Time) string {
	return fmt.Sprintf(`{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"sls"}}]},
		"scopeSpans":[{"spans":[{"traceId":"0102030405060708090a0b0c0d0e0f10","spanId":"0102030405060708","name":"op",
		"startTimeUnixNano":"%d","endTimeUnixNano":"%d"}]}]}]}`, at.UnixNano(), at.Add(time.Millisecond).UnixNano())
}

func logJSON(at time.Time) string {
	return fmt.Sprintf(`{"resourceLogs":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"sls"}}]},
		"scopeLogs":[{"logRecords":[{"timeUnixNano":"%d","body":{"stringValue":"hello"}}]}]}]}`, at.UnixNano())
}

func gaugeJSON(at time.Time) string {
	return fmt.Sprintf(`{"resourceMetrics":[{"scopeMetrics":[{"metrics":[{"name":"sls.gauge","gauge":{"dataPoints":[
		{"timeUnixNano":"%d","asDouble":1}]}}]}]}]}`, at.UnixNano())
}

func counterJSON(start, at time.Time, value int) string {
	return fmt.Sprintf(`{"resourceMetrics":[{"scopeMetrics":[{"metrics":[{"name":"sls.counter","sum":{
		"aggregationTemporality":2,"isMonotonic":true,"dataPoints":[
		{"startTimeUnixNano":"%d","timeUnixNano":"%d","asInt":"%d"}]}}]}]}]}`, start.UnixNano(), at.UnixNano(), value)
}

// Done item 1: the row and its count exist when the 200 arrives, on every route
// that stores telemetry.
func TestServerlessStoresBeforeItAnswers(t *testing.T) {
	e := startServerless(t)
	now := time.Now()

	for _, tc := range []struct {
		path, body, table string
	}{
		{"/v1/traces", traceJSON(now), "spans"},
		{"/v1/logs", logJSON(now), "logs"},
		{"/v1/metrics", gaugeJSON(now), "metric_points"},
		{"/v1/integrations/vercel", fmt.Sprintf(`[{"id":"1","projectId":"p","message":"m","level":"info","timestamp":%d}]`, now.UnixMilli()), "logs"},
		{"/v1/integrations/cloudwatch", fmt.Sprintf(`{"messageType":"DATA_MESSAGE","logGroup":"/aws/lambda/x","logEvents":[{"id":"1","timestamp":%d,"message":"m"}]}`, now.UnixMilli()), "logs"},
	} {
		rowsBefore := e.rows(t, tc.table)
		_, _, acceptedBefore := e.usage(t)
		if resp := e.post(t, tc.path, tc.body); resp.StatusCode != http.StatusOK {
			t.Fatalf("%s = %d, want 200", tc.path, resp.StatusCode)
		}
		if got := e.rows(t, tc.table) - rowsBefore; got != 1 {
			t.Errorf("%s: %d new rows in %s right after the 200, want 1", tc.path, got, tc.table)
		}
		if _, _, accepted := e.usage(t); accepted-acceptedBefore != 1 {
			t.Errorf("%s: accepted moved by %d right after the 200, want 1", tc.path, accepted-acceptedBefore)
		}
	}
	// Billed usage: the one span and the three logs. Metrics are never billed.
	if spans, logs, _ := e.usage(t); spans != 1 || logs != 3 {
		t.Errorf("ledger = %d spans, %d logs; want 1 and 3", spans, logs)
	}
}

// A log with no time on it is stored at the time it arrived, and billed, on every
// route that makes logs.
func TestServerlessKeepsLogsWithoutATimestamp(t *testing.T) {
	e := startServerless(t)
	before := time.Now()

	for path, body := range map[string]string{
		"/v1/logs":                    `{"resourceLogs":[{"scopeLogs":[{"logRecords":[{"body":{"stringValue":"m"}}]}]}]}`,
		"/v1/integrations/vercel":     `[{"id":"1","projectId":"p","message":"m","level":"info"}]`,
		"/v1/integrations/cloudwatch": `{"messageType":"DATA_MESSAGE","logGroup":"/aws/lambda/x","logEvents":[{"id":"1","message":"m"}]}`,
	} {
		rowsBefore := e.rows(t, "logs")
		if resp := e.post(t, path, body); resp.StatusCode != http.StatusOK {
			t.Fatalf("%s = %d, want 200", path, resp.StatusCode)
		}
		if got := e.rows(t, "logs") - rowsBefore; got != 1 {
			t.Errorf("%s: %d new rows, want 1", path, got)
		}
	}

	var arrived uint64
	e.store.Read(t, "SELECT count() FROM obstack.logs WHERE workspace_id = ? AND toUnixTimestamp64Nano(timestamp) BETWEEN ? AND ?",
		"SELECT count(*) FROM telemetry.logs WHERE workspace_id = $1 AND timestamp BETWEEN $2 AND $3",
		[]any{e.workspace, before.UnixNano(), time.Now().UnixNano()}, &arrived)
	if arrived != 3 {
		t.Errorf("%d rows carry a time between the first request and now, want 3", arrived)
	}
	if _, logs, accepted := e.usage(t); logs != 3 || accepted != 3 {
		t.Errorf("ledger = %d logs, accepted = %d; want 3 and 3", logs, accepted)
	}
}

// partialSuccess reads what a metrics response says was rejected.
func partialSuccess(t *testing.T, resp *http.Response) (rejected int64, message string) {
	t.Helper()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200: any other tells the sender that nothing was stored", resp.StatusCode)
	}
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	export := pmetricotlp.NewExportResponse()
	if err := export.UnmarshalJSON(body); err != nil {
		t.Fatalf("response %q: %v", body, err)
	}
	return export.PartialSuccess().RejectedDataPoints(), export.PartialSuccess().ErrorMessage()
}

// dropped reads what the key's health says was refused: by the series cap, and
// because it cannot be stored.
func (e *slsEnv) dropped(t *testing.T) (cardinality, unsupported int64) {
	t.Helper()
	if err := e.pg.QueryRow(context.Background(),
		`SELECT coalesce(sum(dropped_cardinality), 0)::bigint, coalesce(sum(dropped_unsupported), 0)::bigint
		   FROM api_key_health WHERE key_id = $1`, e.keyID).Scan(&cardinality, &unsupported); err != nil {
		t.Fatalf("read key health: %v", err)
	}
	return cardinality, unsupported
}

// At the series cap a new series is rejected, and the answer says so. The series
// that are already there go on as before. The cap is the plan's, that of the largest plan
// where the plan could not be read, and the default where no plan applies: a self-hosted
// workspace has no plan row, which reads as free.
func TestServerlessSaysWhatTheSeriesCapRejects(t *testing.T) {
	const (
		pro      = " The Pro plan takes 25,000."
		asHosted = "UPDATE plans SET series_limit = 3000 WHERE id = 'free'"
	)
	t.Run("free", func(t *testing.T) {
		e := startServerless(t)
		e.exec(t, asHosted)
		saysWhatTheSeriesCapRejects(t, e, 3_000, "its limit of 3,000 active series.", pro)
	})
	t.Run("free on an install of your own", func(t *testing.T) {
		if message := saysWhatTheSeriesCapRejects(t, startServerless(t), 25_000, "its limit of 25,000 active series."); strings.Contains(message, pro) {
			t.Errorf("%q offers Pro, which takes no more", message)
		}
	})
	t.Run("pro", func(t *testing.T) {
		e := startServerless(t)
		e.exec(t, asHosted)
		e.exec(t, "INSERT INTO workspace_plans (workspace_id, plan_id) VALUES ($1, 'pro')", e.workspace)
		if message := saysWhatTheSeriesCapRejects(t, e, 25_000, "its limit of 25,000 active series."); strings.Contains(message, pro) {
			t.Errorf("%q offers Pro to who has it", message)
		}
	})
	// The last series below the cap is taken, so 25,001 to 50,000 are.
	t.Run("scale", func(t *testing.T) {
		e := startServerless(t)
		e.exec(t, asHosted)
		e.exec(t, "INSERT INTO workspace_plans (workspace_id, plan_id) VALUES ($1, 'scale')", e.workspace)
		if message := saysWhatTheSeriesCapRejects(t, e, 50_000, "its limit of 50,000 active series."); strings.Contains(message, pro) {
			t.Errorf("%q offers Pro to who has more", message)
		}
	})
	t.Run("a plan that cannot be read", func(t *testing.T) {
		e := startServerless(t)
		e.exec(t, asHosted)
		e.exec(t, "ALTER TABLE plans RENAME TO plans_away")
		saysWhatTheSeriesCapRejects(t, e, 50_000, "its limit of 50,000 active series.")
	})
	t.Run("no plans", func(t *testing.T) {
		e := startWith(t, func(cfg *config.Config) {
			cfg.RetentionDays = 30
			cfg.Serverless = !cfg.PostgresTelemetry
		})
		e.exec(t, asHosted)
		if message := saysWhatTheSeriesCapRejects(t, e, 25_000, "its limit of 25,000 active series."); strings.Contains(message, pro) {
			t.Errorf("%q offers a plan where there is none", message)
		}
	})
}

// The same without a database: a store that has read nothing yet.
func TestTheSeriesCapOfAPlanThatWasNeverRead(t *testing.T) {
	keys := keystore.New(nil)
	if got := seriesCap(config.Config{}, keys)("ws_a"); got != mapping.LargestPlanCap {
		t.Errorf("where plans apply: %d, want the largest plan's %d", got, mapping.LargestPlanCap)
	}
	if got := seriesCap(config.Config{RetentionDays: 30}, keys)("ws_a"); got != mapping.DefaultSeriesCap {
		t.Errorf("where none applies: %d, want %d", got, mapping.DefaultSeriesCap)
	}
}

func saysWhatTheSeriesCapRejects(t *testing.T, e *slsEnv, limit int, says ...string) (message string) {
	t.Helper()
	// All but one of the series the cap allows.
	others := limit - 1
	var err error
	if e.store.PG != nil {
		_, err = e.store.PG.Exec(context.Background(), `
			INSERT INTO telemetry.metric_series (workspace_id, series_hash, name, type, unit, service, attributes, last_seen)
			SELECT $1, n, 'sls.other', 'gauge', '', '', '{}', $2 FROM generate_series(1, $3) AS n`,
			e.workspace, time.Now().UnixNano(), others)
	} else {
		err = e.store.CH.Exec(context.Background(), `
			INSERT INTO obstack.metric_series (workspace_id, series_hash, name, type, first_seen, last_seen)
			SELECT ?, number + 1, 'sls.other', 'gauge', now(), now() FROM numbers(?)`, e.workspace, others)
	}
	if err != nil {
		t.Fatalf("fill the cap: %v", err)
	}
	// sls.gauge is the last one.
	if rejected, message := partialSuccess(t, e.post(t, "/v1/metrics", gaugeJSON(time.Now()))); rejected != 0 || message != "" {
		t.Fatalf("below the cap: rejected %d (%q), want nothing", rejected, message)
	}

	_, _, acceptedBefore := e.usage(t)
	rowsBefore := e.rows(t, "metric_points")

	now := time.Now()
	two := strings.Replace(gaugeJSON(now), `"metrics":[`, fmt.Sprintf(`"metrics":[{"name":"sls.new","gauge":{"dataPoints":[
		{"timeUnixNano":"%[1]d","asDouble":1},{"timeUnixNano":"%[1]d","asDouble":2}]}},`, now.UnixNano()), 1)
	rejected, message := partialSuccess(t, e.post(t, "/v1/metrics", two))
	if rejected != 2 {
		t.Errorf("rejected = %d, want the new series' 2 points", rejected)
	}
	for _, want := range append(says, `"sls.new"`) {
		if !strings.Contains(message, want) {
			t.Errorf("message = %q, want it to name %s", message, want)
		}
	}
	if got := e.rows(t, "metric_points") - rowsBefore; got != 1 {
		t.Errorf("%d new rows, want the 1 of the series that is active", got)
	}
	if _, _, accepted := e.usage(t); accepted-acceptedBefore != 1 {
		t.Errorf("accepted moved by %d, want 1: what is rejected is not accepted", accepted-acceptedBefore)
	}
	if got, _ := e.dropped(t); got != 2 {
		t.Errorf("dropped_cardinality = %d, want 2", got)
	}
	return message
}

// A summary is one point to its sender, who hears of no rejection, and to usage. It
// is stored as a count, a sum and its quantiles, and the first two as what they grew
// by, whichever instance takes the export.
func TestServerlessStoresSummaries(t *testing.T) {
	e := startServerless(t)
	_, _, acceptedBefore := e.usage(t)
	now := time.Now()
	for i, point := range []string{
		`"count":"4","sum":2,"quantileValues":[{"quantile":0.5,"value":0.25},{"quantile":0.99,"value":1.5}]`,
		`"count":"6","sum":5,"quantileValues":[{"quantile":0.5,"value":0.5},{"quantile":0.99,"value":"NaN"}]`,
	} {
		resp := e.post(t, "/v1/metrics", fmt.Sprintf(`{"resourceMetrics":[{"scopeMetrics":[{"metrics":[{"name":"gc.duration","unit":"s",
			"summary":{"dataPoints":[{"startTimeUnixNano":"%d","timeUnixNano":"%d",%s}]}}]}]}]}`,
			now.Add(-time.Hour).UnixNano(), now.Add(time.Duration(i-5)*time.Minute).UnixNano(), point))
		if rejected, message := partialSuccess(t, resp); rejected != 0 || message != "" {
			t.Fatalf("export %d: %d rejected, %q", i, rejected, message)
		}
	}
	// The first totals began before the workspace had any, so they are where the
	// second ones start from.
	var count, sum, median, p99 float64
	e.store.Read(t, `SELECT sumIf(value, name = 'gc.duration_count'), sumIf(value, name = 'gc.duration_sum'),
		       argMaxIf(value, timestamp, attributes['quantile'] = '0.5'), argMaxIf(value, timestamp, attributes['quantile'] = '0.99')
		  FROM obstack.metric_points WHERE workspace_id = ?`, `
		SELECT sum(sum_delta) FILTER (WHERE name = 'gc.duration_count'), sum(sum_delta) FILTER (WHERE name = 'gc.duration_sum'),
		       (array_agg(gauge_last ORDER BY bucket DESC) FILTER (WHERE attributes->>'quantile' = '0.5'))[1],
		       (array_agg(gauge_last ORDER BY bucket DESC) FILTER (WHERE attributes->>'quantile' = '0.99'))[1]
		  FROM telemetry.metric_points_1m JOIN telemetry.metric_series USING (workspace_id, series_hash)
		 WHERE workspace_id = $1`, []any{e.workspace}, &count, &sum, &median, &p99)
	if got, want := [4]float64{count, sum, median, p99}, [4]float64{2, 3, 0.5, 1.5}; got != want {
		t.Errorf("stored count, sum, p50 and p99 %v, want %v", got, want)
	}
	if _, _, accepted := e.usage(t); accepted-acceptedBefore != 2 {
		t.Errorf("accepted moved by %d, want the 2 points that were sent", accepted-acceptedBefore)
	}
}

// An exponential histogram is stored in one set of buckets, whatever its scale. A
// request can have as many as maxExpPoints: what is over that is not stored, the
// others are, and the answer says so.
func TestServerlessStoresExponentialHistograms(t *testing.T) {
	const most = 10_000
	e := startServerless(t)
	_, _, acceptedBefore := e.usage(t)
	now := time.Now()
	point := func(scale int) string {
		return fmt.Sprintf(`{"timeUnixNano":"%d","count":"3","sum":2.5,"scale":%d,"zeroCount":"1","positive":{"offset":-1,"bucketCounts":["2"]}}`, now.UnixNano(), scale)
	}
	export := func(points ...string) string {
		return strings.Replace(gaugeJSON(now), `"metrics":[`,
			`"metrics":[{"name":"router.service","exponentialHistogram":{"aggregationTemporality":1,"dataPoints":[`+strings.Join(points, ",")+`]}},`, 1)
	}
	if rejected, message := partialSuccess(t, e.post(t, "/v1/metrics", export(point(0), point(20)))); rejected != 0 || message != "" {
		t.Fatalf("rejected %d, %q; want nothing", rejected, message)
	}
	rejected, message := partialSuccess(t, e.post(t, "/v1/metrics", export(slices.Repeat([]string{point(3)}, most+1)...)))
	if rejected != 1 || !strings.Contains(message, `"router.service"`) || !strings.Contains(message, "10,000 exponential histograms") {
		t.Errorf("rejected %d, %q; want the one over the limit, the metric and the limit", rejected, message)
	}

	var count, zeros, inBuckets float64
	var buckets uint64
	e.store.Read(t, `
		SELECT toFloat64(sum(h_count)), toFloat64(sum(bucket_counts[1])), toFloat64(sum(arraySum(bucket_counts))), max(length(bucket_counts))
		  FROM obstack.metric_points WHERE workspace_id = ? AND type = 'histogram'`, `
		SELECT sum(h_count), sum(hist_counts[1]), sum((SELECT sum(n) FROM unnest(hist_counts) AS n)), max(cardinality(hist_counts))
		  FROM telemetry.metric_points_1m JOIN telemetry.metric_series USING (workspace_id, series_hash)
		 WHERE workspace_id = $1 AND type = 'histogram'`, []any{e.workspace}, &count, &zeros, &inBuckets, &buckets)
	if want := 3.0 * (most + 2); count != want || inBuckets != want || zeros != most+2 || mapping.ExponentialBounds(int(buckets)) == nil {
		t.Errorf("stored a count of %v, %v in %d buckets and %v zeros; want %v, and %d zeros", count, inBuckets, buckets, zeros, want, most+2)
	}
	if _, _, accepted := e.usage(t); accepted-acceptedBefore != most+2+2 {
		t.Errorf("accepted moved by %d, want %d: what is rejected is not accepted", accepted-acceptedBefore, most+2+2)
	}

	// Nothing of this export is stored, and it is a success all the same: an
	// exporter must not send it again.
	if rejected, _ := partialSuccess(t, e.post(t, "/v1/metrics",
		`{"resourceMetrics":[{"scopeMetrics":[{"metrics":[{"name":"router.service","exponentialHistogram":{"dataPoints":[{}]}}]}]}]}`)); rejected != 1 {
		t.Errorf("an export of one without a time: rejected = %d, want 1", rejected)
	}
	// It shows in the key's health, or a key that sends nothing else would look like
	// one that nobody uses.
	if _, unsupported := e.dropped(t); unsupported != 2 {
		t.Errorf("dropped_unsupported = %d, want both rejected points", unsupported)
	}
}

// A span that nothing could find again is not stored. The rest of its export is,
// and the answer says what was not. It is not billed.
func TestServerlessSaysWhichSpansAreNotStored(t *testing.T) {
	e := startServerless(t)
	spansBefore, _, acceptedBefore := e.usage(t)

	resp := e.post(t, "/v1/traces", strings.Replace(traceJSON(time.Now()), `"spans":[`, `"spans":[
		{"name":"no ids","startTimeUnixNano":"1794196035000000000"},
		{"name":"no start","traceId":"0af7651916cd43dd8448eb211c80319c","spanId":"b7ad6b7169203331"},`, 1))
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	export := ptraceotlp.NewExportResponse()
	if err := export.UnmarshalJSON(body); err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("answer = %d %q (%v), want a 200 with an export response", resp.StatusCode, body, err)
	}
	if got := export.PartialSuccess(); got.RejectedSpans() != 2 || !strings.Contains(got.ErrorMessage(), `"no ids"`) {
		t.Errorf("rejected %d, %q; want 2, and the first span's name", got.RejectedSpans(), got.ErrorMessage())
	}
	if got := e.rows(t, "spans"); got != 1 {
		t.Errorf("%d rows, want the 1 whole span", got)
	}
	if spans, _, accepted := e.usage(t); spans-spansBefore != 1 || accepted-acceptedBefore != 1 {
		t.Errorf("billed %d spans and accepted %d, want 1 of each", spans-spansBefore, accepted-acceptedBefore)
	}
	if _, unsupported := e.dropped(t); unsupported != 2 {
		t.Errorf("dropped_unsupported = %d, want the 2 spans", unsupported)
	}
}

// A log from before anything is kept, or from far ahead, is refused by itself, on every
// route that makes logs. The others of its export are stored and billed, and it shows
// in the key's health.
func TestServerlessRefusesOnlyTheLogWithAWrongTime(t *testing.T) {
	e := startServerless(t)
	now := time.Now()
	for path, body := range map[string]string{
		"/v1/logs": fmt.Sprintf(`{"resourceLogs":[{"scopeLogs":[{"logRecords":[
			{"timeUnixNano":"%d"},{"timeUnixNano":"%d"}]}]}]}`, now.UnixMilli(), now.UnixNano()),
		"/v1/integrations/vercel": fmt.Sprintf(`[{"id":"1","projectId":"p","message":"m","timestamp":%d},
			{"id":"2","projectId":"p","message":"m","timestamp":%d}]`, now.UnixMicro(), now.UnixMilli()),
		"/v1/integrations/cloudwatch": fmt.Sprintf(`{"messageType":"DATA_MESSAGE","logEvents":[
			{"id":"1","timestamp":%d,"message":"m"},{"id":"2","timestamp":%d,"message":"m"}]}`, now.UnixMicro(), now.UnixMilli()),
	} {
		rowsBefore := e.rows(t, "logs")
		if resp := e.post(t, path, body); resp.StatusCode != http.StatusOK {
			t.Errorf("%s = %d, want 200", path, resp.StatusCode)
		}
		if got := e.rows(t, "logs") - rowsBefore; got != 1 {
			t.Errorf("%s: %d new rows, want the 1 with a real time", path, got)
		}
	}
	if _, logs, accepted := e.usage(t); logs != 3 || accepted != 3 {
		t.Errorf("ledger = %d logs, accepted = %d; want 3 and 3", logs, accepted)
	}
	if _, unsupported := e.dropped(t); unsupported != 3 {
		t.Errorf("dropped_unsupported = %d, want the 3 that were refused", unsupported)
	}
}

// lastRefusal reads what the owner of the key is told about the last refusal.
func (e *slsEnv) lastRefusal(t *testing.T) (at time.Time, why string, decode, unsupported int64) {
	t.Helper()
	if err := e.pg.QueryRow(context.Background(),
		"SELECT coalesce(last_refused_at, 'epoch'), coalesce(last_refusal, ''), dropped_decode, dropped_unsupported FROM api_key_health WHERE key_id = $1",
		e.keyID).Scan(&at, &why, &decode, &unsupported); err != nil {
		t.Fatalf("read key health: %v", err)
	}
	return at, why, decode, unsupported
}

// A drain and a forwarder cannot be told that a part of a delivery was refused, so
// their answer is a 200, or they would send the good entries again. The owner reads it
// in the key's health: how many, and why.
func TestServerlessTellsTheOwnerWhatADeliveryLost(t *testing.T) {
	now := time.Now()
	for _, tc := range []struct{ name, path, body, field, onlyBad string }{
		{"vercel", "/v1/integrations/vercel", fmt.Sprintf(`[{"id":"1","projectId":"shop","message":"secret-1","timestamp":%d},
			{"id":"2","projectId":"shop","message":"secret-2","timestamp":%d,"statusCode":"secret-3"},
			{"id":"3","projectId":"shop","message":"good","timestamp":%d}]`, now.UnixMicro(), now.UnixMilli(), now.UnixMilli()), "statusCode",
			`[{"id":"4","statusCode":"200"}]`},
		{"cloudwatch", "/v1/integrations/cloudwatch", fmt.Sprintf(`{"messageType":"DATA_MESSAGE","logGroup":"/aws/lambda/shop","logEvents":[
			{"id":"1","timestamp":%d,"message":"secret-1"},
			{"id":"2","timestamp":"secret-3","message":"secret-2"},
			{"id":"3","timestamp":%d,"message":"good"}]}`, now.UnixMicro(), now.UnixMilli()), "timestamp",
			`{"messageType":"DATA_MESSAGE","logGroup":"/aws/lambda/shop","logEvents":[{"id":4}]}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := startServerless(t)
			if resp := e.post(t, tc.path, tc.body); resp.StatusCode != http.StatusOK {
				t.Errorf("status = %d, want 200: any other has the sender send the good entry again", resp.StatusCode)
			}
			if got := e.rows(t, "logs"); got != 1 {
				t.Errorf("%d rows, want the 1 good entry", got)
			}
			if _, logs, accepted := e.usage(t); logs != 1 || accepted != 1 {
				t.Errorf("ledger = %d logs, accepted = %d; want 1 and 1", logs, accepted)
			}
			at, why, decode, unsupported := e.lastRefusal(t)
			if decode != 1 || unsupported != 1 {
				t.Errorf("dropped_decode = %d, dropped_unsupported = %d; want 1 and 1", decode, unsupported)
			}
			if since := time.Since(at); since < 0 || since > time.Minute {
				t.Errorf("last_refused_at = %v, want now", at)
			}
			for _, want := range []string{fmt.Sprintf("%q", tc.field), `"shop"`, "days ahead"} {
				if !strings.Contains(why, want) {
					t.Errorf("last_refusal = %q, want it to say %s", why, want)
				}
			}
			if strings.Contains(why, "secret") {
				t.Errorf("last_refusal = %q has a value of an entry in it", why)
			}

			// A good delivery after it leaves the reason and the time as they are.
			if resp := e.post(t, "/v1/logs", logJSON(time.Now())); resp.StatusCode != http.StatusOK {
				t.Fatalf("log = %d, want 200", resp.StatusCode)
			}
			if atAfter, whyAfter, _, _ := e.lastRefusal(t); !atAfter.Equal(at) || whyAfter != why {
				t.Errorf("after a good export: %v %q, want still %v %q", atAfter, whyAfter, at, why)
			}

			// Nothing in this one can be stored, now or on a second try, so it is a 200 too.
			if resp := e.post(t, tc.path, tc.onlyBad); resp.StatusCode != http.StatusOK {
				t.Errorf("a delivery of only bad entries = %d, want 200", resp.StatusCode)
			}
			if atAfter, whyAfter, decode, _ := e.lastRefusal(t); decode != 2 || !atAfter.After(at) || strings.Contains(whyAfter, "days ahead") {
				t.Errorf("after only bad entries: dropped_decode = %d, %v %q; want 2 and the new reason", decode, atAfter, whyAfter)
			}
			if got := e.rows(t, "logs"); got != 2 {
				t.Errorf("%d rows at the end, want the 2 good ones", got)
			}
		})
	}
}

// Spans and data points are refused the same way: the answer has the count and the time
// as it was read, and only what is stored is billed.
func TestServerlessRefusesOnlyTheSpanAndThePointWithAWrongTime(t *testing.T) {
	e := startServerless(t)
	now := time.Now()
	spans := fmt.Sprintf(`{"resourceSpans":[{"scopeSpans":[{"spans":[
		{"traceId":"0102030405060708090a0b0c0d0e0f10","spanId":"0102030405060708","name":"op","startTimeUnixNano":"%d","endTimeUnixNano":"%d"},
		{"traceId":"0102030405060708090a0b0c0d0e0f11","spanId":"0102030405060709","name":"op","startTimeUnixNano":"%d","endTimeUnixNano":"%d"}]}]}]}`,
		now.UnixMilli(), now.UnixMilli()+5, now.UnixNano(), now.UnixNano()+5)
	points := fmt.Sprintf(`{"resourceMetrics":[{"scopeMetrics":[{"metrics":[{"name":"sls.level","gauge":{"dataPoints":[
		{"timeUnixNano":"%d","asDouble":1},{"timeUnixNano":"%d","asDouble":2},{"asDouble":3}]}}]}]}]}`,
		now.AddDate(0, 0, 30).UnixNano(), now.UnixNano())
	for path, want := range map[string]struct{ body, table, answer, reads string }{
		"/v1/traces":  {spans, "spans", `"rejectedSpans":"1"`, "Its time reads as 1970-01-01T"},
		"/v1/metrics": {points, "metric_points_1m", `"rejectedDataPoints":"2"`, "more than 7 days ahead"},
	} {
		resp := e.post(t, path, want.body)
		answer, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(answer), want.answer) || !strings.Contains(string(answer), want.reads) {
			t.Errorf("%s = %d %s, want 200 with %s and %q", path, resp.StatusCode, answer, want.answer, want.reads)
		}
		if got := e.rows(t, want.table); got != 1 {
			t.Errorf("%s: %d rows, want the 1 with a real time", path, got)
		}
		// The owner of the key reads what the sender was told.
		if _, why, _, _ := e.lastRefusal(t); !strings.Contains(why, want.reads) {
			t.Errorf("%s: last_refusal = %q, want it to say %q", path, why, want.reads)
		}
	}
	if spans, _, accepted := e.usage(t); spans != 1 || accepted != 2 {
		t.Errorf("ledger = %d spans, accepted = %d; want 1 and 2", spans, accepted)
	}
	if _, unsupported := e.dropped(t); unsupported != 3 {
		t.Errorf("dropped_unsupported = %d, want the 3 that were refused", unsupported)
	}
}

// A queue that goes from 10 to 4 is stored as 10 and 4, in the columns that charts
// and alerts read for a gauge.
func TestServerlessStoresTheLevelOfAnUpDownCounter(t *testing.T) {
	e := startServerless(t)
	minute := time.Now().Add(-10 * time.Minute).Truncate(time.Minute)
	for i, length := range []int{10, 4} {
		body := strings.Replace(counterJSON(minute.Add(-time.Hour), minute.Add(time.Duration(i+1)*time.Second), length),
			`"isMonotonic":true`, `"isMonotonic":false`, 1)
		if rejected, message := partialSuccess(t, e.post(t, "/v1/metrics", body)); rejected != 0 {
			t.Fatalf("length %d: rejected %d (%q)", length, rejected, message)
		}
	}

	var kind string
	var low, high, average, last float64
	e.store.Read(t, `
		SELECT toString(type), min(gauge_min), max(gauge_max), avgMerge(gauge_avg), argMaxMerge(gauge_last)
		FROM obstack.metric_points_1m WHERE workspace_id = ? AND name = 'sls.counter' GROUP BY type`, `
		SELECT type::text, gauge_min, gauge_max, sum_delta / points, gauge_last
		FROM telemetry.metric_points_1m JOIN telemetry.metric_series USING (workspace_id, series_hash)
		WHERE workspace_id = $1 AND name = 'sls.counter'`, []any{e.workspace}, &kind, &low, &high, &average, &last)
	if kind != "gauge" || low != 4 || high != 10 || average != 7 || last != 4 {
		t.Errorf("stored a %s with min %v, max %v, avg %v, last %v; want a gauge with 4, 10, 7, 4", kind, low, high, average, last)
	}
}

// Done item 2: a paused telemetry store costs a retryable 503, the process survives,
// and the sender's retry is stored and billed exactly once.
func TestServerlessSurvivesAPausedStore(t *testing.T) {
	e := startServerless(t)
	start := time.Now().Add(-time.Hour)
	point := func(minute, value int) string {
		return counterJSON(start, start.Add(time.Duration(minute)*time.Minute), value)
	}
	// A cumulative counter's baseline, and a pooled connection for the gate to cut.
	if resp := e.post(t, "/v1/metrics", point(1, 100)); resp.StatusCode != http.StatusOK {
		t.Fatalf("baseline point = %d, want 200", resp.StatusCode)
	}
	if resp := e.post(t, "/v1/traces", traceJSON(time.Now())); resp.StatusCode != http.StatusOK {
		t.Fatalf("first trace = %d, want 200", resp.StatusCode)
	}

	e.gate.shut()
	second := traceJSON(time.Now())
	for _, tc := range []struct{ path, body string }{
		{"/v1/traces", second},
		{"/v1/metrics", point(2, 107)},
		{"/v1/integrations/vercel", fmt.Sprintf(`[{"message":"m","timestamp":%d}]`, time.Now().UnixMilli())},
	} {
		resp := e.post(t, tc.path, tc.body)
		if resp.StatusCode != http.StatusServiceUnavailable {
			t.Errorf("%s with the store gone = %d, want 503", tc.path, resp.StatusCode)
		}
		if resp.Header.Get("Retry-After") == "" {
			t.Errorf("%s: the 503 names no Retry-After", tc.path)
		}
	}
	if spans, logs, _ := e.usage(t); spans != 1 || logs != 0 {
		t.Errorf("ledger after the 503s = %d spans, %d logs; want only the first trace", spans, logs)
	}

	e.gate.open()
	if resp := e.post(t, "/v1/traces", second); resp.StatusCode != http.StatusOK {
		t.Fatalf("the retry = %d, want 200 with no restart", resp.StatusCode)
	}
	if got := e.rows(t, "spans"); got != 2 {
		t.Errorf("%d spans stored, want 2", got)
	}
	if spans, _, _ := e.usage(t); spans != 2 {
		t.Errorf("%d spans billed, want 2", spans)
	}

	// The counter: a newer point overtakes the failed one, as exporters with
	// parallel senders do. The stored deltas still add up to 110 - 100, and the
	// late retry of 107 is not read as a counter reset.
	for _, p := range []string{point(3, 110), point(2, 107)} {
		if resp := e.post(t, "/v1/metrics", p); resp.StatusCode != http.StatusOK {
			t.Fatalf("counter point = %d, want 200", resp.StatusCode)
		}
	}
	var total float64
	e.store.Read(t, "SELECT sum(value) FROM obstack.metric_points WHERE workspace_id = ? AND name = 'sls.counter'",
		`SELECT sum(sum_delta) FROM telemetry.metric_points_1m JOIN telemetry.metric_series USING (workspace_id, series_hash)
		  WHERE workspace_id = $1 AND name = 'sls.counter'`, []any{e.workspace}, &total)
	if total != 10 {
		t.Errorf("counter deltas add up to %v, want 10", total)
	}
}

// An instance resumed after a long pause holds pools full of connections that
// are dead and do not say so. The first export must neither wait on them one by
// one nor be answered 200 with its usage unwritten. It asks none of them for
// anything: how long one would have cost it depends on the machine too.
func TestServerlessResumesWithDeadConnections(t *testing.T) {
	e := startServerless(t)
	const warm = 8
	statuses := make(chan int, warm)
	for range warm {
		go func() { statuses <- e.post(t, "/v1/logs", logJSON(time.Now())).StatusCode }()
	}
	for range warm {
		if got := <-statuses; got != http.StatusOK {
			t.Fatalf("export before the pause = %d, want 200", got)
		}
	}

	e.gate.strand()
	e.pgGate.strand()
	time.Sleep(pausedAfter + 100*time.Millisecond)

	if resp := e.post(t, "/v1/logs", logJSON(time.Now())); resp.StatusCode != http.StatusOK {
		t.Errorf("first export after the pause = %d, want 200", resp.StatusCode)
	}
	if store, accounts := e.gate.asked.Load(), e.pgGate.asked.Load(); store != 0 || accounts != 0 {
		t.Errorf("the first export after the pause used dead connections: %d times to the store, %d to the accounts", store, accounts)
	}
	if got := e.rows(t, "logs"); got != warm+1 {
		t.Errorf("%d logs stored, want %d", got, warm+1)
	}
	if _, logs, _ := e.usage(t); logs != warm+1 {
		t.Errorf("%d logs billed, want %d", logs, warm+1)
	}
}

// A ledger that refuses the write. With ClickHouse the rows are stored by then, so
// the export must not become a retry and its count waits for the next flush. With
// Postgres rows and count are one transaction: neither is stored, the sender is
// asked to retry, and the retry is stored and billed once.
func TestServerlessWhenTheLedgerFails(t *testing.T) {
	e := startServerless(t)
	if resp := e.post(t, "/v1/traces", traceJSON(time.Now())); resp.StatusCode != http.StatusOK {
		t.Fatalf("first trace = %d, want 200", resp.StatusCode)
	}
	// It fails when the row is written, which is after the spans were.
	e.exec(t, "ALTER TABLE usage_ledger ADD CONSTRAINT shut CHECK (spans < 2)")
	second := traceJSON(time.Now())
	resp := e.post(t, "/v1/traces", second)

	if !telemetrytest.Postgres() {
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("trace with the ledger shut = %d, want 200: its rows are stored", resp.StatusCode)
		}
		e.exec(t, "ALTER TABLE usage_ledger DROP CONSTRAINT shut")
		// The next flush carries both; a rule tick is one.
		if got := e.cron(t, "evaluate-rules", "Bearer "+testCronSecret); got != http.StatusOK {
			t.Fatalf("cron = %d, want 200", got)
		}
		if spans, _, _ := e.usage(t); spans != 2 {
			t.Errorf("%d spans billed after the ledger came back, want 2", spans)
		}
		return
	}

	if resp.StatusCode != http.StatusServiceUnavailable || resp.Header.Get("Retry-After") == "" {
		t.Errorf("trace with the ledger shut = %d with Retry-After %q, want a 503 with one",
			resp.StatusCode, resp.Header.Get("Retry-After"))
	}
	if stored, counted := e.storedAndCounted(t); stored != 1 || counted != 1 {
		t.Errorf("after the 503: %d spans stored, %d counted; want only the first of each", stored, counted)
	}
	e.exec(t, "ALTER TABLE usage_ledger DROP CONSTRAINT shut")
	if resp := e.post(t, "/v1/traces", second); resp.StatusCode != http.StatusOK {
		t.Fatalf("the retry = %d, want 200", resp.StatusCode)
	}
	if stored, counted := e.storedAndCounted(t); stored != 2 || counted != 2 {
		t.Errorf("after the retry: %d spans stored, %d counted; want 2 and 2", stored, counted)
	}
	if _, _, accepted := e.usage(t); accepted != 2 {
		t.Errorf("the key's accepted count = %d, want 2", accepted)
	}
}

// storedAndCounted reads a workspace's spans and its ledger in one statement, so
// in one snapshot. It is for telemetry in Postgres.
func (e *slsEnv) storedAndCounted(t *testing.T) (stored, counted int64) {
	t.Helper()
	if err := e.pg.QueryRow(context.Background(), `
		SELECT (SELECT count(*) FROM telemetry.spans WHERE workspace_id = $1),
		       (SELECT coalesce(sum(spans), 0)::bigint FROM usage_ledger WHERE workspace_id = $1)`,
		e.workspace).Scan(&stored, &counted); err != nil {
		t.Fatalf("read spans and ledger: %v", err)
	}
	return stored, counted
}

// An export of a workspace over its quota is stored in part. What was kept is what
// is billed, and what was shed is on the key's health row, not in the bill.
func TestServerlessCountsWhatOverQuotaSheds(t *testing.T) {
	e := startServerless(t)
	e.exec(t, "UPDATE plans SET event_quota = 0") // before the first request reads it

	const traces = 200
	at := time.Now()
	spans := make([]string, traces)
	for i := range spans {
		spans[i] = fmt.Sprintf(`{"traceId":"%032x","spanId":"%016x","name":"op","startTimeUnixNano":"%d","endTimeUnixNano":"%d"}`,
			i+1, i+1, at.UnixNano(), at.UnixNano())
	}
	export := func(spans ...string) {
		t.Helper()
		body := `{"resourceSpans":[{"scopeSpans":[{"spans":[` + strings.Join(spans, ",") + `]}]}]}`
		if resp := e.post(t, "/v1/traces", body); resp.StatusCode != http.StatusOK {
			t.Fatalf("export over quota = %d, want 200", resp.StatusCode)
		}
	}
	check := func(sent int64) {
		t.Helper()
		stored := int64(e.rows(t, "spans"))
		billed, _, accepted := e.usage(t)
		var shed int64
		if err := e.pg.QueryRow(context.Background(), "SELECT dropped_quota FROM api_key_health WHERE key_id = $1", e.keyID).Scan(&shed); err != nil {
			t.Fatal(err)
		}
		if stored == 0 || shed == 0 {
			t.Fatalf("%d spans stored and %d shed: this export does not test sampling", stored, shed)
		}
		if billed != stored || accepted != stored || stored+shed != sent {
			t.Errorf("of %d spans %d were stored: billed %d, accepted %d, shed %d", sent, stored, billed, accepted, shed)
		}
	}
	export(spans...)
	check(traces)

	// An export shed whole stores no rows for its count to go with.
	kept := e.rows(t, "spans")
	export(spans[1])
	if e.rows(t, "spans") != kept {
		t.Fatal("the trace was kept; pick one that sampling sheds")
	}
	check(traces + 1)
}

// With billing off no plan applies, so a workspace that is far over the free plan's
// quota keeps every span. Telemetry in Postgres runs this in the always-on service,
// which is how a self-hosted install without ClickHouse runs.
func TestNoPlansNothingIsSampled(t *testing.T) {
	e := startWith(t, func(cfg *config.Config) {
		cfg.RetentionDays = 30
		cfg.Serverless = !cfg.PostgresTelemetry
	})
	e.exec(t, "UPDATE plans SET event_quota = 0")

	const traces = 200
	at := time.Now()
	spans := make([]string, traces)
	for i := range spans {
		spans[i] = fmt.Sprintf(`{"traceId":"%032x","spanId":"%016x","name":"op","startTimeUnixNano":"%d","endTimeUnixNano":"%d"}`,
			i+1, i+1, at.UnixNano(), at.UnixNano())
	}
	if resp := e.post(t, "/v1/traces", `{"resourceSpans":[{"scopeSpans":[{"spans":[`+strings.Join(spans, ",")+`]}]}]}`); resp.StatusCode != http.StatusOK {
		t.Fatalf("export = %d, want 200", resp.StatusCode)
	}
	if stored := e.rows(t, "spans"); stored != traces {
		t.Errorf("%d of %d spans were stored", stored, traces)
	}
	if billed, _, _ := e.usage(t); billed != traces {
		t.Errorf("the usage page would show %d spans of %d", billed, traces)
	}
	if telemetrytest.Postgres() {
		if code := e.cron(t, "retention", "Bearer "+testCronSecret); code != http.StatusNotFound {
			t.Errorf("GET /cron/retention = %d in the always-on service, want 404: it runs its own loops", code)
		}
	}
}

// The key the migrations seed is printed in the repository. Revoking it is safe to
// repeat at every boot and touches no other key.
func TestRevokeDevKey(t *testing.T) {
	e := startServerless(t)
	for range 2 {
		if err := revokeDevKey(context.Background(), e.pg); err != nil {
			t.Fatal(err)
		}
	}
	if resp := e.post(t, "/v1/traces", traceJSON(time.Now())); resp.StatusCode != http.StatusOK {
		t.Errorf("an issued key = %d, want 200", resp.StatusCode)
	}
	e.token = "ok_dev_local"
	if resp := e.post(t, "/v1/traces", traceJSON(time.Now())); resp.StatusCode != http.StatusUnauthorized {
		t.Errorf("ok_dev_local = %d, want 401", resp.StatusCode)
	}
}

// The usage row of a busy workspace is the one row every instance writes. While
// somebody else holds it, a burst arrives; at no moment may a span be stored and
// not counted, because an instance may be dropped at any moment. Held past the
// writer's own limit, the row costs the export and not the count.
func TestServerlessNeverStoresWhatItHasNotCounted(t *testing.T) {
	if !telemetrytest.Postgres() {
		return // two databases, so no one transaction: see settle
	}
	e := startServerless(t)
	if resp := e.post(t, "/v1/traces", traceJSON(time.Now())); resp.StatusCode != http.StatusOK {
		t.Fatalf("first trace = %d, want 200", resp.StatusCode)
	}
	// hold takes the workspace's usage row and gives it back when it is called.
	hold := func() (release func()) {
		tx, err := e.pg.Begin(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		if _, err := tx.Exec(context.Background(), "SELECT 1 FROM usage_ledger WHERE workspace_id = $1 FOR UPDATE", e.workspace); err != nil {
			t.Fatal(err)
		}
		return func() { tx.Rollback(context.Background()) }
	}
	mismatches := 0
	compare := func() {
		if stored, counted := e.storedAndCounted(t); stored != counted {
			if mismatches++; mismatches == 1 {
				t.Errorf("%d spans stored, %d counted", stored, counted)
			}
		}
	}
	burst := func(exports int) <-chan int {
		statuses := make(chan int, exports)
		for range exports {
			go func() { statuses <- e.post(t, "/v1/traces", traceJSON(time.Now())).StatusCode }()
		}
		return statuses
	}

	const exports = 50
	release := hold()
	statuses := burst(exports)
	for begin := time.Now(); time.Since(begin) < settleTimeout+500*time.Millisecond; time.Sleep(20 * time.Millisecond) {
		compare()
	}
	release()
	for range exports {
		if got := <-statuses; got != http.StatusOK {
			t.Errorf("export during the burst = %d, want 200", got)
		}
		compare()
	}
	if stored, counted := e.storedAndCounted(t); stored != exports+1 || counted != exports+1 {
		t.Errorf("after the burst: %d spans stored, %d counted; want %d of each", stored, counted, exports+1)
	}

	release = hold()
	if got := <-burst(1); got != http.StatusServiceUnavailable {
		t.Errorf("export with its usage row held throughout = %d, want 503", got)
	}
	compare()
	release()
	compare()
}

// Done items 3 and 4: the cron routes are shut without the secret, touch
// ClickHouse only when something is due, and each does its job once.
func TestServerlessCronRoutes(t *testing.T) {
	e := startAlone(t)
	jobs := []string{"evaluate-rules", "evaluate-slos", "deliver-alerts", "metric-history", "retention"}

	for _, job := range jobs {
		for _, header := range []string{"", "Bearer wrong-secret-of-some-length", testCronSecret, "Bearer "} {
			if got := e.cron(t, job, header); got != http.StatusUnauthorized {
				t.Errorf("%s with Authorization %q = %d, want 401", job, header, got)
			}
		}
	}

	auth := "Bearer " + testCronSecret
	for _, job := range jobs[:4] {
		if got := e.cron(t, job, auth); got != http.StatusOK {
			t.Errorf("%s with nothing due = %d, want 200", job, got)
		}
	}
	if n := e.gate.dials.Load(); n != 0 && e.gate != e.pgGate {
		t.Errorf("ticks with nothing due opened %d ClickHouse connections, want 0", n)
	}

	// One span an hour old, one rule and one SLO that it breaches, one endpoint.
	if resp := e.post(t, "/v1/traces", traceJSON(time.Now())); resp.StatusCode != http.StatusOK {
		t.Fatalf("trace = %d, want 200", resp.StatusCode)
	}
	var delivered atomic.Int64
	hook := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { delivered.Add(1) }))
	defer hook.Close()
	e.exec(t, "INSERT INTO notification_channels (id, workspace_id, name, kind, target, enabled) VALUES ('chan', $1, 'c', 'webhook', $2, true)",
		e.workspace, hook.URL)
	// next_eval_at later in this minute: due for a scheduler that calls once a
	// minute, not yet due for the loop's own `<= now()`.
	e.exec(t, `INSERT INTO alert_rules (id, workspace_id, name, condition, severity, channel_id, enabled, state, next_eval_at)
		VALUES ('rule', $1, 'any traffic', '{"source":"trace","signal":"p95_ms","service":null,"window":"15m","op":">","threshold":0.5}',
		        'warning', 'chan', true, 'ok', date_trunc('minute', now()) + interval '59.9 seconds')`, e.workspace)
	e.exec(t, `INSERT INTO slos (id, workspace_id, name, indicator, target, eval_window)
		VALUES ('slo', $1, 's', '{"kind":"availability","service":null}', 99, '7d')`, e.workspace)

	for range 2 { // the scheduler may deliver the same run twice
		if got := e.cron(t, "evaluate-rules", auth); got != http.StatusOK {
			t.Fatalf("evaluate-rules = %d, want 200", got)
		}
	}
	var state string
	var events int
	if err := e.pg.QueryRow(context.Background(),
		"SELECT (SELECT state FROM alert_rules WHERE id = 'rule'), (SELECT count(*) FROM alert_events)").Scan(&state, &events); err != nil {
		t.Fatal(err)
	}
	if state != "firing" || events != 1 {
		t.Errorf("after two rule ticks: state %q, %d events; want firing and 1", state, events)
	}

	if got := e.cron(t, "evaluate-slos", auth); got != http.StatusOK {
		t.Fatalf("evaluate-slos = %d, want 200", got)
	}
	var status string
	if err := e.pg.QueryRow(context.Background(), "SELECT status FROM slos WHERE id = 'slo'").Scan(&status); err != nil {
		t.Fatal(err)
	}
	if status != "healthy" {
		t.Errorf("slo status after its tick = %q, want healthy", status)
	}

	// The test's endpoint is on loopback, which the egress policy refuses (D492),
	// so a delivery here is an attempt that is recorded, not one that arrives.
	if got := e.cron(t, "deliver-alerts", auth); got != http.StatusOK {
		t.Fatalf("deliver-alerts = %d, want 200", got)
	}
	var attempts int
	if err := e.pg.QueryRow(context.Background(), "SELECT attempts FROM alert_events").Scan(&attempts); err != nil {
		t.Fatal(err)
	}
	if attempts != 1 || delivered.Load() != 0 {
		t.Errorf("one delivery tick made %d attempts (%d arrived), want exactly 1 refused attempt", attempts, delivered.Load())
	}

	// Retention: a row past the free plan's window goes, today's stays.
	old := time.Now().AddDate(0, 0, -30)
	if resp := e.post(t, "/v1/logs", logJSON(old)); resp.StatusCode != http.StatusOK {
		t.Fatalf("old log = %d, want 200", resp.StatusCode)
	}
	if got := e.cron(t, "retention", auth); got != http.StatusOK {
		t.Fatalf("retention = %d, want 200", got)
	}
	if logs, spans := e.rows(t, "logs"), e.rows(t, "spans"); logs != 0 || spans != 1 {
		t.Errorf("after retention: %d old logs, %d fresh spans; want 0 and 1", logs, spans)
	}
}

// The per-minute key counts are trimmed by a flush, and with telemetry in Postgres
// hardly anything is flushed. The rule tick does it there.
func TestServerlessRuleTickTrimsKeyMinutes(t *testing.T) {
	if !telemetrytest.Postgres() {
		return // every export flushes, and internal/metering tests that a flush trims
	}
	e := startServerless(t)
	if resp := e.post(t, "/v1/logs", logJSON(time.Now())); resp.StatusCode != http.StatusOK {
		t.Fatalf("log = %d, want 200", resp.StatusCode)
	}
	e.exec(t, `INSERT INTO api_key_health_windows (key_id, workspace_id, bucket_start, accepted)
		VALUES ($1, $2, date_trunc('minute', now()) - interval '1 hour', 7)`, e.keyID, e.workspace)
	if got := e.cron(t, "evaluate-rules", "Bearer "+testCronSecret); got != http.StatusOK {
		t.Fatalf("cron = %d, want 200", got)
	}
	var buckets, accepted int64
	if err := e.pg.QueryRow(context.Background(),
		"SELECT count(*), coalesce(sum(accepted), 0)::bigint FROM api_key_health_windows WHERE key_id = $1", e.keyID).Scan(&buckets, &accepted); err != nil {
		t.Fatal(err)
	}
	if buckets != 1 || accepted != 1 {
		t.Errorf("after the tick: %d minutes with %d accepted, want only the one just written", buckets, accepted)
	}
}

// Done item 5: concurrent small exports share parts. A part's name states the
// range of blocks it was built from, and a merge keeps the range, so the blocks
// are counted instead of the parts: merging cannot make this pass. The table numbers
// its blocks in one row, and a merge with an older part takes in all the numbers
// between the two, so only the ones from after the start count. An old random date
// keeps the records away from what other tests write in the meantime.
func TestServerlessExportsShareParts(t *testing.T) {
	e := startServerless(t)
	const exports = 200
	at := time.Now().AddDate(0, 0, -20-rand.IntN(60))
	var before int64
	if !telemetrytest.Postgres() {
		if err := e.store.CH.QueryRow(context.Background(),
			"SELECT max(toInt64(splitByChar('_', _part)[3])) FROM obstack.logs").Scan(&before); err != nil {
			t.Fatal(err)
		}
	}

	client := &http.Client{Transport: &http.Transport{MaxConnsPerHost: exports}}
	errs := make(chan error, exports)
	for range exports {
		go func() {
			req, err := http.NewRequest(http.MethodPost, e.url+"/v1/logs", strings.NewReader(logJSON(at)))
			if err != nil {
				errs <- err
				return
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+e.token)
			resp, err := client.Do(req)
			if err == nil {
				resp.Body.Close()
				if resp.StatusCode != http.StatusOK {
					err = errors.New(resp.Status)
				}
			}
			errs <- err
		}()
	}
	for range exports {
		if err := <-errs; err != nil {
			t.Fatalf("concurrent export: %v", err)
		}
	}

	if got := e.rows(t, "logs"); got != exports {
		t.Errorf("%d rows stored, want %d", got, exports)
	}
	if _, logs, _ := e.usage(t); logs != exports {
		t.Errorf("%d logs billed, want %d", logs, exports)
	}
	if telemetrytest.Postgres() {
		return // no parts to share: the rows and the bill are the whole promise
	}
	var blocks int64
	if err := e.store.CH.QueryRow(context.Background(), `
		SELECT sum(toInt64(name[3]) - greatest(toInt64(name[2]) - 1, ?))
		FROM (SELECT DISTINCT splitByChar('_', _part) AS name FROM obstack.logs WHERE workspace_id = ?)`,
		before, e.workspace).Scan(&blocks); err != nil {
		t.Fatal(err)
	}
	t.Logf("%d concurrent exports were written as %d blocks", exports, blocks)
	if blocks > exports/4 {
		t.Errorf("%d exports became %d blocks, want far fewer: async inserts are not batching", exports, blocks)
	}
}

// The public listener carries no metrics, and a health probe asks no database.
func TestServerlessPublicSurface(t *testing.T) {
	e := startServerless(t)
	for path, want := range map[string]int{"/healthz": 200, "/metrics": 404, "/": 404} {
		resp, err := http.Get(e.url + path)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != want {
			t.Errorf("GET %s = %d, want %d", path, resp.StatusCode, want)
		}
	}
	if n := e.gate.dials.Load(); n != 0 {
		t.Errorf("boot and /healthz opened %d connections to the telemetry store, want 0", n)
	}
}

// Boot with both databases unreachable: the process serves, and says retry.
func TestServerlessBootsWithNothingReachable(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(context.Background())
	served := make(chan error, 1)
	go func() {
		served <- serveServerless(ctx, config.Config{
			Serverless:    true,
			ClickHouseDSN: "clickhouse://u@127.0.0.1:1/obstack", PostgresTelemetry: telemetrytest.Postgres(),
		}, "postgres://u@127.0.0.1:1/obstack", ln)
	}()

	req, _ := http.NewRequest(http.MethodPost, "http://"+ln.Addr().String()+"/v1/logs", strings.NewReader(logJSON(time.Now())))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer ok_test_anything")
	// 503 and not 401: an exporter drops the batch on a 401.
	if resp := do(t, req); resp.StatusCode != http.StatusServiceUnavailable {
		t.Errorf("export with nothing reachable = %d, want 503", resp.StatusCode)
	}
	// No secret configured: shut, not open.
	cronReq, _ := http.NewRequest(http.MethodGet, "http://"+ln.Addr().String()+"/cron/retention", nil)
	cronReq.Header.Set("Authorization", "Bearer ")
	if resp := do(t, cronReq); resp.StatusCode != http.StatusUnauthorized {
		t.Errorf("cron with no secret configured = %d, want 401", resp.StatusCode)
	}
	stop()
	if err := <-served; err != nil {
		t.Errorf("serverless process: %v", err)
	}
}
