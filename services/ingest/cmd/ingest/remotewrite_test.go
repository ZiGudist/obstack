package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/ZiGudist/obstack/services/ingest/internal/config"
	"github.com/ZiGudist/obstack/services/ingest/internal/receive"
	"github.com/ZiGudist/obstack/services/ingest/internal/remotewrite"
	"github.com/ZiGudist/obstack/services/ingest/internal/remotewrite/remotewritetest"
	"github.com/ZiGudist/obstack/services/ingest/internal/write"
)

func startRemoteWrite(t *testing.T) *slsEnv {
	t.Helper()
	return startWith(t, func(cfg *config.Config) { cfg.RemoteWrite = true })
}

// remoteWrite sends one request and returns the status, how many samples the answer
// says were stored, and what it says.
func (e *slsEnv) remoteWrite(t *testing.T, sent remotewrite.Request) (status int, samples, body string, header http.Header) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, e.url+receive.RemoteWritePath, bytes.NewReader(remotewritetest.Body(sent)))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/x-protobuf")
	req.Header.Set("Content-Encoding", "snappy")
	req.Header.Set("Authorization", "Bearer "+e.token)
	resp := do(t, req)
	answer, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, resp.Header.Get("X-Prometheus-Remote-Write-Samples-Written"), string(answer), resp.Header
}

// scrape is what an exporter says at one time, as the requests of Prometheus bring it.
func scrape(at time.Time, requests, commits, observations float64) remotewrite.Request {
	ms := at.UnixMilli()
	target := []string{"job", "api", "instance", "api-1:8080"}
	return remotewrite.Request{Series: []remotewrite.Series{
		remotewritetest.Series("up", ms, 1, target...),
		remotewritetest.Series("http_requests_total", ms, requests, target...),
		remotewritetest.Series("pg_stat_database_xact_commit", ms, commits, target...),
		remotewritetest.Series("rpc_seconds_count", ms, observations, target...),
		remotewritetest.Series("rpc_seconds_bucket", ms, observations, append(target, "le", "+Inf")...),
	}}
}

// What Prometheus sends from its first minute to a restart of the exporter: values
// before any type, one request twice, and then the types. Every counter shows how much
// it grew since the first value, and every metric is there once.
func TestRemoteWriteStoresTheGrowth(t *testing.T) {
	e := startRemoteWrite(t)
	_, _, acceptedBefore := e.usage(t)
	send := func(req remotewrite.Request) {
		t.Helper()
		status, samples, body, _ := e.remoteWrite(t, req)
		if want := fmt.Sprint(req.Samples()); status != http.StatusNoContent || samples != want {
			t.Fatalf("status %d, %s samples, %q; want 204 and %s", status, samples, body, want)
		}
	}
	start := time.Now().Add(-10 * time.Minute)
	at := func(second int) time.Time { return start.Add(time.Duration(second) * time.Second) }

	send(scrape(at(0), 100, 5000, 50))
	send(scrape(at(15), 104, 5020, 51))
	send(scrape(at(15), 104, 5020, 51))
	if _, _, accepted := e.usage(t); accepted-acceptedBefore != 3 {
		t.Errorf("accepted moved by %d, want the 3 of http_requests_total: the others wait for their type", accepted-acceptedBefore)
	}
	send(remotewrite.Request{Types: map[string]string{
		"up": "gauge", "http_requests_total": "counter", "pg_stat_database_xact_commit": "counter", "rpc_seconds": "histogram",
	}})
	send(scrape(at(60), 110, 5100, 57))
	send(scrape(at(75), 3, 7, 2)) // the exporter began again
	send(scrape(at(75), 3, 7, 2))

	for name, want := range map[string]float64{"http_requests_total": 13, "pg_stat_database_xact_commit": 107, "rpc_seconds_count": 9} {
		var grew float64
		e.store.Read(t, `SELECT sum(sum_delta) FROM obstack.metric_points_1m WHERE workspace_id = ? AND name = ?`, `
			SELECT sum(sum_delta) FROM telemetry.metric_points_1m JOIN telemetry.metric_series USING (workspace_id, series_hash)
			 WHERE workspace_id = $1 AND name = $2`, []any{e.workspace, name}, &grew)
		if grew != want {
			t.Errorf("%s grew by %v, want %v", name, grew, want)
		}
	}
	var listed, service, instance string
	e.store.Read(t, `
		SELECT arrayStringConcat(arraySort(groupUniqArray(concat(name, ' ', toString(type)))), ', '), any(service), any(attributes['service.instance.id'])
		  FROM obstack.metric_series WHERE workspace_id = ?`, `
		SELECT string_agg(DISTINCT name || ' ' || type, ', ' ORDER BY name || ' ' || type), min(service), min(attributes->>'service.instance.id')
		  FROM telemetry.metric_series WHERE workspace_id = $1`, []any{e.workspace}, &listed, &service, &instance)
	if want := "http_requests_total sum, pg_stat_database_xact_commit sum, rpc_seconds_count sum, up gauge"; listed != want {
		t.Errorf("the metrics are %s; want %s", listed, want)
	}
	if service != "api" || instance != "api-1:8080" {
		t.Errorf("service %q, instance %q; want the job and the instance", service, instance)
	}
	if dropped, _ := e.dropped(t); dropped != 0 {
		t.Errorf("%d dropped at the cap, want none", dropped)
	}
}

