package receive

import (
	"bytes"
	"compress/gzip"
	"crypto/hmac"
	"crypto/sha1" //nolint:gosec // the vendor's documented signature algorithm, not ours to choose
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/plog/plogotlp"

	"github.com/ZiGudist/obstack/services/ingest/internal/auth"
)

// The Vercel log-drain receiver (D101 builds it, D254 shapes it, S5 activates
// it). It is a route on this same mux rather than a listener of its own, and it
// hands its records to the same consumeLogs the OTLP path uses — which is what
// makes metering (D99), the per-key health rows (D100), quota degradation
// (D165) and the drop counters apply to drain traffic for free, instead of
// being re-implemented beside them.
//
// The wire contract was measured from the vendor's own reference on 2026-08-23
// and again on 2026-12-24 (vercel.com/docs/drains/reference/logs,
// /docs/drains/using-drains, /docs/drains/security), never from memory, and the
// fixtures beside this file are that reference's published payloads captured
// verbatim with their URL and retrieval date. Real wire captures replace them as an S5 activation
// done-check (D285) — until then no card claims this connector works (D101/
// D208: the hub stays "Coming soon").
//
// What the operator configures on Vercel's side: the endpoint URL, and a custom
// header `Authorization: Bearer <obstack ingest key>` — the same D98 key path
// every other export authenticates through, which is why no second credential
// concept exists here.

const (
	// vercelSignatureHeader carries an HMAC-SHA1 hex digest of the request body
	// when the drain has a signature secret set. SHA-1 is the vendor's choice,
	// documented in their verification example; it is a delivery-integrity
	// check layered on top of the bearer key, never the authentication itself.
	vercelSignatureHeader = "X-Vercel-Signature"

	// scopeVercel names the instrumentation scope the drain's records land
	// under, so a query can tell a drain-delivered line from an SDK-emitted one
	// without guessing from attributes.
	scopeVercel = "obstack.integrations.vercel"
)

// vercelLog is one entry of a drain delivery. Only the fields obstack maps are
// declared: the vendor's schema is wider, and a field this service does not use
// must not become a field it silently depends on.
type vercelLog struct {
	ID           string `json:"id"`
	DeploymentID string `json:"deploymentId"`
	Source       string `json:"source"`
	Host         string `json:"host"`
	Timestamp    int64  `json:"timestamp"`
	ProjectID    string `json:"projectId"`
	ProjectName  string `json:"projectName"`
	Level        string `json:"level"`
	Message      string `json:"message"`
	Path         string `json:"path"`
	StatusCode   *int   `json:"statusCode"`
	RequestID    string `json:"requestId"`
	Environment  string `json:"environment"`
	CustomEnv    string `json:"customEnvironment"`
	Branch       string `json:"branch"`
	Region       string `json:"executionRegion"`
	Type         string `json:"type"`
	Entrypoint   string `json:"entrypoint"`
	BuildID      string `json:"buildId"`
	InvocationID string `json:"invocationId"`

	// Proxy describes the request behind the entry. On a request line (static,
	// firewall, redirect) it is all there is: those carry no message.
	Proxy vercelProxy `json:"proxy"`

	// Trace context, when Vercel Tracing is on. These are MEASURED fields that
	// actually carry it (D254): they are read, and nothing else is inferred
	// into trace context. The dotted forms are the same values under the
	// vendor's alternative spelling and are read only as a fallback.
	TraceID    string `json:"traceId"`
	SpanID     string `json:"spanId"`
	TraceIDDot string `json:"trace.id"`
	SpanIDDot  string `json:"span.id"`
}

// vercelProxy leaves out what identifies the visitor (clientIp, userAgent,
// referer): a log line does not need it.
type vercelProxy struct {
	Method     string `json:"method"`
	Path       string `json:"path"`
	StatusCode *int   `json:"statusCode"`
	WAFAction  string `json:"wafAction"`
	WAFRuleID  string `json:"wafRuleId"`
}

// status is the code the request was answered with, or nil. Vercel sends -1 here
// for a revalidation in the background, which answered nobody. (The entry's own
// statusCode uses -1 for a function that crashed: that one is kept.)
func (p vercelProxy) status() *int {
	if p.StatusCode == nil || *p.StatusCode <= 0 {
		return nil
	}
	return p.StatusCode
}

