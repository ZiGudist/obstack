package receive_test

import (
	"bytes"
	"context"
	"errors"
	"io"
	"math"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"go.opentelemetry.io/collector/pdata/pmetric"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/metering"
	"github.com/ZiGudist/obstack/services/ingest/internal/receive"
	"github.com/ZiGudist/obstack/services/ingest/internal/remotewrite"
	"github.com/ZiGudist/obstack/services/ingest/internal/remotewrite/remotewritetest"
)

// fakeTypes stands in for the table: what the route has to get right is when it asks,
// and what it answers when it gets nothing.
type fakeTypes struct {
	mu      sync.Mutex
	learned map[string]string
	kinds   map[string]remotewrite.Kind
	asked   []string
	err     error
}

func (f *fakeTypes) Learn(_ context.Context, _ string, types map[string]string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(types) > 0 {
		f.learned = types
	}
	return f.err
}

func (f *fakeTypes) Kinds(_ context.Context, _ string, names []string) (map[string]remotewrite.Kind, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.asked = names
	return f.kinds, f.err
}

// fakeStore takes the points, and refuses what it is told to.
type fakeStore struct {
	mu        sync.Mutex
	workspace string
	stored    []pmetric.Metrics
	rejected  mapping.Rejected
	err       error
	panics    bool
}

