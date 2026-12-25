package main

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/klauspost/compress/snappy"
	"google.golang.org/protobuf/encoding/protowire"

	"github.com/ZiGudist/obstack/services/ingest/internal/config"
	"github.com/ZiGudist/obstack/services/ingest/internal/receive"
)

func startLokiPush(t *testing.T) *slsEnv {
	t.Helper()
	return startWith(t, func(cfg *config.Config) { cfg.LokiPush = true })
}

// lokiPush sends the streams with the key as Docker's driver does.
func (e *slsEnv) lokiPush(t *testing.T, streams string) (status int, body string) {
	t.Helper()
	return e.lokiPushBody(t, "application/json", []byte(`{"streams":[`+streams+`]}`))
}

func (e *slsEnv) lokiPushBody(t *testing.T, contentType string, push []byte) (status int, body string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPost, e.url+receive.LokiPushPath, bytes.NewReader(push))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", contentType)
	req.SetBasicAuth("obstack", e.token)
	resp := do(t, req)
	answer, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, string(answer)
}

// Of a push with lines that cannot be stored, the others are, once, and only they are
// billed. The owner of the key is told why.
func TestLokiPushStoresAndCounts(t *testing.T) {
	e := startLokiPush(t)
	now := time.Now().UnixNano()
	status, body := e.lokiPush(t, fmt.Sprintf(`
		{"stream":{"app":"web","namespace":"live","pod":"web-7f"},"values":[
			["%d","level=error disk is full",{"trace_id":"4bf92f3577b34da6a3ce929d0e0e4736","user":"7"}],["5","from 1970"],["%d","\u0000"]]},
		{"stream":{"app":"web"},"values":[["soon","no time"]]}`, now, now+1))
	if status != http.StatusBadRequest || !strings.Contains(body, "Log lines rejected. 1") || !strings.Contains(body, "1970-01-01") {
		t.Errorf("status %d, %q; want 400 and both reasons", status, body)
	}
	if n := e.rows(t, "logs"); n != 2 {
		t.Errorf("%d lines stored, want 2", n)
	}
	if _, logs, accepted := e.usage(t); logs != 2 || accepted != 2 {
		t.Errorf("ledger = %d logs, accepted = %d; want 2 and 2", logs, accepted)
	}
	_, why, decode, unsupported := e.lastRefusal(t)
	if why != strings.TrimSpace(body) || decode != 1 || unsupported != 1 {
		t.Errorf("the key says %q with %d unread and %d not storable, want what the agent was told, 1 and 1", why, decode, unsupported)
	}
	var service, pod, trace, user string
	var severity int32
	e.store.Read(t, `
		SELECT service, k8s_pod, trace_id, attributes['user'], toInt32(severity_number) FROM obstack.logs WHERE workspace_id = ? AND body LIKE '%disk%'`, `
		SELECT service, k8s_pod, trace_id, attributes->>'user', severity_number::int FROM telemetry.logs WHERE workspace_id = $1 AND body LIKE '%disk%'`,
		[]any{e.workspace}, &service, &pod, &trace, &user, &severity)
	if service != "web" || pod != "web-7f" || trace != "4bf92f3577b34da6a3ce929d0e0e4736" || user != "7" || severity != 17 {
		t.Errorf("stored as service %q, pod %q, trace %q, user %q, severity %d", service, pod, trace, user, severity)
	}
}

// A file in another encoding, or with a picture in it. An agent that got a 5xx for it
// would send it for ever, and no line after it.
func TestLokiPushStoresWhatIsNoText(t *testing.T) {
	e := startLokiPush(t)
	message := func(fields ...string) (msg string) {
		for i, field := range fields {
			msg = string(protowire.AppendString(protowire.AppendTag([]byte(msg), protowire.Number(i+1), protowire.BytesType), field))
		}
		return msg
	}
	at := string(protowire.AppendVarint(protowire.AppendTag(nil, 1, protowire.VarintType), uint64(time.Now().Unix())))
	const bad = "caf\xe9 \xff\x00"
	push := message(message(`{app="`+bad+`", env="live"}`, message(at, bad, message("user", bad))))
	if status, body := e.lokiPushBody(t, "application/x-protobuf", snappy.Encode(nil, []byte(push))); status != http.StatusNoContent {
		t.Fatalf("status %d, %q; want 204", status, body)
	}
	if n := e.rows(t, "logs"); n != 1 {
		t.Errorf("%d lines stored, want 1", n)
	}
}

// An agent sends again what it was not told is stored.
func TestLokiPushWithTheStoreAway(t *testing.T) {
	e := startLokiPush(t)
	line := func(text string) string {
		return fmt.Sprintf(`{"stream":{"app":"web"},"values":[["%d",%q]]}`, time.Now().UnixNano(), text)
	}
	if status, body := e.lokiPush(t, line("before")); status != http.StatusNoContent {
		t.Fatalf("status %d (%s), want 204", status, body)
	}
	e.gate.shut()
	if status, body := e.lokiPush(t, line("during")); status != http.StatusServiceUnavailable {
		t.Errorf("with the store away: status %d (%s), want 503", status, body)
	}
	e.gate.open()
	var status int
	for range 20 { // the pool finds its dead connections one by one
		if status, _ = e.lokiPush(t, line("during")); status == http.StatusNoContent {
			break
		}
		time.Sleep(250 * time.Millisecond)
	}
	if n := e.rows(t, "logs"); status != http.StatusNoContent || n != 2 {
		t.Errorf("once it is back: status %d and %d lines, want 204 and 2", status, n)
	}
	if _, logs, accepted := e.usage(t); logs != 2 || accepted != 2 {
		t.Errorf("ledger = %d logs, accepted = %d; want 2 and 2", logs, accepted)
	}
}

// Where every request is paid for, the route is shut until somebody opens it.
func TestLokiPushIsOffInServerlessMode(t *testing.T) {
	for _, value := range []string{"", "true"} {
		t.Setenv(config.EnvMode, config.ModeServerless)
		t.Setenv(config.EnvTelemetryStore, config.StorePostgres)
		t.Setenv(config.EnvLokiPush, value)
		cfg, err := config.Load()
		if err != nil {
			t.Fatal(err)
		}
		if cfg.LokiPush != (value == "true") {
			t.Errorf("%s=%q: on is %v", config.EnvLokiPush, value, cfg.LokiPush)
		}
	}
	e := startServerless(t)
	if status, body := e.lokiPush(t, ""); status != http.StatusNotFound || !strings.Contains(body, "OpenTelemetry Collector") {
		t.Errorf("status %d, %q; want 404 and what to use instead", status, body)
	}
}