// withoutQuery drops the query string, which can hold tokens and personal data.
func withoutQuery(path string) string {
	path, _, _ = strings.Cut(path, "?")
	return path
}

// line is the body of an entry that came without a message: "GET /a.png 404".
// Without it a failed static request would be a blank row.
func (p vercelProxy) line() string {
	parts := []string{p.Method, withoutQuery(p.Path)}
	if status := p.status(); status != nil {
		parts = append(parts, strconv.Itoa(*status))
	}
	if p.WAFAction != "" {
		parts = append(parts, "firewall:"+p.WAFAction)
	}
	return strings.TrimSpace(strings.Join(parts, " "))
}

// vercelHandler serves one drain delivery.
//
// It deliberately does not go through export(): that path negotiates OTLP's
// protobuf/JSON encodings and answers with OTLP Status messages, none of which
// this endpoint speaks (D291). What it shares is the part that matters — the
// same bearer resolution, and the same consume path.
func (s *Server) vercelHandler(w http.ResponseWriter, r *http.Request) {
	identity, err := s.cfg.Auth.Workspace(r.Header.Get("Authorization"))
	if errors.Is(err, auth.ErrUnavailable) {
		askToRetry(w)
		writeJSONError(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	if err != nil {
		w.Header().Set("WWW-Authenticate", "Bearer")
		writeJSONError(w, http.StatusUnauthorized, "missing or unknown API key")
		return
	}
	if slot, ok := r.Context().Value(workspaceKey{}).(*string); ok {
		*slot = identity.WorkspaceID
	}

	// The body is read RAW and capped before anything decompresses it: the
	// signature is computed over the bytes as received (D287), so gunzipping
	// first would verify a digest of something the sender never signed.
	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRequestBytes))
	if err != nil {
		s.countDrop(identity, dropDecode, 1)
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			writeJSONError(w, http.StatusRequestEntityTooLarge, "payload is over the 16MiB limit")
			return
		}
		writeJSONError(w, http.StatusBadRequest, "unreadable request body")
		return
	}

	if secret := s.cfg.VercelDrainSecret; secret != "" {
		if !validVercelSignature(raw, r.Header.Get(vercelSignatureHeader), secret) {
			// Counted like any other post-auth refusal (D26): this is telemetry
			// from a known workspace that we would not take.
			s.countDrop(identity, dropUnsupported, 1)
			writeJSONError(w, http.StatusUnauthorized, "signature did not match")
			return
		}
	}

	body, err := decompressBody(raw, r.Header.Get("Content-Encoding"))
	if err != nil {
		s.countDrop(identity, dropDecode, 1)
		writeJSONError(w, http.StatusBadRequest, "unreadable request body")
		return
	}

	entries, err := decodeVercelLogs(body)
	if err != nil {
		// One 4xx ends it (D6): a payload we cannot read will not become
		// readable on a retry of the same bytes.
		s.countDrop(identity, dropDecode, 1)
		writeJSONError(w, http.StatusBadRequest, "malformed drain payload")
		return
	}

	ld, skipped := vercelLogsToPdata(entries)
	if ld.LogRecordCount() > 0 {
		if err := s.consumeLogs(auth.ContextWithIdentity(r.Context(), identity),
			identity.WorkspaceID, plogotlp.NewExportRequestFromLogs(ld)); err != nil {
			httpStatus, _, message := s.refuseStore(w, identity, err)
			writeJSONError(w, httpStatus, message)
			return
		}
	}
	// An entry with no usable timestamp cannot be a row; it is a drop like any
	// other rather than a silent omission. Counted after the consume so that a
	// delivery the sender has to repeat is not counted twice.
	s.countDrop(identity, dropDecode, skipped)

	// 200 fast, and never a status that depends on ClickHouse: Vercel marks a
	// drain as errored after ~80% failures, and enqueue is what this endpoint
	// acknowledges (D23) exactly as the OTLP path does. In serverless mode there
	// is no queue to acknowledge, so the 503 above is the only honest answer to a
	// write that failed. The vendor says deliveries are retried, but not how
	// often or for which statuses.
	writeJSONOK(w)
}

