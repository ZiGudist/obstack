package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/ZiGudist/obstack/services/ingest/internal/alerting"
	"github.com/ZiGudist/obstack/services/ingest/internal/auth"
	"github.com/ZiGudist/obstack/services/ingest/internal/changes"
	"github.com/ZiGudist/obstack/services/ingest/internal/config"
	"github.com/ZiGudist/obstack/services/ingest/internal/cron"
	"github.com/ZiGudist/obstack/services/ingest/internal/history"
	"github.com/ZiGudist/obstack/services/ingest/internal/keystore"
	"github.com/ZiGudist/obstack/services/ingest/internal/metering"
	"github.com/ZiGudist/obstack/services/ingest/internal/notify"
	"github.com/ZiGudist/obstack/services/ingest/internal/receive"
	"github.com/ZiGudist/obstack/services/ingest/internal/retention"
	"github.com/ZiGudist/obstack/services/ingest/internal/write"
)

// OBSTACK_INGEST_MODE=serverless: the same service on a platform that starts an
// instance for a request, pauses it once nothing is in flight, and may never
// resume it (deploy/vercel). Three rules follow, and each replaces something
// run() does:
//
//   - Nothing is owed after a response. Rows and usage counts are stored first:
//     in one transaction where one database holds both, else one after the other.
//   - Nothing runs between requests. The loops are routes a scheduler calls.
//   - Nothing is required at boot. Both databases may be asleep, so none is
//     dialed until a request needs it, and no schema is applied or checked:
//     `ingest migrate` and `ingest pg-migrate` are deploy steps.
//
// Under OBSTACK_TELEMETRY_STORE=postgres the two databases are one: the telemetry
// is in Postgres, and nothing here knows of a ClickHouse.
//
// One listener serves the OTLP/HTTP routes, the cron routes and /healthz. gRPC
// is not started, and /metrics is not served because this listener is public.

// settleTimeout bounds the usage flush that holds back each response. Together
// with the writer's storeTimeout it stays under the 10 seconds an OTel SDK exporter
// waits by default.
const settleTimeout = 2 * time.Second

func runServerless(cfg config.Config, pgDSN string) error {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	ln, err := net.Listen("tcp", cfg.ListenAddr)
	if err != nil {
		return fmt.Errorf("listen %s: %w", cfg.ListenAddr, err)
	}
	return serveServerless(ctx, cfg, pgDSN, ln)
}

// runPostgres is the always-on service with OBSTACK_TELEMETRY_STORE=postgres: one
// container beside one Postgres, which is the smallest obstack there is. It serves
// what the serverless mode serves, because storing an export before answering it
// is what the Postgres half does, and holds the loops itself, because this process
// is not paused between requests. run() has applied both schemas by now.
func runPostgres(ctx context.Context, cfg config.Config, pgDSN string) error {
	admin, err := net.Listen("tcp", cfg.AdminAddr)
	if err != nil {
		return fmt.Errorf("listen %s: %w", cfg.AdminAddr, err)
	}
	ln, err := net.Listen("tcp", cfg.OTLPHTTPAddr)
	if err != nil {
		admin.Close()
		return fmt.Errorf("listen %s: %w", cfg.OTLPHTTPAddr, err)
	}
	adminServer := &http.Server{Handler: adminHandler(), ReadHeaderTimeout: 5 * time.Second}
	go adminServer.Serve(admin) //nolint:errcheck // Close below is how it ends
	// /metrics outlives the receiver, as in run(): the last flush is worth watching.
	defer adminServer.Close()
	slog.Info("otlp/grpc is not served with telemetry in Postgres; send OTLP over HTTP", "addr", ln.Addr().String())
	return serveServerless(ctx, cfg, pgDSN, ln)
}

