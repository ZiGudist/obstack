package receive_test

import (
	"crypto/hmac"
	"crypto/sha1" //nolint:gosec // asserting the vendor's documented algorithm
	"encoding/hex"
	"encoding/json"
	"io"
	"math"
	"net/http"
	"os"
	"strings"
	"testing"

	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog"

	"github.com/ZiGudist/obstack/services/ingest/internal/metering"
)

// The drain fixtures are the vendor's published examples, captured verbatim —
// see testdata/vercel/PROVENANCE.md for what that does and does not prove
// (D285). Both encodings carry the same two entries: a build line with no trace
// context and a lambda line with it.
const vercelPath = "/v1/integrations/vercel"

func vercelFixture(t *testing.T, name string) []byte {
	t.Helper()
	body, err := os.ReadFile("testdata/vercel/" + name)
	if err != nil {
		t.Fatalf("read fixture %s: %v", name, err)
	}
	return body
}

// records flattens what the consumer received into the fields the mapping is
// about, in arrival order.
type drainRecord struct {
	body        string
	timestamp   pcommon.Timestamp
	severity    plog.SeverityNumber
	traceID     string
	spanID      string
	serviceName string
	attrs       map[string]string
	// resourceAttrs is the resource the record hangs off — where the drain's
	// project/deployment identity lives, separate from the per-record fields.
	resourceAttrs map[string]string
}

func drainRecords(t *testing.T, rec *recorder) []drainRecord {
	t.Helper()

	rec.mu.Lock()
	defer rec.mu.Unlock()

	var out []drainRecord
	for _, ld := range rec.logs {
		for i := range ld.ResourceLogs().Len() {
			rl := ld.ResourceLogs().At(i)
			service := ""
			if v, ok := rl.Resource().Attributes().Get("service.name"); ok {
				service = v.Str()
			}
			resourceAttrs := map[string]string{}
			for key, value := range rl.Resource().Attributes().All() {
				resourceAttrs[key] = value.AsString()
			}
			for j := range rl.ScopeLogs().Len() {
				records := rl.ScopeLogs().At(j).LogRecords()
				for k := range records.Len() {
					r := records.At(k)
					attrs := map[string]string{}
					for key, value := range r.Attributes().All() {
						attrs[key] = value.AsString()
					}
					traceID := ""
					if tid := r.TraceID(); !tid.IsEmpty() {
						traceID = hex.EncodeToString(tid[:])
					}
					spanID := ""
					if sid := r.SpanID(); !sid.IsEmpty() {
						spanID = hex.EncodeToString(sid[:])
					}
					out = append(out, drainRecord{
						body:          r.Body().AsString(),
						timestamp:     r.Timestamp(),
						severity:      r.SeverityNumber(),
						traceID:       traceID,
						spanID:        spanID,
						serviceName:   service,
						attrs:         attrs,
						resourceAttrs: resourceAttrs,
					})
				}
			}
		}
	}
	return out
}

func TestVercelDrainAcceptsBothEncodings(t *testing.T) {
	for _, tc := range []struct{ name, fixture string }{
		{"json", "logs.json"},
		{"ndjson", "logs.ndjson"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, rec := startServer(t)
			resp := post(t, srv, httpRequest{
				path:        vercelPath,
				contentType: contentTypeJSON,
				body:        vercelFixture(t, tc.fixture),
				bearer:      "Bearer " + testKey,
			})
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("status = %d, want 200", resp.StatusCode)
			}
			if got := drainRecords(t, rec); len(got) != 2 {
				t.Fatalf("consumed %d records, want the fixture's 2", len(got))
			}
			if got := rec.lastWorkspace(); got != workspaceID {
				t.Errorf("landed in workspace %q, want %q", got, workspaceID)
			}
		})
	}
}

