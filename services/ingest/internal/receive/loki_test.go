package receive_test

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/klauspost/compress/snappy"
	"go.opentelemetry.io/collector/pdata/plog"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/metering"
	"github.com/ZiGudist/obstack/services/ingest/internal/receive"
)

// logStore maps what it is given, as the real ones do.
type logStore struct {
	mu        sync.Mutex
	workspace string
	rows      []mapping.LogRow
	err       error
	panics    bool
}

func (s *logStore) StoreLogs(_ context.Context, workspaceID string, ld plog.Logs, _ metering.Usage) (rejected mapping.Rejected, err error) {
	if s.panics {
		panic("a line that breaks the mapping")
	}
	if s.err != nil {
		return rejected, s.err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	rows, rejected := mapping.LogRows(workspaceID, ld)
	s.workspace, s.rows = workspaceID, append(s.rows, rows...)
	return rejected, nil
}

func (s *logStore) CountsUsage() bool { return false }

func (m *fakeMeter) acceptedLogs() (n int) {
	for _, call := range m.acceptedCalls() {
		n += int(call.logs)
	}
	return n
}

type pushed struct {
	status int
	header http.Header
	body   string
}

// push sends JSON with the key as a bearer. headers replace its own, in pairs.
func push(t *testing.T, srv *receive.Server, body []byte, headers ...string) pushed {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, "http://"+srv.HTTPAddr()+receive.LokiPushPath, bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	for i, own := 0, append([]string{"Authorization", "Bearer " + testKey, "Content-Type", "application/json"}, headers...); i < len(own); i += 2 {
		req.Header.Set(own[i], own[i+1])
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	answer, _ := io.ReadAll(resp.Body)
	return pushed{resp.StatusCode, resp.Header, string(answer)}
}

// lines is a push of one stream. labels and metadata are JSON objects, and every line
// was written now.
func lines(labels, metadata string, text ...string) []byte {
	values := make([]string, len(text))
	for i, line := range text {
		text, _ := json.Marshal(line)
		values[i] = fmt.Sprintf(`["%d",%s,%s]`, time.Now().UnixNano(), text, metadata)
	}
	return []byte(fmt.Sprintf(`{"streams":[{"stream":%s,"values":[%s]}]}`, labels, strings.Join(values, ",")))
}

// The headers are those that each agent sends. Promtail and the driver do not say that
// theirs is a snappy block, and the driver has no other way for the key than Basic.
func TestLokiPushOfTheAgents(t *testing.T) {
	recorded := time.Unix(1798158813, 0)
	mapping.Now = func() time.Time { return recorded }
	t.Cleanup(func() { mapping.Now = time.Now })

	bearer := "Bearer " + testKey
	req, _ := http.NewRequest(http.MethodPost, "/", nil)
	req.SetBasicAuth("obstack", testKey)
	basic := req.Header.Get("Authorization")

	for _, tc := range []struct {
		file, contentType, encoding, authorization string
		lines, errors                              int
		host                                       string
		traced                                     bool
	}{
		{"alloy-1.23.snappy", "application/x-protobuf", "snappy", bearer, 108, 11, "f6a0875288a9", true},
		{"promtail-3.6.snappy", "application/x-protobuf", "", basic, 108, 11, "9819153f1ebd", true},
		{"docker-driver-3.7.snappy", "application/x-protobuf", "", basic, 107, 11, "74de53e568e2", false},
		{"vector-0.64.snappy", "application/x-protobuf", "snappy", bearer, 97, 10, "5a27299d75fe", true},
		{"fluent-bit-5.2.json.gz", "application/json", "gzip", bearer, 98, 10, "", true},
	} {
		body, err := os.ReadFile("../lokipush/testdata/" + tc.file)
		if err != nil {
			t.Fatal(err)
		}
		store, meter := &logStore{}, &fakeMeter{}
		srv := start(t, serverOptions{meter: meter, lokiPush: store})
		got := push(t, srv, body, "Authorization", tc.authorization, "Content-Type", tc.contentType,
			"Content-Encoding", tc.encoding, "X-Scope-OrgID", "another-tenant")
		if got.status != http.StatusNoContent || got.body != "" {
			t.Errorf("%s: the answer is %+v, want 204", tc.file, got)
		}
		errors, traced := 0, 0
		for _, row := range store.rows {
			if row.SeverityNumber == uint8(plog.SeverityNumberError) {
				errors++
			}
			if strings.HasSuffix(row.Body, "trace_id="+row.TraceID+` msg="request done"`) {
				traced++
			}
			if row.Service != "checkout" || row.ResourceAttributes["host.name"] != tc.host {
				t.Fatalf("%s: a line is of service %q on host %q", tc.file, row.Service, row.ResourceAttributes["host.name"])
			}
		}
		if len(store.rows) != tc.lines || errors != tc.errors || (traced == tc.lines) != tc.traced || store.workspace != workspaceID {
			t.Errorf("%s: %d lines, %d errors, %d with their trace, in %q; want %d, %d and all: %v",
				tc.file, len(store.rows), errors, traced, store.workspace, tc.lines, tc.errors, tc.traced)
		}
		if n := meter.acceptedLogs(); n != tc.lines {
			t.Errorf("%s: %d lines counted, want %d", tc.file, n, tc.lines)
		}
	}
}

func TestLokiPushNames(t *testing.T) {
	const id, span = "4bf92f3577b34da6a3ce929d0e0e4736", "00f067aa0ba902b7"
	for name, tc := range map[string]struct {
		labels, metadata, line string
		service, level         string
		severity               plog.SeverityNumber
		trace, span            string
		resource, attributes   map[string]string
	}{
		"service_name goes before Loki's list": {labels: `{"service_name":"shop","app":"web"}`,
			service: "shop", resource: map[string]string{"service.name": "shop", "app": "web"}},
		"Loki's list in its order": {labels: `{"job":"docker","container_name":"web-1"}`,
			service: "web-1", resource: map[string]string{"service.name": "web-1", "job": "docker", "container_name": "web-1"}},
		"no name": {labels: `{"env":"live"}`,
			service: "unknown_service", resource: map[string]string{"service.name": "unknown_service", "env": "live"}},
		"a pod": {labels: `{"namespace":"live","pod":"web-7f","container":"web","node_name":"n1"}`, service: "web",
			resource: map[string]string{"service.name": "web", "namespace": "live", "pod": "web-7f", "container": "web", "node_name": "n1",
				"k8s.namespace.name": "live", "k8s.pod.name": "web-7f", "k8s.container.name": "web", "k8s.node.name": "n1"}},
		"a pod, by Fluent Bit": {labels: `{"job":"fluent-bit","kubernetes_pod_name":"web-7f"}`, service: "fluent-bit",
			resource: map[string]string{"service.name": "fluent-bit", "job": "fluent-bit", "kubernetes_pod_name": "web-7f", "k8s.pod.name": "web-7f"}},
		"no pod": {labels: `{"namespace":"live","container":"web"}`, service: "web",
			resource: map[string]string{"service.name": "web", "namespace": "live", "container": "web"}},
		"level as a label": {labels: `{"app":"web","level":"warning"}`, line: "ERROR in the text",
			service: "web", level: "warning", severity: plog.SeverityNumberWarn, resource: map[string]string{"service.name": "web", "app": "web"}},
		"the line's own level first": {labels: `{"app":"web","level":"info"}`, metadata: `{"detected_level":"Critical"}`,
			service: "web", level: "Critical", severity: plog.SeverityNumberFatal, resource: map[string]string{"service.name": "web", "app": "web"}},
		"a level nobody knows": {labels: `{"app":"web"}`, metadata: `{"level":"30"}`,
			service: "web", level: "30", resource: map[string]string{"service.name": "web", "app": "web"}},
		"level in the line": {labels: `{"app":"web"}`, line: `{"msg":"x","level":"error"}`,
			service: "web", level: "error", severity: plog.SeverityNumberError, resource: map[string]string{"service.name": "web", "app": "web"}},
		"a word in capitals": {labels: `{"app":"web"}`, line: "2026-12-25 WARN disk is slow, no error yet",
			service: "web", level: "WARN", severity: plog.SeverityNumberWarn, resource: map[string]string{"service.name": "web", "app": "web"}},
		"a word right behind a color": {labels: `{"app":"web"}`, line: "\x1b[1;31mERROR\x1b[0m disk is full",
			service: "web", level: "ERROR", severity: plog.SeverityNumberError, resource: map[string]string{"service.name": "web", "app": "web"}},
		"no level": {labels: `{"app":"web"}`, line: "an error, says the text", service: "web", resource: map[string]string{"service.name": "web", "app": "web"}},
		"trace": {labels: `{"app":"web"}`, metadata: `{"trace_id":"` + id + `","span_id":"` + span + `","user":"7"}`,
			service: "web", trace: id, span: span, resource: map[string]string{"service.name": "web", "app": "web"}, attributes: map[string]string{"user": "7"}},
		"trace, as Grafana spells it": {labels: `{"app":"web"}`, metadata: `{"traceID":"` + id + `"}`,
			service: "web", trace: id, resource: map[string]string{"service.name": "web", "app": "web"}},
		"no such id": {labels: `{"app":"web"}`, metadata: `{"trace_id":"none"}`,
			service: "web", resource: map[string]string{"service.name": "web", "app": "web"}, attributes: map[string]string{"trace_id": "none"}},
	} {
		if tc.metadata == "" {
			tc.metadata = "{}"
		}
		store := &logStore{}
		srv := start(t, serverOptions{lokiPush: store})
		if got := push(t, srv, lines(tc.labels, tc.metadata, tc.line)); got.status != http.StatusNoContent || len(store.rows) != 1 {
			t.Errorf("%s: %+v and %d rows, want 204 and one", name, got, len(store.rows))
			continue
		}
		row := store.rows[0]
		if row.Service != tc.service || row.SeverityText != tc.level || row.SeverityNumber != uint8(tc.severity) {
			t.Errorf("%s: service %q, level %q (%d); want %q, %q (%d)", name, row.Service, row.SeverityText, row.SeverityNumber, tc.service, tc.level, tc.severity)
		}
		if row.TraceID != tc.trace || row.SpanID != tc.span || row.Body != tc.line {
			t.Errorf("%s: trace %q, span %q and body %q; want %q, %q, %q", name, row.TraceID, row.SpanID, row.Body, tc.trace, tc.span, tc.line)
		}
		if !maps.Equal(row.ResourceAttributes, tc.resource) || !maps.Equal(row.Attributes, tc.attributes) {
			t.Errorf("%s: resource %v and attributes %v, want %v and %v", name, row.ResourceAttributes, row.Attributes, tc.resource, tc.attributes)
		}
		if row.K8sPod != row.ResourceAttributes["k8s.pod.name"] {
			t.Errorf("%s: pod %q", name, row.K8sPod)
		}
	}
}

// Some lines refused: the others are stored, and the body and the owner of the key are
// told why. The agents do not send again after a 400.
func TestLokiPushRefusedLines(t *testing.T) {
	store, meter := &logStore{}, &fakeMeter{}
	srv := start(t, serverOptions{meter: meter, lokiPush: store})
	now := time.Now().UnixNano()
	got := push(t, srv, []byte(fmt.Sprintf(`{"streams":[
		{"stream":{"app":"web"},"values":[["%d","good"],["1766620800","in seconds"],["yesterday","no time"]]},
		{"stream":{"app":"api"},"values":[["%d","good too"]]}]}`, now, now)))
	if got.status != http.StatusBadRequest || strings.Count(got.body, "\n") != 1 ||
		!strings.Contains(got.body, "Log lines rejected. 1: a line has to be") || !strings.Contains(got.body, `Log records rejected. 1 (first service: "web"): older than`) {
		t.Errorf("the answer is %+v, want 400 and both reasons on one line", got)
	}
	if len(store.rows) != 2 || meter.acceptedLogs() != 2 {
		t.Errorf("%d lines stored and %d counted, want 2", len(store.rows), meter.acceptedLogs())
	}
	if whys := meter.refusalSentences(); len(whys) != 1 || whys[0] != strings.TrimSpace(got.body) {
		t.Errorf("the key's owner is told %q, want what the agent was told", whys)
	}
}

// Over the quota a tenth is kept, as of every other log, and a push of which nothing was
// kept is done: the agent must not bring it again.
func TestLokiPushOverQuota(t *testing.T) {
	text := make([]string, 40)
	for i := range text {
		text[i] = fmt.Sprintf("line %d", i)
	}
	draws := uint64(0)
	draw := func() uint64 { draws++; return draws }
	store, meter := &logStore{}, &fakeMeter{}
	srv := start(t, serverOptions{overQuota: true, rand: draw, meter: meter, lokiPush: store})
	if got := push(t, srv, lines(`{"app":"web"}`, "{}", text...)); got.status != http.StatusNoContent {
		t.Errorf("the answer is %+v, want 204", got)
	}
	if shed := meter.droppedRecords(t, metering.DropQuota); len(store.rows) != 4 || meter.acceptedLogs() != 4 || shed != 36 {
		t.Errorf("%d lines stored, %d counted, %d shed; want 4, 4 and 36", len(store.rows), meter.acceptedLogs(), shed)
	}
}

func TestLokiPushUnreadable(t *testing.T) {
	good := lines(`{"app":"web"}`, "{}", "x")
	zipped := func(body []byte) []byte {
		var out bytes.Buffer
		gz := gzip.NewWriter(&out)
		gz.Write(body)
		gz.Close()
		return out.Bytes()
	}
	protobuf := []string{"Content-Type", "application/x-protobuf"}
	for name, tc := range map[string]struct {
		body    []byte
		headers []string
		says    string
		told    string // to the owner of the key
	}{
		"not JSON":                    {[]byte("x"), nil, "malformed push", "could not be read"},
		"JSON without its type":       {good, []string{"Content-Type", "text/plain"}, "not a snappy block", "could not be read"},
		"another thing in JSON":       {[]byte(`{"resourceLogs":[]}`), nil, `there is no "streams" in it`, "could not be read"},
		"JSON as zstd":                {good, []string{"Content-Encoding", "zstd"}, "protobuf as a snappy block, or JSON", "protobuf as a snappy block, or JSON"},
		"protobuf as gzip":            {zipped(snappy.Encode(nil, nil)), append(protobuf, "Content-Encoding", "gzip"), "protobuf as a snappy block, or JSON", "protobuf as a snappy block, or JSON"},
		"no gzip":                     {good, []string{"Content-Encoding", "gzip"}, "malformed push", "could not be read"},
		"too large":                   {bytes.Repeat([]byte("x"), 16<<20+1), nil, "over the 16MiB limit", "over the 16MiB limit"},
		"too large once unpacked":     {zipped(bytes.Repeat([]byte(" "), 16<<20+1)), []string{"Content-Encoding", "gzip"}, "once decompressed", "once decompressed"},
		"too large as a snappy block": {[]byte{0xff, 0xff, 0xff, 0xff, 0x0f}, protobuf, "once decompressed", "once decompressed"},
		"labels that cannot be read":  {[]byte(`{"streams":[{"stream":"{}","values":[["1","x"]]}]}`), nil, "Log lines rejected. 1: a stream", "Log lines rejected. 1: a stream"},
	} {
		store, meter := &logStore{}, &fakeMeter{}
		srv := start(t, serverOptions{meter: meter, lokiPush: store})
		// 400 and nothing else: Fluent Bit sends again after a 413 and a 415.
		if got := push(t, srv, tc.body, tc.headers...); got.status != http.StatusBadRequest || !strings.Contains(got.body, tc.says) {
			t.Errorf("%s: the answer is %+v, want 400 and %q", name, got, tc.says)
		}
		if len(store.rows) != 0 || len(meter.dropped) != 1 {
			t.Errorf("%s: %d lines stored and drops %+v, want none and 1", name, len(store.rows), meter.dropped)
		}
		if whys := meter.refusalSentences(); len(whys) != 1 || !strings.Contains(whys[0], tc.told) {
			t.Errorf("%s: the key's owner is told %q, want %q once", name, whys, tc.told)
		}
	}
	// A push without lines is a push.
	store, meter := &logStore{}, &fakeMeter{}
	srv := start(t, serverOptions{meter: meter, lokiPush: store})
	if got := push(t, srv, []byte(`{"streams":[]}`)); got.status != http.StatusNoContent || len(meter.dropped) != 0 {
		t.Errorf("an empty push: %+v and drops %+v, want 204 and none", got, meter.dropped)
	}
}

func TestLokiPushRetries(t *testing.T) {
	body, meter := lines(`{"app":"web"}`, "{}", "x"), &fakeMeter{}
	srv := start(t, serverOptions{meter: meter, lokiPush: &logStore{err: errors.New("no ClickHouse")}})
	if got := push(t, srv, body); got.status != http.StatusServiceUnavailable || strings.Contains(got.body, "ClickHouse") {
		t.Errorf("with the store away the answer is %+v, want 503", got)
	}
	// It is counted when it is stored, and that is once.
	if meter.acceptedLogs() != 0 || len(meter.dropped) != 0 {
		t.Errorf("%d accepted, dropped = %+v; want nothing", meter.acceptedLogs(), meter.dropped)
	}
	// The same bytes would panic again.
	srv = start(t, serverOptions{lokiPush: &logStore{panics: true}})
	if got := push(t, srv, body); got.status != http.StatusBadRequest {
		t.Errorf("after a panic the answer is %+v, want 400", got)
	}
}

func TestLokiPushKeys(t *testing.T) {
	basic := func(user, password string) string {
		req, _ := http.NewRequest(http.MethodPost, "/", nil)
		req.SetBasicAuth(user, password)
		return req.Header.Get("Authorization")
	}
	srv := start(t, serverOptions{consumer: &recorder{}, lokiPush: &logStore{}})
	for authorization, want := range map[string]int{
		"Bearer " + testKey:      http.StatusNoContent,
		basic("", testKey):       http.StatusNoContent,
		basic("anyone", testKey): http.StatusNoContent,
		basic(testKey, ""):       http.StatusUnauthorized,
		basic("anyone", "x"):     http.StatusUnauthorized,
		"Basic " + testKey:       http.StatusUnauthorized,
		"Bearer x":               http.StatusUnauthorized,
		"":                       http.StatusUnauthorized,
	} {
		if got := push(t, srv, lines(`{"app":"web"}`, "{}", "x"), "Authorization", authorization); got.status != want {
			t.Errorf("Authorization: %s: %d, want %d", authorization, got.status, want)
		}
	}
	// Basic is for this route alone.
	req, _ := http.NewRequest(http.MethodPost, "http://"+srv.HTTPAddr()+"/v1/logs", strings.NewReader("{}"))
	req.Header.Set("Content-Type", "application/json")
	req.SetBasicAuth("anyone", testKey)
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusUnauthorized {
		t.Errorf("Basic on /v1/logs: %d, want 401", resp.StatusCode)
	}
}

func TestLokiPushOff(t *testing.T) {
	srv := start(t, serverOptions{})
	got := push(t, srv, lines(`{"app":"web"}`, "{}", "x"))
	if got.status != http.StatusNotFound || !strings.Contains(got.body, "/docs/guides/docker-logs") || !strings.Contains(got.body, "/docs/guides/linux-server") {
		t.Errorf("the answer is %+v, want 404 and the two guides", got)
	}
}