// serveServerless serves on ln until ctx ends, then drains.
func serveServerless(ctx context.Context, cfg config.Config, pgDSN string, ln net.Listener) error {
	defer ln.Close()

	pool, err := lazyPostgres(pgDSN)
	if err != nil {
		return err
	}
	defer pool.Close()

	keys := keystore.NewServerless(pool)
	var writer receive.DurableConsumer
	reconnect := pool.Reset
	if cfg.PostgresTelemetry {
		writer = write.NewPostgres(pool, write.Config{Prices: pricesFor(keys), SeriesCap: seriesCap(cfg, keys)})
	} else {
		direct, err := write.NewDirect(write.Config{DSN: cfg.ClickHouseDSN, Prices: pricesFor(keys), SeriesCap: seriesCap(cfg, keys), Pool: pool})
		if err != nil {
			return err
		}
		defer direct.Close()
		writer = direct
		reconnect = func() {
			pool.Reset()
			direct.Reconnect()
		}
	}

	sweeper, err := retention.New(ctx, retention.Config{
		DSN: cfg.ClickHouseDSN, Pool: pool, Serverless: true, PostgresTelemetry: cfg.PostgresTelemetry,
		Days: cfg.RetentionDays,
	})
	if err != nil {
		return err
	}
	defer sweeper.Close()

	evaluator, err := alerting.New(ctx, alerting.Config{
		DSN: cfg.ClickHouseDSN, Pool: pool, Serverless: true, PostgresTelemetry: cfg.PostgresTelemetry,
	})
	if err != nil {
		return err
	}
	defer evaluator.Close()

	notifyPolicy, err := notify.PolicyFromEnv()
	if err != nil {
		return err
	}
	deliverer := alerting.NewDeliverer(pool, notify.New(notifyPolicy), cfg.AppURL)

	meter := metering.New(pool)
	receiver := receive.New(receive.Config{
		Auth:              auth.New(keys),
		Durable:           writer,
		OverQuota:         overQuota(cfg, keys),
		Meter:             meter,
		Settle:            func(ctx context.Context) { settle(ctx, meter) },
		Changes:           changes.NewPGStore(pool),
		RemoteWrite:       remoteWrite(cfg, pool, writer),
		LokiPush:          lokiPush(cfg, writer),
		VercelDrainSecret: cfg.VercelDrainSecret,
	})

	// Rides on the rules' tick where there is a scheduler, because that is the most
	// frequent call this service is sure to get.
	everyMinute := func(ctx context.Context) {
		// Retries the counts a failed flush left behind.
		settle(ctx, meter)
		if cfg.PostgresTelemetry {
			// The writer counts there, so a flush that would trim is rare.
			if err := meter.TrimWindows(ctx); err != nil {
				slog.Error("old per-minute key counts not deleted; the next tick retries", "error", err)
			}
		}
	}

	// The scheduler calls this route in every deployment (vercel.json), and with the
	// telemetry in ClickHouse there is nothing to do.
	fillHistory := func(context.Context) error { return nil }
	if cfg.PostgresTelemetry {
		fillHistory = history.New(pool).Fill
	}

	mux := http.NewServeMux()
	mux.Handle("/v1/", receiver.Handler())
	mux.Handle(receive.RemoteWritePath, receiver.Handler())
	mux.Handle(receive.LokiPushPath, receiver.Handler())
	// Says that the process is up and nothing more: a probe that asked the
	// databases would keep them awake.
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		fmt.Fprintln(w, "ok")
	})
	handler := http.Handler(mux)

	if cfg.Serverless {
		if cfg.CronSecretProblem != "" {
			slog.Error("the cron routes refuse every call: no alerts are evaluated or delivered and retention is not enforced",
				"reason", cfg.CronSecretProblem)
		}
		jobs := []cron.Job{
			{Name: "evaluate-rules", Run: func(ctx context.Context) error {
				everyMinute(ctx)
				return evaluator.TickRules(ctx)
			}},
			{Name: "evaluate-slos", Run: evaluator.TickSLOs},
			{Name: "deliver-alerts", Run: deliverer.Drain},
			{Name: "retention", Run: sweeper.Sweep},
			{Name: "metric-history", Run: fillHistory},
		}
		mux.Handle(cron.Prefix, cron.Handler(cfg.CronSecret, jobs...))
		handler = &resumeGuard{next: mux, reconnect: reconnect}
	} else {
		loops := []func(context.Context){evaluator.Run, deliverer.Run, sweeper.Run}
		if cfg.PostgresTelemetry {
			loops = append(loops, history.New(pool).Run)
		}
		stopLoops := startLoops(everyMinute, loops...)
		defer stopLoops()
	}

	server := receive.HTTPServer(receive.JoinSlashes(handler))
	if cfg.Serverless {
		// The host's own proxy is all that connects here, and after a pause every
		// connection would be one that has been idle for too long.
		server.ReadTimeout, server.IdleTimeout = 0, 0
	}
	slog.Info("ingest listening", "serverless", cfg.Serverless, "addr", ln.Addr().String(),
		"telemetry_in_postgres", cfg.PostgresTelemetry,
		"allow_private_notifier_targets", notifyPolicy.AllowPrivate,
		"vercel_drain_signature", cfg.VercelDrainSecret != "")

	served := make(chan error, 1)
	go func() { served <- server.Serve(ln) }()

	select {
	case err := <-served:
		return fmt.Errorf("http server: %w", err)
	case <-ctx.Done():
		slog.Info("shutting down")
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
	defer cancel()
	if err := server.Shutdown(shutdownCtx); err != nil {
		slog.Error("http shutdown", "error", err)
	}
	if err := <-served; !errors.Is(err, http.ErrServerClosed) {
		slog.Error("http server", "error", err)
	}
	// The last chance for counts whose flush failed.
	settle(shutdownCtx, meter)
	return nil
}