// The correlation posture (D254): trace context comes from the measured fields
// and from nowhere else — the entry that carries none stays trace-less rather
// than being joined to something invented.
func TestVercelDrainExtractsOnlyMeasuredTraceContext(t *testing.T) {
	srv, rec := startServer(t)
	post(t, srv, httpRequest{
		path:        vercelPath,
		contentType: contentTypeJSON,
		body:        vercelFixture(t, "logs.ndjson"),
		bearer:      "Bearer " + testKey,
	})

	records := drainRecords(t, rec)
	if len(records) != 2 {
		t.Fatalf("consumed %d records, want 2", len(records))
	}

	var build, lambda drainRecord
	for _, r := range records {
		switch r.attrs["vercel.source"] {
		case "build":
			build = r
		case "lambda":
			lambda = r
		}
	}

	if build.traceID != "" || build.spanID != "" {
		t.Errorf("build line got trace context %q/%q, want none", build.traceID, build.spanID)
	}
	if lambda.traceID != "1b02cd14bb8642fd092bc23f54c7ffcd" {
		t.Errorf("lambda trace id = %q, want the payload's", lambda.traceID)
	}
	if lambda.spanID != "f24e8631bd11faa7" {
		t.Errorf("lambda span id = %q, want the payload's", lambda.spanID)
	}
	if lambda.attrs["http.response.status_code"] != "200" {
		t.Errorf("status code attribute = %q, want 200", lambda.attrs["http.response.status_code"])
	}
	if lambda.attrs["url.path"] != "/api/users" {
		t.Errorf("path attribute = %q", lambda.attrs["url.path"])
	}
	// D295: identity is the project id, which every entry of a project carries
	// — grouping by the optional `projectName` would file the same project's
	// build and lambda lines under two different services.
	const projectID = "gdufoJxB6b9b1fEqr1jUtFkyavUU"
	if build.serviceName != projectID || lambda.serviceName != projectID {
		t.Errorf("service.name = %q (build) / %q (lambda), want both at the project id %q",
			build.serviceName, lambda.serviceName, projectID)
	}
	// The human name is still carried, for a surface to render over the id —
	// on the entry that has one, and absent (not invented) on the one that
	// does not.
	if got := build.resourceAttrs["vercel.project.name"]; got != "my-app" {
		t.Errorf("vercel.project.name on the build line = %q, want the payload's", got)
	}
	if got, ok := lambda.resourceAttrs["vercel.project.name"]; ok {
		t.Errorf("vercel.project.name = %q on an entry that carried none", got)
	}
	if build.severity != plog.SeverityNumberInfo {
		t.Errorf("severity = %v, want INFO", build.severity)
	}
	if build.body != "Build completed successfully" {
		t.Errorf("body = %q", build.body)
	}
}

