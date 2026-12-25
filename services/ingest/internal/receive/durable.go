package receive

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"net/http"

	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/pmetric"
	"go.opentelemetry.io/collector/pdata/ptrace"
	"google.golang.org/grpc/codes"

	"github.com/ZiGudist/obstack/services/ingest/internal/auth"
	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/metering"
	"github.com/ZiGudist/obstack/services/ingest/internal/metrics"
)

// The serverless half of the consume path. It mirrors consumeTraces, consumeLogs
// and consumeMetrics with one difference that decides everything else: the write
// happens here and can fail. So nothing is counted unless it succeeds. A 503 asks
// the sender to send the same records again, and records counted on both tries
// would be billed twice.
//
// Who counts depends on the store. One that shares a database with the ledger
// writes the counts with the rows (CountsUsage); for the other they go into the
// Meter afterwards, for Settle to flush.

func (s *Server) storeTraces(ctx context.Context, identity auth.Identity, td ptrace.Traces) (rejected mapping.Rejected, err error) {
	shed := 0
	if s.overQuota(identity.WorkspaceID) {
		shed = s.sampleTraces(td)
	}
	spans := td.SpanCount()
	if spans == 0 {
		s.countDrop(identity, dropQuota, shed) // no rows for it to be stored with
		return rejected, nil
	}
	usage := usageOf(identity)
	usage.Spans, usage.DroppedQuota = int64(spans), int64(shed)
	rejected, err = s.cfg.Durable.StoreTraces(ctx, identity.WorkspaceID, td, usage)
	if err != nil {
		return rejected, err
	}
	s.countStoredDrop(s.cfg.Durable, identity, dropQuota, shed)
	s.countStoredDrop(s.cfg.Durable, identity, dropUnstorable, rejected.Unstorable())
	if accepted := spans - rejected.Total(); accepted > 0 {
		metrics.Accepted.WithLabelValues(identity.WorkspaceID, metrics.SignalTraces).Add(float64(accepted))
		if !s.cfg.Durable.CountsUsage() {
			s.meterAccepted(identity, int64(accepted), 0)
		}
	}
	s.recordStoredRefusal(identity, rejected.Message())
	return rejected, nil
}

func (s *Server) storeLogs(ctx context.Context, identity auth.Identity, ld plog.Logs, unread unreadEntries) (rejected mapping.Rejected, err error) {
	shed := 0
	if s.overQuota(identity.WorkspaceID) {
		shed = s.sampleLogs(ld)
	}
	records := ld.LogRecordCount()
	if records == 0 {
		s.countDrop(identity, dropQuota, shed)
		s.countDrop(identity, dropUnread, unread.count)
		s.recordRefusal(identity, unread.message())
		return rejected, nil
	}
	usage := usageOf(identity)
	usage.Logs, usage.DroppedQuota = int64(records), int64(shed)
	usage.DroppedDecode, usage.Refusal = int64(unread.count), unread.message()
	rejected, err = s.cfg.Durable.StoreLogs(ctx, identity.WorkspaceID, ld, usage)
	if err != nil {
		return rejected, err
	}
	s.countStoredDrop(s.cfg.Durable, identity, dropQuota, shed)
	s.countStoredDrop(s.cfg.Durable, identity, dropUnstorable, rejected.Unstorable())
	if accepted := records - rejected.Total(); accepted > 0 {
		metrics.Accepted.WithLabelValues(identity.WorkspaceID, metrics.SignalLogs).Add(float64(accepted))
		if !s.cfg.Durable.CountsUsage() {
			s.meterAccepted(identity, 0, int64(accepted))
		}
	}
	s.countStoredDrop(s.cfg.Durable, identity, dropUnread, unread.count)
	s.recordStoredRefusal(identity, refusalOf(unread, rejected))
	return rejected, nil
}

