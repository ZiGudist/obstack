package receive

import (
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"regexp"
	"runtime/debug"
	"slices"
	"strings"

	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog"

	"github.com/ZiGudist/obstack/services/ingest/internal/auth"
	"github.com/ZiGudist/obstack/services/ingest/internal/lokipush"
	"github.com/ZiGudist/obstack/services/ingest/internal/metrics"
	"github.com/ZiGudist/obstack/services/ingest/internal/snappyproto"
)

// LokiPushPath is where agents send logs to Grafana Loki. It is the path that a Loki
// server has for the same thing, and some agents cannot be told another.
const LokiPushPath = "/loki/api/v1/push"

const (
	lokiPushOff = "This obstack does not take pushes from Loki's agents. Send logs with the OpenTelemetry Collector instead: " +
		"https://obstack.dev/docs/guides/docker-logs for containers, https://obstack.dev/docs/guides/linux-server for a server"
	lokiPanic = "internal error handling this push; its lines are lost"
)

var errLokiEncoding = errors.New("a push has to be protobuf as a snappy block, or JSON, plain or with gzip")

// lokiPushHandler takes a push from an agent that sends logs to Loki.
//
// What each of them does with an answer: Alloy, Promtail, Docker's driver and Vector send
// a push again after a 5xx and a 429, and drop it after any other status that is not a
// success. Fluent Bit drops it after a 400, and sends it again after everything else. So
// a 5xx means that the store or the accounts are away. Whatever would be the same the
// next time is a 400, also a body that is too large. A 400 can mean that some lines were
// refused and the others are stored: the body says why, and the agents write it into
// their log.
func (s *Server) lokiPushHandler(w http.ResponseWriter, r *http.Request) {
	if s.cfg.LokiPush == nil {
		http.Error(w, lokiPushOff, http.StatusNotFound)
		return
	}
	// The driver has no other way to send a key than in its URL, which makes it the
	// password of Basic authentication. The user can be anything.
	authorization := r.Header.Get("Authorization")
	if _, password, ok := r.BasicAuth(); ok {
		authorization = "Bearer " + password
	}
	identity, err := s.cfg.Auth.Workspace(authorization)
	if errors.Is(err, auth.ErrUnavailable) {
		askToRetry(w)
		http.Error(w, err.Error(), http.StatusServiceUnavailable)
		return
	}
	if err != nil {
		w.Header().Set("WWW-Authenticate", "Bearer")
		http.Error(w, err.Error(), http.StatusUnauthorized)
		return
	}
	if slot, ok := r.Context().Value(workspaceKey{}).(*string); ok {
		*slot = identity.WorkspaceID
	}
	// recoverPanics answers 500, and every agent would bring the same bytes again.
	defer func() {
		p := recover()
		if p == nil {
			return
		}
		if p == http.ErrAbortHandler {
			panic(p)
		}
		slog.Error("panic serving export", "path", r.URL.Path, "panic", p, "stack", string(debug.Stack()))
		metrics.Dropped.WithLabelValues(identity.WorkspaceID, metrics.ReasonPanic).Inc()
		http.Error(w, lokiPanic, http.StatusBadRequest)
	}()

	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRequestBytes))
	var push lokipush.Request
	if err == nil {
		push, err = decodeLokiPush(r.Header, body)
	}
	if err != nil {
		message, reason := "malformed push: "+err.Error(), dropBody(err)
		if large, ok := tooLarge(err); ok {
			message = large
		} else if errors.Is(err, errLokiEncoding) {
			reason = dropUnsupported.because("A request was refused: " + err.Error() + ".")
		}
		s.countDrop(identity, reason, 1)
		http.Error(w, message, http.StatusBadRequest)
		return
	}

	ctx := auth.ContextWithIdentity(r.Context(), identity)
	unread := unreadEntries{count: push.Unread.Lines, why: push.Unread.Why}
	rejected, err := s.storeLogs(ctx, s.cfg.LokiPush, identity, lokiToPdata(push.Streams), unread)
	if err != nil {
		status, _, message := s.refuseStore(w, identity, err)
		http.Error(w, message, status)
		return
	}
	if message := refusalOf(unread, rejected); message != "" {
		http.Error(w, message, http.StatusBadRequest)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// decodeLokiPush reads the body as what its headers say it is. Like Loki, it takes
// everything that is not called JSON for protobuf: Promtail and Docker's driver do not
// say that theirs is a snappy block.
func decodeLokiPush(h http.Header, body []byte) (lokipush.Request, error) {
	mediaType, _, _ := mime.ParseMediaType(h.Get("Content-Type"))
	encoding := h.Get("Content-Encoding")
	isJSON := mediaType == contentTypeJSON
	switch {
	case isJSON && (encoding == "" || encoding == "gzip"):
		body, err := decompressBody(body, encoding)
		if err != nil {
			return lokipush.Request{}, err
		}
		return lokipush.DecodeJSON(body)
	case !isJSON && (encoding == "" || encoding == "snappy"):
		push, err := lokipush.Decode(body, maxRequestBytes)
		if errors.Is(err, snappyproto.ErrTooLarge) {
			err = errInflatedTooLarge
		}
		return push, err
	}
	return lokipush.Request{}, errLokiEncoding
}

// lokiServiceLabels is where the service comes from, first to last. After the first it is
// Loki's own list, in its order (discover_service_name in pkg/validation/limits.go), so
// that a stream has the name here that it had there.
var lokiServiceLabels = []string{
	"service_name",
	"service", "app", "application", "app_name", "name", "app_kubernetes_io_name",
	"container", "container_name", "k8s_container_name", "component", "workload", "job", "k8s_job_name",
}

// lokiUnknownService is what Loki, and OpenTelemetry's SDKs, call a sender without a name.
const lokiUnknownService = "unknown_service"

// The labels that obstack's pages look for by the name that OpenTelemetry gives them. A
// label cannot have a dot in its name. The second list goes for streams with a pod
// label: those names are the ones that Grafana's guides for Kubernetes use.
var (
	lokiResourceNames = map[string]string{
		"host":                        "host.name",
		"hostname":                    "host.name",
		"host_name":                   "host.name",
		"deployment_environment":      "deployment.environment",
		"deployment_environment_name": "deployment.environment.name",
		"k8s_namespace_name":          "k8s.namespace.name",
		"k8s_pod_name":                "k8s.pod.name",
		"k8s_container_name":          "k8s.container.name",
		"k8s_node_name":               "k8s.node.name",
		// Fluent Bit makes these of $kubernetes['pod_name'].
		"kubernetes_namespace_name": "k8s.namespace.name",
		"kubernetes_pod_name":       "k8s.pod.name",
		"kubernetes_container_name": "k8s.container.name",
		"kubernetes_host":           "k8s.node.name",
	}
	lokiPodNames = map[string]string{
		"namespace": "k8s.namespace.name",
		"pod":       "k8s.pod.name",
		"container": "k8s.container.name",
		"node_name": "k8s.node.name",
	}
)

// lokiToPdata maps streams to log records: the labels are the resource, a line's
// structured metadata its attributes.
func lokiToPdata(streams []lokipush.Stream) plog.Logs {
	ld := plog.NewLogs()
	for _, stream := range streams {
		rl := ld.ResourceLogs().AppendEmpty()
		res := rl.Resource().Attributes()
		for _, l := range stream.Labels {
			putIfSet(res, l.Name, l.Value)
		}
		streamLevel := takeLevel(res)
		nameLokiResource(res)
		records := rl.ScopeLogs().AppendEmpty().LogRecords()
		records.EnsureCapacity(len(stream.Entries))
		for _, entry := range stream.Entries {
			record := records.AppendEmpty()
			record.SetTimestamp(pcommon.Timestamp(entry.At))
			record.Body().SetStr(entry.Line)
			attrs := record.Attributes()
			for _, l := range entry.Metadata {
				putIfSet(attrs, l.Name, l.Value)
			}
			takeTraceContext(record, attrs)
			level := firstNonEmpty(takeLevel(attrs), streamLevel)
			if level == "" {
				level = levelInLine(entry.Line)
			}
			record.SetSeverityText(level)
			record.SetSeverityNumber(severityOf[strings.ToLower(level)])
		}
	}
	return ld
}

func nameLokiResource(res pcommon.Map) {
	service := lokiUnknownService
	for _, name := range lokiServiceLabels {
		if v, ok := res.Get(name); ok {
			service = v.Str()
			break
		}
	}
	rename := func(names map[string]string) {
		for label, name := range names {
			if v, ok := res.Get(label); ok {
				res.PutStr(name, v.Str())
			}
		}
	}
	rename(lokiResourceNames)
	if _, ok := res.Get("pod"); ok {
		rename(lokiPodNames)
	}
	res.Remove("service_name")
	res.PutStr("service.name", service)
}

// plainName is an attribute's name without what the agents write differently:
// trace_id, traceID, trace.id.
var plainName = strings.NewReplacer("_", "", "-", "", ".", "")

// takeTraceContext moves the ids that are among a line's metadata to the record. One that
// is no such id stays an attribute.
func takeTraceContext(record plog.LogRecord, attrs pcommon.Map) {
	attrs.RemoveIf(func(name string, value pcommon.Value) bool {
		switch strings.ToLower(plainName.Replace(name)) {
		case "traceid":
			setTraceContext(record, value.Str(), "")
			return !record.TraceID().IsEmpty()
		case "spanid":
			setTraceContext(record, "", value.Str())
			return !record.SpanID().IsEmpty()
		}
		return false
	})
}

// takeLevel takes the level out of a stream's labels or a line's metadata, where it has
// one. detected_level is what Loki adds when it finds one itself.
func takeLevel(attrs pcommon.Map) string {
	for _, name := range []string{"level", "detected_level", "severity", "severity_text", "lvl"} {
		if v, ok := attrs.Get(name); ok {
			level := v.Str()
			attrs.Remove(name)
			return level
		}
	}
	return ""
}

// severityOf has the words for a level that the agents send, in lower case. Any other is
// kept as it is, without a number.
var severityOf = map[string]plog.SeverityNumber{
	"trace":    plog.SeverityNumberTrace,
	"debug":    plog.SeverityNumberDebug,
	"info":     plog.SeverityNumberInfo,
	"notice":   plog.SeverityNumberInfo,
	"warn":     plog.SeverityNumberWarn,
	"warning":  plog.SeverityNumberWarn,
	"err":      plog.SeverityNumberError,
	"error":    plog.SeverityNumberError,
	"fatal":    plog.SeverityNumberFatal,
	"critical": plog.SeverityNumberFatal,
	"panic":    plog.SeverityNumberFatal,
	// The journal's names, as PRIORITY of a systemd unit's line.
	"crit":  plog.SeverityNumberFatal,
	"alert": plog.SeverityNumberFatal,
	"emerg": plog.SeverityNumberFatal,
}

// levelRules find the level where the line states one: `level=error`, "level":"error", or a
// word in capitals such as ERROR. They are the rules of
// deploy/collector/connectors/docker-logs.yaml, so that a container's lines have the same
// level whichever way they come. A rule is tried where one of its words is in the line,
// because the expression costs thirty times as much as the search for a word.
var levelRules = []struct {
	words []string
	fold  bool // in capitals too
	rule  *regexp.Regexp
}{
	{[]string{"level", "severity", "lvl"}, true,
		regexp.MustCompile(`(?i)\b(?:level|severity|lvl)\W{1,4}(trace|debug|info|notice|warn|warning|err|error|fatal|critical|panic)\b`)},
	{[]string{"TRACE", "DEBUG", "INFO", "NOTICE", "WARN", "ERROR", "FATAL", "CRITICAL", "PANIC"}, false,
		regexp.MustCompile(`(?:\b|\x1b\[[0-9;]*m)(TRACE|DEBUG|INFO|NOTICE|WARN|WARNING|ERROR|FATAL|CRITICAL|PANIC)\b`)},
}

func levelInLine(line string) string {
	for _, r := range levelRules {
		in := line
		if r.fold {
			in = strings.ToLower(line)
		}
		if !slices.ContainsFunc(r.words, func(word string) bool { return strings.Contains(in, word) }) {
			continue
		}
		if found := r.rule.FindStringSubmatch(line); found != nil {
			return found[1]
		}
	}
	return ""
}