func (f *fakeStore) StoreMetrics(_ context.Context, workspaceID string, md pmetric.Metrics, _ metering.Usage) (mapping.Rejected, error) {
	if f.panics {
		panic("a sample that breaks the mapping")
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err == nil {
		f.workspace, f.stored = workspaceID, append(f.stored, md)
	}
	return f.rejected, f.err
}

func (f *fakeStore) CountsUsage() bool { return false }

type written struct {
	status  int
	samples string // the header that says how many were stored
	header  http.Header
	body    string
}

// remoteWrite sends like Prometheus 3.17. headers replace its own, in pairs.
func remoteWrite(t *testing.T, srv *receive.Server, token string, body []byte, headers ...string) written {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, "http://"+srv.HTTPAddr()+receive.RemoteWritePath, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	for i, own := 0, append([]string{
		"Authorization", "Bearer " + token,
		"Content-Type", "application/x-protobuf",
		"Content-Encoding", "snappy",
		"X-Prometheus-Remote-Write-Version", "0.1.0",
	}, headers...); i < len(own); i += 2 {
		req.Header.Set(own[i], own[i+1])
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	answer, _ := io.ReadAll(resp.Body)
	return written{resp.StatusCode, resp.Header.Get("X-Prometheus-Remote-Write-Samples-Written"), resp.Header, string(answer)}
}

func samples(series ...remotewrite.Series) []byte {
	return remotewritetest.Body(remotewrite.Request{Series: series})
}

func TestRemoteWrite(t *testing.T) {
	store, meter := &fakeStore{}, &fakeMeter{}
	types := &fakeTypes{kinds: map[string]remotewrite.Kind{"http_requests_total": remotewrite.Counter, "x_count": remotewrite.Waiting}}
	srv := start(t, serverOptions{meter: meter, remoteWrite: &receive.RemoteWrite{Types: types, Store: store}})
	now := time.Now().UnixMilli()

	got := remoteWrite(t, srv, testKey, samples(
		remotewritetest.Series("http_requests_total", now, 41, "job", "api"),
		remotewritetest.Series("up", now, 1, "job", "api"),
		remotewritetest.Series("up", now, math.Float64frombits(0x7ff0000000000002), "job", "gone"),
		remotewritetest.Series("x_bucket", now, 5, "le", "1", "job", "api"),
		remotewritetest.Series("x_count", now, 7, "job", "api"),
	))
	// Prometheus logs an error if a 2xx says fewer than it sent.
	if got.status != http.StatusNoContent || got.samples != "5" || got.body != "" {
		t.Errorf("the answer is %+v, want 204 and 5 samples", got)
	}
	if want := []string{"http_requests_total", "up", "x_count"}; !slices.Equal(types.asked, want) {
		t.Errorf("asked for the types of %v, want %v", types.asked, want)
	}
	if len(store.stored) != 1 || store.stored[0].DataPointCount() != 3 || store.workspace != workspaceID {
		t.Fatalf("the store has not been given the 3 points of %s", workspaceID)
	}
	// The one that waits for its type is not counted: it may never be stored.
	if calls := meter.acceptedMetricsCalls(); len(calls) != 1 || calls[0].points != 2 || calls[0].keyID != keyID {
		t.Errorf("accepted = %+v, want 2 points", calls)
	}
	if len(meter.dropped) != 0 {
		t.Errorf("dropped = %+v, want nothing", meter.dropped)
	}
}

func TestRemoteWriteTypes(t *testing.T) {
	store, types := &fakeStore{}, &fakeTypes{}
	srv := start(t, serverOptions{remoteWrite: &receive.RemoteWrite{Types: types, Store: store}})
	got := remoteWrite(t, srv, testKey, remotewritetest.Body(remotewrite.Request{Types: map[string]string{"up": "gauge"}}))
	if got.status != http.StatusNoContent || types.learned["up"] != "gauge" {
		t.Errorf("the answer is %+v and learned was %v", got, types.learned)
	}
	if types.asked != nil || store.stored != nil {
		t.Error("a request without samples asked for types or reached the store")
	}
}

// Some refused: the others are stored, and the body says why. Never a 429 for the
// series cap, which Prometheus treats like the 400 but is told to a person as load.
func TestRemoteWriteRefusedSamples(t *testing.T) {
	store, meter := &fakeStore{}, &fakeMeter{}
	store.rejected = mapping.Rejected{SeriesCap: 25_000, NewSeries: mapping.RejectedRecords{Count: 2, First: "up"}, Unsupported: mapping.RejectedRecords{Count: 1, First: "rpc"}}
	srv := start(t, serverOptions{meter: meter, remoteWrite: &receive.RemoteWrite{Types: &fakeTypes{}, Store: store}})
	now := time.Now().UnixMilli()
	native := remotewritetest.Series("rpc", now, 1)
	native.Samples, native.Histograms = nil, []int64{now}

	got := remoteWrite(t, srv, testKey, samples(remotewritetest.Series("a", now, 1), remotewritetest.Series("b", now, 1), remotewritetest.Series("c", now, 1), native))
	if got.status != http.StatusBadRequest || got.samples != "1" || !strings.Contains(got.body, "limit of 25,000 active series") {
		t.Errorf("the answer is %+v, want 400, 1 sample and the reason", got)
	}
	if len(store.stored) != 1 {
		t.Error("the other samples did not reach the store")
	}
	if n := meter.droppedRecords(t, metering.DropCardinality); n != 2 {
		t.Errorf("%d dropped at the cap, want 2", n)
	}
	if whys := meter.refusalSentences(); len(whys) != 1 || !strings.Contains(whys[0], "limit of 25,000 active series") {
		t.Errorf("the key's owner is told %q, want the reason once", whys)
	}
}

func TestRemoteWriteUnreadable(t *testing.T) {
	now := time.Now().UnixMilli()
	good := samples(remotewritetest.Series("up", now, 1))
	for _, tc := range []struct {
		name    string
		body    []byte
		headers []string
		status  int
		says    string
	}{
		{"version 2.0", good, []string{"Content-Type", "application/x-protobuf;proto=io.prometheus.write.v2.Request", "X-Prometheus-Remote-Write-Version", "2.0.0"},
			http.StatusUnsupportedMediaType, "protobuf_message: prometheus.WriteRequest"},
		{"JSON", []byte("{}"), []string{"Content-Type", "application/json"}, http.StatusUnsupportedMediaType, "snappy"},
		{"gzip", good, []string{"Content-Encoding", "gzip"}, http.StatusUnsupportedMediaType, "snappy"},
		{"no snappy", []byte("up 1"), nil, http.StatusBadRequest, "malformed"},
		{"too large", bytes.Repeat([]byte("x"), 16<<20+1), nil, http.StatusRequestEntityTooLarge, "16MiB"},
		{"too large once unpacked", []byte{0xff, 0xff, 0xff, 0xff, 0x0f}, nil, http.StatusRequestEntityTooLarge, "once decompressed"},
	} {
		store, meter := &fakeStore{}, &fakeMeter{}
		srv := start(t, serverOptions{meter: meter, remoteWrite: &receive.RemoteWrite{Types: &fakeTypes{}, Store: store}})
		got := remoteWrite(t, srv, testKey, tc.body, tc.headers...)
		if got.status != tc.status || got.samples != "0" || !strings.Contains(got.body, tc.says) {
			t.Errorf("%s: the answer is %+v, want %d and %q", tc.name, got, tc.status, tc.says)
		}
		if len(store.stored) != 0 || len(meter.dropped) != 1 {
			t.Errorf("%s: %d exports stored and drops %+v, want none and 1", tc.name, len(store.stored), meter.dropped)
		}
		says := tc.says
		if says == "malformed" {
			says = "could not be read" // the sender alone gets what the decoder said
		}
		if whys := meter.refusalSentences(); len(whys) != 1 || !strings.Contains(whys[0], says) {
			t.Errorf("%s: the key's owner is told %q, want %q once", tc.name, whys, says)
		}
	}
	// The long name of version 1.0.
	srv := start(t, serverOptions{remoteWrite: &receive.RemoteWrite{Types: &fakeTypes{}, Store: &fakeStore{}}})
	if got := remoteWrite(t, srv, testKey, good, "Content-Type", "application/x-protobuf;proto=prometheus.WriteRequest"); got.status != http.StatusNoContent {
		t.Errorf("version 1.0 by its name: %+v, want 204", got)
	}
}

// Prometheus brings a request again after a 5xx, until it gets another answer.
func TestRemoteWriteRetries(t *testing.T) {
	body := samples(remotewritetest.Series("up", time.Now().UnixMilli(), 1))

	away, meter := errors.New("no Postgres"), &fakeMeter{}
	for what, opts := range map[string]receive.RemoteWrite{
		"types": {Types: &fakeTypes{err: away}, Store: &fakeStore{}},
		"store": {Types: &fakeTypes{}, Store: &fakeStore{err: away}},
	} {
		srv := start(t, serverOptions{meter: meter, remoteWrite: &opts})
		if got := remoteWrite(t, srv, testKey, body); got.status != http.StatusServiceUnavailable || got.samples != "0" || got.header.Get("Retry-After") == "" || strings.Contains(got.body, "Postgres") {
			t.Errorf("with the %s away the answer is %+v, want 503 with Retry-After", what, got)
		}
	}
	// It is counted when it is stored, and that is once.
	if len(meter.acceptedMetricsCalls()) != 0 || len(meter.dropped) != 0 {
		t.Errorf("accepted = %+v, dropped = %+v; want nothing", meter.acceptedMetricsCalls(), meter.dropped)
	}
	// The same bytes would panic again.
	srv := start(t, serverOptions{remoteWrite: &receive.RemoteWrite{Types: &fakeTypes{}, Store: &fakeStore{panics: true}}})
	if got := remoteWrite(t, srv, testKey, body); got.status != http.StatusBadRequest || got.samples != "0" {
		t.Errorf("after a panic the answer is %+v, want 400", got)
	}
	if got := remoteWrite(t, srv, "not-a-key", body); got.status != http.StatusUnauthorized {
		t.Errorf("without a key the answer is %+v, want 401", got)
	}
}

func TestRemoteWriteOff(t *testing.T) {
	srv := start(t, serverOptions{})
	got := remoteWrite(t, srv, testKey, samples(remotewritetest.Series("up", time.Now().UnixMilli(), 1)))
	if got.status != http.StatusNotFound || !strings.Contains(got.body, "/docs/guides/prometheus-exporters") {
		t.Errorf("the answer is %+v, want 404 and the guide", got)
	}
}