// storeMetrics counts points as accepted, which is fewer than there are when some are
// kept back (mapping.KeptBack).
func (s *Server) storeMetrics(ctx context.Context, store MetricStore, identity auth.Identity, md pmetric.Metrics, points int) (rejected mapping.Rejected, err error) {
	if md.DataPointCount() == 0 {
		return rejected, nil
	}
	usage := usageOf(identity)
	usage.Points = int64(points)
	rejected, err = store.StoreMetrics(ctx, identity.WorkspaceID, md, usage)
	if err != nil {
		return rejected, err
	}
	s.countStoredDrop(store, identity, dropCardinality, rejected.NewSeries.Count)
	s.countStoredDrop(store, identity, dropUnstorable, rejected.Unstorable())
	if accepted := points - rejected.Total(); accepted > 0 {
		metrics.Accepted.WithLabelValues(identity.WorkspaceID, metrics.SignalMetrics).Add(float64(accepted))
		if !store.CountsUsage() {
			s.meterAcceptedMetrics(identity, int64(accepted))
		}
	}
	s.recordStoredRefusal(identity, rejected.Message())
	return rejected, nil
}

func usageOf(identity auth.Identity) metering.Usage {
	return metering.Usage{WorkspaceID: identity.WorkspaceID, KeyID: identity.KeyID}
}

// countStoredDrop is countDrop for records lost from an export that was stored.
func (s *Server) countStoredDrop(store MetricStore, identity auth.Identity, reason dropReason, records int) {
	if !store.CountsUsage() {
		s.countDrop(identity, reason, records)
	} else if records > 0 {
		countDropMetric(identity, reason, records)
	}
}

// recordStoredRefusal is recordRefusal for an export that was stored. A store that counts
// usage has written the sentence with the rows, and the Meter would write it again. That
// does no harm, so a caller with a store of its own beside a queue needs no case here.
func (s *Server) recordStoredRefusal(identity auth.Identity, why string) {
	if s.cfg.Durable == nil || !s.cfg.Durable.CountsUsage() {
		s.recordRefusal(identity, why)
	}
}

const storeRetryMessage = "storage is not available; retry"

// refuseStore turns a failed write into an answer. A value ClickHouse can never
// hold is the client's 400, by the reasoning of D6: a retryable status would
// have the exporter re-send the same bytes until it gives up. Everything else is
// 503, which OTLP/HTTP lists as retryable. The reason is logged, not sent.
func (s *Server) refuseStore(w http.ResponseWriter, identity auth.Identity, err error) (httpStatus int, code codes.Code, message string) {
	if errors.Is(err, mapping.ErrUnstorable) {
		slog.Warn("export refused: unstorable record", "workspace", identity.WorkspaceID, "error", err)
		s.countDrop(identity, dropDecode.because("A request was refused: a record in it holds a value that cannot be stored."), 1)
		return http.StatusBadRequest, codes.InvalidArgument, mapping.ErrUnstorable.Error()
	}
	slog.Error("export not stored; asked the sender to retry", "workspace", identity.WorkspaceID, "error", err)
	askToRetry(w)
	return http.StatusServiceUnavailable, codes.Unavailable, storeRetryMessage
}

// askToRetry names a delay. A ClickHouse that was paused needs a while to wake,
// and exporters that find no Retry-After start again almost at once.
func askToRetry(w http.ResponseWriter) { w.Header().Set("Retry-After", "5") }

// settleFirst holds a response back until Settle has run. Without a Settle it is
// next itself, so the default mode has no extra step.
func (s *Server) settleFirst(next http.Handler) http.Handler {
	if s.cfg.Settle == nil {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		held := &heldResponse{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(held, r)
		s.cfg.Settle(r.Context())
		w.WriteHeader(held.status)
		w.Write(held.body.Bytes())
	})
}

// heldResponse buffers a status and body. Every answer on these routes is a
// short acknowledgement or a one-line reason, so there is nothing to stream.
type heldResponse struct {
	http.ResponseWriter
	status int
	body   bytes.Buffer
}

func (h *heldResponse) WriteHeader(status int)      { h.status = status }
func (h *heldResponse) Write(p []byte) (int, error) { return h.body.Write(p) }
