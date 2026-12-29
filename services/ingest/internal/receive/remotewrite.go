package receive

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"runtime/debug"
	"strconv"
	"strings"

	"github.com/ZiGudist/obstack/services/ingest/internal/auth"
	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/metrics"
	"github.com/ZiGudist/obstack/services/ingest/internal/remotewrite"
	"github.com/ZiGudist/obstack/services/ingest/internal/snappyproto"
)

// RemoteWritePath is where Prometheus sends to with `remote_write`. It is the path
// that a Prometheus server has for the same thing.
const RemoteWritePath = "/api/v1/write"

// RemoteWrite is what the route works with.
type RemoteWrite struct {
	Types MetricTypes
	// Store stores before the answer, also where the other exports are only queued
	// (Consumer): Prometheus keeps what was not stored and sends it again, if it is
	// told, and after an outage it sends as fast as it gets answers.
	Store MetricStore
}

// MetricTypes knows what each metric that arrives by remote write is.
// *remotewrite.Types is the one there is.
type MetricTypes interface {
	Learn(ctx context.Context, workspaceID string, types map[string]string) error
	Kinds(ctx context.Context, workspaceID string, names []string) (map[string]remotewrite.Kind, error)
}

const (
	remoteWriteOff = "This obstack does not take Prometheus remote write. " +
		"Send with the OpenTelemetry Collector instead: https://obstack.dev/docs/guides/prometheus-exporters"
	remoteWriteV2 = "obstack takes version 1.0 of remote write, and this request is 2.0. " +
		"Set protobuf_message: prometheus.WriteRequest under remote_write, or leave protobuf_message out."
	remoteWriteEncoding = "remote write has to be " + contentTypeProto + " with Content-Encoding: snappy"
	remoteWritePanic    = "internal error handling this request; its samples are lost"
)

// remoteWriteHandler takes a request of Prometheus' remote write 1.0.
//
// Prometheus sends a request again after a 5xx, for as long as that takes and with
// everything newer waiting behind it, and after nothing else. So a 5xx means that the
// store or the accounts are away, and never anything that would be the same the next
// time. A 400 means that some samples were refused: the others are stored, and the
// body says why, which Prometheus writes into its log. It never gets a 429, which it
// would take for the same as a 400.
func (s *Server) remoteWriteHandler(w http.ResponseWriter, r *http.Request) {
	if s.cfg.RemoteWrite == nil {
		http.Error(w, remoteWriteOff, http.StatusNotFound)
		return
	}
	// Prometheus counts what it sent beyond this number as failed, and logs an error if
	// the answer was a 2xx. Version 1.0 does not ask for the header.
	written := func(samples int) {
		w.Header().Set("X-Prometheus-Remote-Write-Samples-Written", strconv.Itoa(samples))
	}
	written(0)

	identity, err := s.cfg.Auth.Workspace(r.Header.Get("Authorization"))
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
	// recoverPanics answers 500, and Prometheus would bring the same bytes for ever.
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
		http.Error(w, remoteWritePanic, http.StatusBadRequest)
	}()

	if message := remoteWriteUnsupported(r.Header); message != "" {
		s.countDrop(identity, dropUnsupported.because("A request was refused: "+message), 1)
		http.Error(w, message, http.StatusUnsupportedMediaType)
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRequestBytes))
	if err != nil {
		s.countDrop(identity, dropBody(err), 1)
		if message, ok := tooLarge(err); ok {
			http.Error(w, message, http.StatusRequestEntityTooLarge)
			return
		}
		http.Error(w, "unreadable request body: "+err.Error(), http.StatusBadRequest)
		return
	}
	req, err := remotewrite.Decode(body, maxRequestBytes)
	if errors.Is(err, snappyproto.ErrTooLarge) {
		err = errInflatedTooLarge
	}
	if message, ok := tooLarge(err); ok {
		s.countDrop(identity, dropBody(err), 1)
		http.Error(w, message, http.StatusRequestEntityTooLarge)
		return
	}
	if err != nil {
		s.countDrop(identity, dropDecode, 1)
		http.Error(w, "malformed remote write request: "+err.Error(), http.StatusBadRequest)
		return
	}

	ctx := auth.ContextWithIdentity(r.Context(), identity)
	rejected, err := s.writeSamples(ctx, identity, req)
	if err != nil {
		status, _, message := s.refuseStore(w, identity, err)
		http.Error(w, message, status)
		return
	}
	// The native histograms are among the rejected, and have a header of their own.
	written(req.Samples() - rejected.Total() + rejected.Unsupported.Count)
	if rejected.Total() > 0 {
		http.Error(w, rejected.Message(), http.StatusBadRequest)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) writeSamples(ctx context.Context, identity auth.Identity, req remotewrite.Request) (rejected mapping.Rejected, err error) {
	if err := s.cfg.RemoteWrite.Types.Learn(ctx, identity.WorkspaceID, req.Types); err != nil {
		return rejected, err
	}
	names := req.Names()
	if len(names) == 0 {
		return rejected, nil
	}
	kinds, err := s.cfg.RemoteWrite.Types.Kinds(ctx, identity.WorkspaceID, names)
	if err != nil {
		return rejected, err
	}
	md, waiting := req.Metrics(kinds)
	return s.storeMetrics(ctx, s.cfg.RemoteWrite.Store, identity, md, md.DataPointCount()-waiting)
}

// remoteWriteUnsupported says why the request cannot be read, going by its headers.
func remoteWriteUnsupported(h http.Header) string {
	mediaType, params, err := mime.ParseMediaType(h.Get("Content-Type"))
	switch {
	case strings.HasPrefix(params["proto"], "io.prometheus.write.v2"):
		return remoteWriteV2
	case err != nil, mediaType != contentTypeProto, h.Get("Content-Encoding") != "snappy":
		return remoteWriteEncoding
	}
	return ""
}