// decompressBody undoes the gzip a sender may have applied, after the raw bytes
// have been capped and (for the drain) signature-checked. The decompressed
// stream is capped again for the reason readBody caps its own: a few hundred
// compressed KiB must not be allowed to expand into gigabytes of heap.
func decompressBody(raw []byte, contentEncoding string) ([]byte, error) {
	if !strings.EqualFold(strings.TrimSpace(contentEncoding), "gzip") {
		return raw, nil
	}
	gz, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	defer gz.Close()
	body, err := io.ReadAll(io.LimitReader(gz, maxRequestBytes+1))
	if err != nil {
		return nil, err
	}
	if len(body) > maxRequestBytes {
		return nil, errors.New("decompressed payload is over the 16MiB limit")
	}
	return body, nil
}

// validVercelSignature is the vendor's documented check, in constant time:
// HMAC-SHA1 of the raw body under the drain secret, hex-encoded.
func validVercelSignature(body []byte, header, secret string) bool {
	if header == "" {
		return false
	}
	mac := hmac.New(sha1.New, []byte(secret))
	mac.Write(body)
	want := hex.EncodeToString(mac.Sum(nil))
	return hmac.Equal([]byte(want), []byte(header))
}

// decodeVercelLogs takes both encodings the drain can be configured with: a JSON
// array, and NDJSON, since a newline between objects is whitespace to a JSON
// stream decoder. That also covers the unbracketed sequence the vendor's page
// showed as its JSON example until late 2026.
func decodeVercelLogs(body []byte) ([]vercelLog, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return nil, nil
	}

	if trimmed[0] == '[' {
		var entries []vercelLog
		if err := json.Unmarshal(trimmed, &entries); err != nil {
			return nil, err
		}
		return entries, nil
	}

	var entries []vercelLog
	dec := json.NewDecoder(bytes.NewReader(trimmed))
	for {
		var entry vercelLog
		if err := dec.Decode(&entry); err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return nil, err
		}
		entries = append(entries, entry)
	}
	return entries, nil
}

// vercelLogsToPdata maps entries to log records, reporting how many were
// unmappable. One resource for the batch would be wrong — a delivery can span
// deployments — so records group by the resource identity the entry carries.
func vercelLogsToPdata(entries []vercelLog) (plog.Logs, int) {
	ld := plog.NewLogs()
	skipped := 0

	// The resource identity is built from fields that identify a deployment,
	// never from the optional display name (D295): keying on `projectName`
	// would put two entries of the same deployment under two resources purely
	// because one of them omitted a label.
	type resourceKey struct{ project, deployment, environment, region string }
	scopes := map[resourceKey]plog.LogRecordSlice{}

	for _, entry := range entries {
		if entry.Timestamp <= 0 {
			// Without a time the row would partition into 1970 and never be
			// found — the same refusal internal/mapping makes for OTLP records
			// with no timestamp.
			skipped++
			continue
		}

		// A custom environment ("staging") is delivered beside the built-in one it
		// runs as ("preview"), and it is the name the team knows.
		environment := firstNonEmpty(entry.CustomEnv, entry.Environment)

		key := resourceKey{entry.ProjectID, entry.DeploymentID, environment, entry.Region}
		records, ok := scopes[key]
		if !ok {
			rl := ld.ResourceLogs().AppendEmpty()
			res := rl.Resource().Attributes()
			// service.name is what every obstack surface groups by, so it is
			// computed from a field that is on EVERY entry of a project: the
			// project id (D295). `projectName` is per-entry optional — absent
			// on the vendor's own lambda example, which is the main runtime
			// source — so grouping by it would split one project into two
			// services, one of them named and one of them not. The human name
			// rides along as an attribute for a surface to render; identity
			// does not depend on it. Stable and opaque beats friendly and
			// split.
			res.PutStr("service.name", firstNonEmpty(entry.ProjectID, "vercel"))
			putIfSet(res, "vercel.project.id", entry.ProjectID)
			putIfSet(res, "vercel.project.name", entry.ProjectName)
			putIfSet(res, "vercel.deployment.id", entry.DeploymentID)
			// The second is the older name of the first. It stays for anyone who
			// already filters on it.
			putIfSet(res, "deployment.environment.name", environment)
			putIfSet(res, "deployment.environment", environment)
			putIfSet(res, "cloud.region", entry.Region)

			sl := rl.ScopeLogs().AppendEmpty()
			sl.Scope().SetName(scopeVercel)
			records = sl.LogRecords()
			scopes[key] = records
		}

		record := records.AppendEmpty()
		// The vendor's timestamps are unix milliseconds.
		ts := time.UnixMilli(entry.Timestamp).UTC()
		record.SetTimestamp(pcommon.NewTimestampFromTime(ts))
		record.SetObservedTimestamp(pcommon.NewTimestampFromTime(ts))

		severityText, severityNumber := vercelSeverity(entry.Level)
		record.SetSeverityText(severityText)
		record.SetSeverityNumber(severityNumber)
		record.Body().SetStr(firstNonEmpty(entry.Message, entry.Proxy.line()))

		attrs := record.Attributes()
		putIfSet(attrs, "vercel.log.id", entry.ID)
		putIfSet(attrs, "vercel.source", entry.Source)
		putIfSet(attrs, "vercel.type", entry.Type)
		putIfSet(attrs, "vercel.entrypoint", entry.Entrypoint)
		putIfSet(attrs, "vercel.branch", entry.Branch)
		putIfSet(attrs, "vercel.region", entry.Region)
		putIfSet(attrs, "vercel.build.id", entry.BuildID)
		putIfSet(attrs, "vercel.waf.action", entry.Proxy.WAFAction)
		putIfSet(attrs, "vercel.waf.rule_id", entry.Proxy.WAFRuleID)
		putIfSet(attrs, "faas.invocation.id", entry.InvocationID)
		putIfSet(attrs, "http.request.id", entry.RequestID)
		putIfSet(attrs, "http.request.method", entry.Proxy.Method)
		putIfSet(attrs, "url.path", withoutQuery(firstNonEmpty(entry.Path, entry.Proxy.Path)))
		putIfSet(attrs, "server.address", entry.Host)
		status := entry.StatusCode
		if status == nil {
			status = entry.Proxy.status()
		}
		if status != nil {
			attrs.PutStr("http.response.status_code", strconv.Itoa(*status))
		}

		// Trace context only from the measured fields (D254). Anything that
		// does not parse as a real id is left empty: a log that joins nothing
		// is honest, a log joined to an invented trace is not.
		setTraceContext(record,
			firstNonEmpty(entry.TraceID, entry.TraceIDDot),
			firstNonEmpty(entry.SpanID, entry.SpanIDDot))
	}

	return ld, skipped
}