// Request lines (static, firewall, redirect) carry no message: everything they
// say is in `proxy`. The field names are the vendor's schema table.
func TestVercelDrainKeepsWhatARequestLineSays(t *testing.T) {
	srv, rec := startServer(t)
	resp := post(t, srv, httpRequest{
		path:        vercelPath,
		contentType: contentTypeJSON,
		body: []byte(`[
			{"id":"a","timestamp":1573817187330,"source":"static","level":"info","projectId":"p","environment":"production",
			 "proxy":{"timestamp":1573817187330,"method":"GET","host":"my-app.vercel.app","path":"/logo.png?token=abc","statusCode":404,"clientIp":"120.75.16.101","userAgent":["Mozilla/5.0"]}},
			{"id":"b","timestamp":1573817187330,"source":"firewall","level":"warning","projectId":"p","environment":"preview","customEnvironment":"staging","executionRegion":"fra1",
			 "proxy":{"timestamp":1573817187330,"method":"POST","host":"my-app.vercel.app","path":"/login","statusCode":403,"wafAction":"deny","wafRuleId":"rule_1"}},
			{"id":"c","timestamp":1573817187330,"source":"lambda","level":"info","message":"rebuilt","projectId":"p","environment":"production","path":"/list?token=abc",
			 "proxy":{"timestamp":1573817187330,"method":"GET","host":"my-app.vercel.app","path":"/list?token=abc","statusCode":-1}}]`),
		bearer: "Bearer " + testKey,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	records := drainRecords(t, rec)
	if len(records) != 3 {
		t.Fatalf("consumed %d records, want 3", len(records))
	}
	// Entries of one environment sit together, so the third comes second.
	static, revalidated, firewall := records[0], records[1], records[2]

	if static.body != "GET /logo.png 404" {
		t.Errorf("static body = %q, want the request it describes, without its query string", static.body)
	}
	for key, want := range map[string]string{
		"http.request.method": "GET", "url.path": "/logo.png", "http.response.status_code": "404",
	} {
		if got := static.attrs[key]; got != want {
			t.Errorf("static %s = %q, want %q", key, got, want)
		}
	}
	for key, value := range static.attrs {
		if strings.Contains(value, "120.75.16.101") || strings.Contains(value, "Mozilla") || strings.Contains(value, "abc") {
			t.Errorf("%s = %q stores something about the visitor", key, value)
		}
	}

	if got := revalidated.attrs["url.path"]; got != "/list" {
		t.Errorf("url.path = %q, want it without its query string", got)
	}
	if got, ok := revalidated.attrs["http.response.status_code"]; ok {
		t.Errorf("http.response.status_code = %q, but a background revalidation answered nobody", got)
	}

	if firewall.body != "POST /login 403 firewall:deny" {
		t.Errorf("firewall body = %q", firewall.body)
	}
	if got := firewall.attrs["vercel.waf.rule_id"]; got != "rule_1" {
		t.Errorf("vercel.waf.rule_id = %q, want the payload's", got)
	}
	for key, want := range map[string]string{"deployment.environment.name": "staging", "cloud.region": "fra1"} {
		if got := firewall.resourceAttrs[key]; got != want {
			t.Errorf("%s = %q, want %q", key, got, want)
		}
	}
}

// D291's "metering, health rows and drops ride free" made checkable: the route
// hands its records to the same consumeLogs the OTLP path uses, so the meter
// behind the per-key health rows (D99/D100) sees drain traffic attributed to
// the same workspace and key.
func TestVercelDrainMetersWhatItAccepts(t *testing.T) {
	srv, _, meter := startMetered(t, false, nil)

	body := append(vercelFixture(t, "logs.ndjson"), []byte("\n"+`{"id":"c","level":"info","message":"no time"}`)...)
	resp := post(t, srv, httpRequest{
		path:        vercelPath,
		contentType: contentTypeJSON,
		body:        body,
		bearer:      "Bearer " + testKey,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}

	accepted := meter.acceptedCalls()
	if len(accepted) != 1 {
		t.Fatalf("%d metering calls, want the delivery's one", len(accepted))
	}
	if accepted[0].workspaceID != workspaceID || accepted[0].keyID != keyID {
		t.Errorf("metered as (%q, %q), want (%q, %q)",
			accepted[0].workspaceID, accepted[0].keyID, workspaceID, keyID)
	}
	if accepted[0].logs != 3 || accepted[0].spans != 0 {
		t.Errorf("metered %d logs / %d spans, want 3/0", accepted[0].logs, accepted[0].spans)
	}
	if got := meter.droppedRecords(t, metering.DropDecode); got != 0 {
		t.Errorf("metered %d decode drops, want none: an entry with no time is kept", got)
	}
}

func TestVercelDrainAcceptsGzip(t *testing.T) {
	srv, rec := startServer(t)
	resp := post(t, srv, httpRequest{
		path:        vercelPath,
		contentType: contentTypeJSON,
		body:        vercelFixture(t, "logs.ndjson"),
		bearer:      "Bearer " + testKey,
		gzipped:     true,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	if got := drainRecords(t, rec); len(got) != 2 {
		t.Fatalf("consumed %d records through gzip, want 2", len(got))
	}
}

func TestVercelDrainRefusesWithoutKey(t *testing.T) {
	srv, rec := startServer(t)
	resp := post(t, srv, httpRequest{
		path:        vercelPath,
		contentType: contentTypeJSON,
		body:        vercelFixture(t, "logs.ndjson"),
	})
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("status = %d, want 401", resp.StatusCode)
	}
	if _, logs := rec.counts(); logs != 0 {
		t.Errorf("consumed %d unauthenticated payloads, want 0", logs)
	}
}

func TestVercelDrainRefusesMalformedPayload(t *testing.T) {
	srv, rec := startServer(t)
	resp := post(t, srv, httpRequest{
		path:        vercelPath,
		contentType: contentTypeJSON,
		body:        []byte(`{"id": "x", "timestamp":`),
		bearer:      "Bearer " + testKey,
	})
	// One 4xx ends it (D6) — a 5xx would have the sender retry the same
	// unreadable bytes until the drain is disabled.
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", resp.StatusCode)
	}
	if _, logs := rec.counts(); logs != 0 {
		t.Errorf("consumed %d malformed payloads, want 0", logs)
	}
}

// answered reads the JSON that the integration routes answer a delivery with.
func answered(t *testing.T, resp *http.Response) (refused int, message string) {
	t.Helper()
	var answer struct {
		OK      bool   `json:"ok"`
		Refused int    `json:"refused"`
		Message string `json:"message"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&answer); err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK || !answer.OK {
		t.Fatalf("answer = %d %+v, want 200 and ok", resp.StatusCode, answer)
	}
	return answer.Refused, answer.Message
}

// An entry of a wrong type is refused by itself, in both encodings. A delivery with no
// other entries is still a 200: Vercel says that it tries a failed delivery again and
// counts it against the drain, and these entries would be refused again every time.
func TestVercelDrainRefusesOnlyTheEntryOfAWrongType(t *testing.T) {
	const good = `{"id":"good","message":"m"}`
	for _, tc := range []struct {
		name, body string
		kept       int
		refused    int64
		why        string
	}{
		{"a field", `[{"id":"1","statusCode":"200"},` + good + `]`, 1, 1, `1 (first field: "statusCode")`},
		{"a field further in", `[` + good + `,{"id":"1","proxy":{"statusCode":"200"}}]`, 1, 1, `"proxy.statusCode"`},
		{"NDJSON", good + "\n" + `{"id":7}` + "\n" + good, 2, 1, `"id"`},
		{"no objects", `[null,"text",` + good + `]`, 1, 2, "2: the first is not a JSON object"},
		{"nothing else", `[{"id":"1","timestamp":"yesterday"},{"id":"2","timestamp":"today"}]`, 0, 2, `2 (first field: "timestamp")`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, rec, meter := startMetered(t, false, nil)
			refused, message := answered(t, post(t, srv, httpRequest{
				path: vercelPath, contentType: contentTypeJSON, body: []byte(tc.body), bearer: "Bearer " + testKey,
			}))
			if got := len(drainRecords(t, rec)); got != tc.kept {
				t.Errorf("consumed %d entries, want the %d good ones", got, tc.kept)
			}
			if got := meter.droppedRecords(t, metering.DropDecode); got != tc.refused || refused != int(tc.refused) {
				t.Errorf("counted %d and answered %d refused, want %d", got, refused, tc.refused)
			}
			whys := meter.refusalSentences()
			if len(whys) != 1 || whys[0] != message || !strings.Contains(message, tc.why) {
				t.Errorf("the owner reads %q and the answer is %q, want both once, with %s", whys, message, tc.why)
			}
			if strings.Contains(message, "yesterday") {
				t.Errorf("message = %q has a value of the entry in it", message)
			}
		})
	}
}

// An entry with no usable timestamp is handed on without one, for the mapping to
// store at the time it arrived.
func TestVercelDrainKeepsTimestamplessEntries(t *testing.T) {
	srv, rec := startServer(t)
	resp := post(t, srv, httpRequest{
		path:        vercelPath,
		contentType: contentTypeJSON,
		body: []byte(`{"id":"a","level":"info","message":"no time"}
{"id":"b","timestamp":1573817187330,"level":"error","message":"has time","projectName":"p"}
{"id":"c","timestamp":1573817187330000,"level":"error","message":"in microseconds","projectName":"p"}`),
		bearer: "Bearer " + testKey,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	bodies := map[string]pcommon.Timestamp{}
	for _, record := range drainRecords(t, rec) {
		bodies[record.body] = record.timestamp
	}
	if at, ok := bodies["no time"]; !ok || at != 0 {
		t.Errorf("the entry with no time: consumed %v at %v, want it with no timestamp", ok, at)
	}
	// No OTLP time is that late. Cut to 64 bits, it would have been one in 2155.
	if at, ok := bodies["in microseconds"]; !ok || at != math.MaxInt64 {
		t.Errorf("the entry in microseconds: consumed %v at %v, want the last time there is", ok, at)
	}
	if at, ok := bodies["has time"]; !ok || at.AsTime().UnixMilli() != 1573817187330 {
		t.Errorf("the entry with a time: consumed %v at %v, want its own timestamp", ok, at.AsTime())
	}
}

// D287: the signature check fires only when the secret is set, and a bad
// signature is refused even with a valid bearer key.
func TestVercelDrainVerifiesSignatureWhenConfigured(t *testing.T) {
	const secret = "obstack-test-drain-secret"
	body := vercelFixture(t, "logs.ndjson")
	mac := hmac.New(sha1.New, []byte(secret))
	mac.Write(body)
	good := hex.EncodeToString(mac.Sum(nil))

	for _, tc := range []struct {
		name      string
		signature string
		want      int
	}{
		{"valid signature", good, http.StatusOK},
		{"wrong signature", strings.Repeat("0", len(good)), http.StatusUnauthorized},
		{"missing signature", "", http.StatusUnauthorized},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, _ := startSigningDrain(t, secret)
			resp := post(t, srv, httpRequest{
				path:        vercelPath,
				contentType: contentTypeJSON,
				body:        body,
				bearer:      "Bearer " + testKey,
				headers:     map[string]string{"X-Vercel-Signature": tc.signature},
			})
			if resp.StatusCode != tc.want {
				t.Fatalf("status = %d, want %d", resp.StatusCode, tc.want)
			}
		})
	}
}

// The signature is computed over the bytes as received: a gzipped delivery is
// verified before it is decompressed (D287), which is the only reading under
// which a sender and this receiver agree.
func TestVercelDrainVerifiesSignatureOverRawBytes(t *testing.T) {
	const secret = "obstack-test-drain-secret"
	body := vercelFixture(t, "logs.ndjson")
	compressed := gzipBytes(t, body)
	mac := hmac.New(sha1.New, []byte(secret))
	mac.Write(compressed)
	overRaw := hex.EncodeToString(mac.Sum(nil))

	srv, rec := startSigningDrain(t, secret)
	resp := post(t, srv, httpRequest{
		path:          vercelPath,
		contentType:   contentTypeJSON,
		body:          compressed,
		bearer:        "Bearer " + testKey,
		preCompressed: true,
		headers:       map[string]string{"X-Vercel-Signature": overRaw},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200 for a signature over the raw bytes", resp.StatusCode)
	}
	if got := drainRecords(t, rec); len(got) != 2 {
		t.Fatalf("consumed %d records, want 2", len(got))
	}
}

// A panic on a drain delivery must answer in the dialect the sender reads. The
// OTLP routes reply with a protobuf/JSON google.rpc.Status; a drain sender
// handed those bytes would log them as garbage instead of a reason, so the
// integration routes keep their plain JSON all the way through the recovery.
func TestVercelDrainPanicAnswersInJSON(t *testing.T) {
	srv := startServerWith(t, panicker{})

	resp := post(t, srv, httpRequest{
		path:        vercelPath,
		contentType: contentTypeJSON,
		body:        vercelFixture(t, "logs.ndjson"),
		bearer:      "Bearer " + testKey,
	})
	if resp.StatusCode != http.StatusInternalServerError {
		t.Fatalf("status = %d, want 500", resp.StatusCode)
	}
	if got := resp.Header.Get("Content-Type"); got != contentTypeJSON {
		t.Errorf("Content-Type = %q, want %q", got, contentTypeJSON)
	}

	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	var answer map[string]string
	if err := json.Unmarshal(body, &answer); err != nil {
		t.Fatalf("body is not the JSON this route answers with (%q): %v", body, err)
	}
	if answer["error"] == "" {
		t.Errorf("answer = %v, want an error sentence", answer)
	}
}