// startLoops runs the background work of a process that is never paused: everyMinute
// as it says, and each loop on its own cadence. The returned function ends them and
// waits, so that none is left using a pool that is about to close.
func startLoops(everyMinute func(context.Context), loops ...func(context.Context)) (stop func()) {
	ctx, cancel := context.WithCancel(context.Background())
	var running sync.WaitGroup
	running.Go(func() {
		ticker := time.NewTicker(time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-ticker.C:
				everyMinute(ctx)
			case <-ctx.Done():
				return
			}
		}
	})
	for _, loop := range loops {
		running.Go(func() { loop(ctx) })
	}
	return func() {
		cancel()
		running.Wait()
	}
}

// resumeGuard starts a request that follows a quiet spell on new connections.
//
// The platform may have frozen this instance meanwhile, and connections do not
// survive that reliably: the other end closes them, or the network forgets them,
// and a frozen process hears of neither. Using one then costs a full timeout,
// once for every connection in the pool. Reconnecting costs a few milliseconds.
type resumeGuard struct {
	next      http.Handler
	reconnect func()

	mu        sync.Mutex
	active    int
	idleSince time.Time
}

// pausedAfter is how long without a request counts as a quiet spell. An instance
// with a request in flight is not paused.
const pausedAfter = 2 * time.Second

func (g *resumeGuard) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	g.enter()
	defer g.leave()
	g.next.ServeHTTP(w, r)
}

func (g *resumeGuard) enter() {
	g.mu.Lock()
	defer g.mu.Unlock()
	if g.active == 0 && !g.idleSince.IsZero() {
		if quiet := time.Since(g.idleSince); quiet > pausedAfter || quiet < 0 {
			g.reconnect()
		}
	}
	g.active++
}

func (g *resumeGuard) leave() {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.active--
	// Round strips the monotonic reading, whose clock stops with the machine.
	g.idleSince = time.Now().Round(0)
}

// settle writes the usage counts that are in memory. With telemetry in ClickHouse
// those are all of them. With telemetry in Postgres an export's counts were stored
// with its rows, and what is left here is never billed: refused requests, exports
// sampled away whole, and change events.
//
// A failure is not the request's failure: the rows are stored, and a retryable
// answer would have the sender store them twice. The counts stay in memory for the
// next flush, unless Postgres may have them already, and are lost if the platform
// drops the instance before there is one. Either is an undercount in the customer's
// favour. Meter.Flush counts the failure.
func settle(ctx context.Context, meter *metering.Meter) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), settleTimeout)
	defer cancel()
	if err := meter.Flush(ctx); err != nil {
		slog.Error("usage counts not written", "error", err)
	}
}

// Pool bounds for many small instances behind one transaction pooler.
const (
	serverlessPGConns       = 8
	serverlessPGIdleTime    = 30 * time.Second
	serverlessPGLifetime    = 5 * time.Minute
	serverlessPGDialTimeout = 5 * time.Second
	serverlessPGPingTimeout = time.Second
)

// lazyPostgres builds the pool without connecting, set up for a transaction
// pooler (PgBouncer, which is what Neon's pooled endpoint runs). There, two
// statements outside a transaction may reach two different server sessions, so
// nothing may be left behind in one. The only thing pgx leaves is its named
// prepared statements; CacheDescribe keeps the parameter types on this side and
// sends each query whole. Nothing else needs a session: there is no LISTEN and no
// advisory lock in this service, and row locks and what set_config sets (in
// pgtelemetry and history) end with their transaction.
func lazyPostgres(dsn string) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, fmt.Errorf("parse %s: %w", envPostgresDSN, err)
	}
	cfg.ConnConfig.DefaultQueryExecMode = pgx.QueryExecModeCacheDescribe
	cfg.ConnConfig.ConnectTimeout = serverlessPGDialTimeout
	cfg.MaxConns = serverlessPGConns
	cfg.MinConns = 0
	cfg.MaxConnIdleTime = serverlessPGIdleTime
	cfg.MaxConnLifetime = serverlessPGLifetime
	// A connection idle for over a second is pinged before use, and one that died
	// during a pause must not take the whole lookup timeout to say so.
	cfg.PingTimeout = serverlessPGPingTimeout
	pool, err := pgxpool.NewWithConfig(context.Background(), cfg)
	if err != nil {
		return nil, fmt.Errorf("open postgres pool: %w", err)
	}
	return pool, nil
}
