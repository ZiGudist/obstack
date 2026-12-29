package receive

import (
	"context"
	"log/slog"
	"runtime/debug"
	"time"

	"go.opentelemetry.io/collector/pdata/plog/plogotlp"
	"go.opentelemetry.io/collector/pdata/pmetric/pmetricotlp"
	"go.opentelemetry.io/collector/pdata/ptrace/ptraceotlp"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	// Registers the gzip compressor so exports from clients that compress —
	// which is most of them — are readable.
	grpcencoding "google.golang.org/grpc/encoding"
	_ "google.golang.org/grpc/encoding/gzip"
	"google.golang.org/grpc/keepalive"
	"google.golang.org/grpc/status"
	"google.golang.org/grpc/tap"

	"github.com/ZiGudist/obstack/services/ingest/internal/auth"
	"github.com/ZiGudist/obstack/services/ingest/internal/metrics"
)

func (s *Server) newGRPCServer(codec grpcencoding.CodecV2) *grpc.Server {
	srv := grpc.NewServer(
		grpc.MaxRecvMsgSize(maxRequestBytes),
		// The decoder runs ahead of every interceptor, so it needs its own guard.
		grpc.ForceServerCodecV2(codec),
		// And so does the key: an interceptor would check it once the message of
		// whoever sent it has been read and decoded.
		grpc.InTapHandle(s.authenticate),
		grpc.UnaryInterceptor(recoverPanic),
		// A client connects again by itself after either. The second also ends a
		// message that never comes to its end.
		grpc.KeepaliveParams(keepalive.ServerParameters{
			MaxConnectionIdle:     idleTimeout,
			MaxConnectionAge:      30 * time.Minute,
			MaxConnectionAgeGrace: time.Minute,
		}),
	)
	ptraceotlp.RegisterGRPCServer(srv, &traceService{srv: s})
	plogotlp.RegisterGRPCServer(srv, &logService{srv: s})
	pmetricotlp.RegisterGRPCServer(srv, &metricService{srv: s})
	return srv
}

// authenticate resolves the bearer key when a request's headers are there, so that
// nothing else is read from a sender without one. grpc-go calls it before the request
// has a goroutine of its own: a key that has to be looked up holds up what else comes
// over the same connection, for as long as the look-up takes.
func (s *Server) authenticate(ctx context.Context, info *tap.Info) (context.Context, error) {
	var authorization string
	if values := info.Header.Get("authorization"); len(values) > 0 {
		authorization = values[0]
	}
	identity, err := s.cfg.Auth.Workspace(authorization)
	if err != nil {
		return ctx, status.Error(codes.Unauthenticated, err.Error())
	}
	return auth.ContextWithIdentity(ctx, identity), nil
}

// recoverPanic turns a panicking handler into one counted drop and one terminal
// error instead of a dead process (D26). grpc-go would otherwise let the panic
// unwind through the serving goroutine and crash the service, taking every other
// workspace's telemetry with it. codes.Internal is outside the OTLP retryable
// set, so the exporter does not re-send the payload that caused it.
func recoverPanic(ctx context.Context, req any, _ *grpc.UnaryServerInfo, handler grpc.UnaryHandler) (resp any, err error) {
	defer func() {
		if p := recover(); p != nil {
			slog.Error("panic serving otlp export",
				"transport", "grpc", "panic", p, "stack", string(debug.Stack()))
			metrics.Dropped.WithLabelValues(auth.IdentityFromContext(ctx).WorkspaceID, metrics.ReasonPanic).Inc()
			resp, err = nil, status.Error(codes.Internal, "internal error handling export")
		}
	}()
	return handler(ctx, req)
}

// A payload that fails to decode — including one that makes the decoder itself
// panic, see recoverCodec — is rejected by grpc-go's codec before it reaches
// these handlers, with codes.Internal — outside the OTLP retryable set, so the
// D6 "one terminal error, never a retry loop" posture holds. The codec is not told
// whose payload it is, so there is no workspace to label a drop with: gRPC decode
// failures show up in the gRPC error, not in obstack_ingest_dropped_total.

type traceService struct {
	ptraceotlp.UnimplementedGRPCServer
	srv *Server
}

func (t *traceService) Export(ctx context.Context, req ptraceotlp.ExportRequest) (ptraceotlp.ExportResponse, error) {
	rejected, err := t.srv.consumeTraces(ctx, auth.IdentityFromContext(ctx).WorkspaceID, req)
	if err != nil {
		return ptraceotlp.NewExportResponse(), status.Error(codes.Unavailable, storeRetryMessage)
	}
	return tracesResponse(rejected), nil
}

type logService struct {
	plogotlp.UnimplementedGRPCServer
	srv *Server
}

func (l *logService) Export(ctx context.Context, req plogotlp.ExportRequest) (plogotlp.ExportResponse, error) {
	rejected, err := l.srv.consumeLogs(ctx, auth.IdentityFromContext(ctx).WorkspaceID, req)
	if err != nil {
		return plogotlp.NewExportResponse(), status.Error(codes.Unavailable, storeRetryMessage)
	}
	return logsResponse(rejected), nil
}

type metricService struct {
	pmetricotlp.UnimplementedGRPCServer
	srv *Server
}

func (m *metricService) Export(ctx context.Context, req pmetricotlp.ExportRequest) (pmetricotlp.ExportResponse, error) {
	rejected, err := m.srv.consumeMetrics(ctx, auth.IdentityFromContext(ctx).WorkspaceID, req)
	if err != nil {
		return pmetricotlp.NewExportResponse(), status.Error(codes.Unavailable, storeRetryMessage)
	}
	return metricsResponse(rejected), nil
}
