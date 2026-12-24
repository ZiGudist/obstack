package receive

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"go.opentelemetry.io/collector/pdata/plog"

	"github.com/ZiGudist/obstack/services/ingest/internal/auth"
)

// The CloudWatch Logs receiver (D101 builds it, D254 shapes it, S5 activates
// it). AWS delivers subscription-filter data to a destination in its own
// envelope — base64 of gzip of JSON, wrapped in `{"awslogs":{"data":…}}` — so
// the artifact in someone else's AWS account is a small forwarder that decodes
// that envelope and POSTs the JSON here (deploy/cloudwatch-forwarder). This
// route takes the DECODED form: the decode is trivial and belongs where the
// bytes already are, while the mapping belongs in Go where the tests are.
//
// The envelope was measured from the vendor's reference on 2026-08-23
// (docs.aws.amazon.com/AmazonCloudWatch/latest/logs/SubscriptionFilters.html,
// "Example 2: Subscription filters with AWS Lambda"), and the fixture beside
// this file is that page's published payload captured verbatim (D285).
//
// Correlation posture, stated because its absence is the fact (D254): the
// CloudWatch envelope carries NO trace context — not in the envelope, not in a
// log event. Records land trace-less and join as the nearby class (D37's
// window). Nothing is parsed out of message text to invent one.

// scopeCloudWatch names the instrumentation scope these records land under.
const scopeCloudWatch = "obstack.integrations.cloudwatch"

// cloudWatchPayload is the decoded subscription-filter envelope.
type cloudWatchPayload struct {
	Owner               string            `json:"owner"`
	LogGroup            string            `json:"logGroup"`
	LogStream           string            `json:"logStream"`
	SubscriptionFilters []string          `json:"subscriptionFilters"`
	MessageType         string            `json:"messageType"`
	LogEvents           []json.RawMessage `json:"logEvents"` // each a cloudWatchEvent
}

type cloudWatchEvent struct {
	ID        string `json:"id"`
	Timestamp int64  `json:"timestamp"`
	Message   string `json:"message"`
}

// messageTypeControl is AWS's reachability probe: a delivery carrying no log
// events, sent to check the destination answers. It is acknowledged and
// otherwise ignored — counting it as telemetry would put an event on a
// workspace's usage that nobody sent.
const messageTypeControl = "CONTROL_MESSAGE"

// cloudWatchHandler serves one forwarded delivery. Like the drain route it does
// not go through export() (D291) — it shares the bearer resolution and the
// consume path, which is what makes metering, health rows, quota and drop
// counting apply to it for free.
func (s *Server) cloudWatchHandler(w http.ResponseWriter, r *http.Request) {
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

	raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRequestBytes))
	if err != nil {
		s.countDrop(identity, dropBody(err), 1)
		if message, ok := tooLarge(err); ok {
			writeJSONError(w, http.StatusRequestEntityTooLarge, message)
			return
		}
		writeJSONError(w, http.StatusBadRequest, "unreadable request body")
		return
	}

	body, err := decompressBody(raw, r.Header.Get("Content-Encoding"))
	if err != nil {
		s.countDrop(identity, dropBody(err), 1)
		if message, ok := tooLarge(err); ok {
			writeJSONError(w, http.StatusRequestEntityTooLarge, message)
			return
		}
		writeJSONError(w, http.StatusBadRequest, "unreadable request body")
		return
	}

	var payload cloudWatchPayload
	if err := json.Unmarshal(body, &payload); err != nil {
		s.countDrop(identity, dropDecode, 1)
		writeJSONError(w, http.StatusBadRequest, "malformed cloudwatch payload")
		return
	}

	if strings.EqualFold(payload.MessageType, messageTypeControl) {
		// Reachability probe: answered, never metered.
		writeJSONOK(w)
		return
	}

	if payload.LogEvents == nil {
		// Some other JSON, such as AWS's envelope that nobody decoded. A 200 would say
		// that it was stored.
		s.countDrop(identity, dropDecode.because("A delivery was refused: it has no logEvents. This address takes the decoded JSON of a CloudWatch Logs subscription."), 1)
		writeJSONError(w, http.StatusBadRequest, "no logEvents; send the decoded JSON of a CloudWatch Logs subscription")
		return
	}

	// The forwarder throws on any non-2xx, which has Lambda run it again, so a 503
	// is retried.
	events, unread := readEntries[cloudWatchEvent](payload.LogEvents)
	s.deliver(w, r, identity, cloudWatchToPdata(payload, events), unread)
}

// cloudWatchToPdata maps one delivery to log records: one resource for the
// delivery, because a subscription-filter delivery is by construction one log
// group and one stream.
func cloudWatchToPdata(payload cloudWatchPayload, events []cloudWatchEvent) plog.Logs {
	ld := plog.NewLogs()

	rl := ld.ResourceLogs().AppendEmpty()
	res := rl.Resource().Attributes()
	// The log group is the closest thing AWS gives to a service identity; the
	// leading path segments of the conventional /aws/lambda/<name> shape are
	// dropped so the name reads as the service it is.
	res.PutStr("service.name", cloudWatchService(payload.LogGroup))
	// Deliberately NOT semconv's `aws.log.group.names`/`aws.log.stream.names`:
	// those are array-typed there, and putting a single string under an
	// array-typed name would claim a shape these values do not have. A
	// subscription delivery is one group and one stream, so they are stated as
	// the singular facts they are, under our own keys.
	putIfSet(res, "aws.cloudwatch.log_group", payload.LogGroup)
	putIfSet(res, "aws.cloudwatch.log_stream", payload.LogStream)
	putIfSet(res, "cloud.account.id", payload.Owner)
	res.PutStr("cloud.provider", "aws")

	sl := rl.ScopeLogs().AppendEmpty()
	sl.Scope().SetName(scopeCloudWatch)
	records := sl.LogRecords()

	for _, e := range events {
		record := records.AppendEmpty()
		setUnixMilli(record, e.Timestamp)
		// CloudWatch carries no level of its own — the message is whatever the
		// emitter wrote. Claiming a severity here would be inventing one.
		record.SetSeverityNumber(plog.SeverityNumberUnspecified)
		record.Body().SetStr(e.Message)
		putIfSet(record.Attributes(), "aws.cloudwatch.event.id", e.ID)
		// No trace context is set: the envelope carries none (D254).
	}

	return ld
}

// cloudWatchService turns a log group into a service name, its last path segment:
// /aws/lambda/checkout reads as "checkout". The full name is always in
// aws.cloudwatch.log_group.
func cloudWatchService(logGroup string) string {
	if logGroup == "" {
		return "cloudwatch"
	}
	parts := strings.Split(strings.Trim(logGroup, "/"), "/")
	return parts[len(parts)-1]
}