// Of a request with a sample that cannot be stored, the others are, and the answer is
// one that Prometheus does not repeat.
func TestRemoteWriteStoresTheRest(t *testing.T) {
	e := startRemoteWrite(t)
	now := time.Now().UnixMilli()
	req := remotewrite.Request{
		Series: []remotewrite.Series{remotewritetest.Series("up", now, 1), remotewritetest.Series("up", 5, 1, "job", "wrong-clock")},
		Types:  map[string]string{"up": "gauge"},
	}
	status, samples, body, _ := e.remoteWrite(t, req)
	if status != http.StatusBadRequest || samples != "1" || !strings.Contains(body, "1970-01-01") {
		t.Errorf("status %d, %s samples, %q; want 400, 1 and the time", status, samples, body)
	}
	if n := e.rows(t, "metric_series"); n != 1 {
		t.Errorf("%d series, want 1", n)
	}
}

// Another receiver that knows no types yet, and one that cannot ask for them.
func TestRemoteWriteWithTheStoreAway(t *testing.T) {
	e := startRemoteWrite(t)
	req := remotewrite.Request{
		Series: []remotewrite.Series{remotewritetest.Series("up", time.Now().UnixMilli(), 1)},
		Types:  map[string]string{"up": "gauge"},
	}
	if status, _, body, _ := e.remoteWrite(t, req); status != http.StatusNoContent {
		t.Fatalf("status %d (%s), want 204", status, body)
	}
	e.pgGate.shut()
	e.gate.shut()
	req.Series[0].Samples[0].At += 1000
	if status, samples, body, header := e.remoteWrite(t, req); status != http.StatusServiceUnavailable || samples != "0" || header.Get("Retry-After") == "" {
		t.Errorf("with the store away: status %d, %s samples, %q, Retry-After %q; want 503", status, samples, body, header.Get("Retry-After"))
	}
	e.pgGate.open()
	e.gate.open()
	var status int
	for range 20 { // the pool finds its dead connections one by one
		if status, _, _, _ = e.remoteWrite(t, req); status == http.StatusNoContent {
			break
		}
		time.Sleep(250 * time.Millisecond)
	}
	if status != http.StatusNoContent {
		t.Errorf("once it is back: status %d, want 204", status)
	}
}

// Where every request is paid for, the route is shut until somebody opens it.
func TestRemoteWriteIsOffInServerlessMode(t *testing.T) {
	for _, value := range []string{"", "true"} {
		t.Setenv(config.EnvMode, config.ModeServerless)
		t.Setenv(config.EnvTelemetryStore, config.StorePostgres)
		t.Setenv(config.EnvRemoteWrite, value)
		cfg, err := config.Load()
		if err != nil {
			t.Fatal(err)
		}
		if on := remoteWrite(cfg, nil, nil) != nil; on != (value == "true") {
			t.Errorf("%s=%q: on is %v", config.EnvRemoteWrite, value, on)
		}
	}
	e := startServerless(t)
	status, _, body, _ := e.remoteWrite(t, remotewrite.Request{})
	if status != http.StatusNotFound || !strings.Contains(body, "OpenTelemetry Collector") {
		t.Errorf("status %d, %q; want 404 and what to use instead", status, body)
	}
}

// The cap refuses new series and nothing else: what is already sent goes on.
func TestRemoteWriteAtTheSeriesCap(t *testing.T) {
	e := startRemoteWrite(t)
	learned := remotewrite.Request{Types: map[string]string{"up": "gauge", "other": "gauge"}}
	learned.Series = []remotewrite.Series{remotewritetest.Series("up", time.Now().UnixMilli(), 1)}
	if status, _, body, _ := e.remoteWrite(t, learned); status != http.StatusNoContent {
		t.Fatalf("status %d (%s), want 204", status, body)
	}
	var many remotewrite.Request
	for i := range write.DefaultSeriesCap + 9 {
		many.Series = append(many.Series, remotewritetest.Series("other", time.Now().UnixMilli(), 1, "n", fmt.Sprint(i)))
	}
	status, samples, body, _ := e.remoteWrite(t, many)
	if status != http.StatusBadRequest || samples != fmt.Sprint(write.DefaultSeriesCap-1) || !strings.Contains(body, "25000 active series") {
		t.Errorf("status %d, %s samples, %q; want 400 and all but 10", status, samples, body)
	}
	if status, _, body, _ := e.remoteWrite(t, learned); status != http.StatusNoContent {
		t.Errorf("a series from before the cap: status %d (%s), want 204", status, body)
	}
	if n, err := e.pg.Exec(context.Background(), "SELECT 1 FROM metric_types WHERE workspace_id = $1", e.workspace); err != nil || n.RowsAffected() != 2 {
		t.Errorf("%d types, %v; want 2", n.RowsAffected(), err)
	}
}