// vercelSeverity maps the vendor's four levels onto the OTel severity numbers.
// An unknown level keeps its text and takes UNSPECIFIED rather than being
// coerced into a level the sender never claimed.
func vercelSeverity(level string) (string, plog.SeverityNumber) {
	switch strings.ToLower(level) {
	case "info":
		return "INFO", plog.SeverityNumberInfo
	case "warning":
		return "WARN", plog.SeverityNumberWarn
	case "error":
		return "ERROR", plog.SeverityNumberError
	case "fatal":
		return "FATAL", plog.SeverityNumberFatal
	default:
		return level, plog.SeverityNumberUnspecified
	}
}

// setTraceContext fills the record's ids from hex strings, silently leaving
// them empty when they are not the ids they claim to be.
func setTraceContext(record plog.LogRecord, traceID, spanID string) {
	if raw, err := hex.DecodeString(traceID); err == nil && len(raw) == 16 {
		var id pcommon.TraceID
		copy(id[:], raw)
		record.SetTraceID(id)
	}
	if raw, err := hex.DecodeString(spanID); err == nil && len(raw) == 8 {
		var id pcommon.SpanID
		copy(id[:], raw)
		record.SetSpanID(id)
	}
}

func putIfSet(m pcommon.Map, key, value string) {
	if value != "" {
		m.PutStr(key, value)
	}
}

func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

// writeJSONOK and writeJSONError are the integration routes' answers. They are
// deliberately not writeSuccess/writeError: those speak google.rpc.Status in
// OTLP's encodings, which no drain sender reads.
func writeJSONOK(w http.ResponseWriter) {
	w.Header().Set("Content-Type", contentTypeJSON)
	w.WriteHeader(http.StatusOK)
	w.Write([]byte(`{"ok":true}`))
}

func writeJSONError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", contentTypeJSON)
	w.WriteHeader(status)
	body, err := json.Marshal(map[string]string{"error": message})
	if err != nil {
		body = nil
	}
	w.Write(body)
}
