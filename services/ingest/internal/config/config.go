// Package config loads the ingest service's runtime configuration from the
// environment (D2). Everything the service needs comes from env so the same
// image runs unchanged in compose, in Kubernetes, and in obstack cloud.
package config

import (
	"fmt"
	"log/slog"
	"net/url"
	"os"
	"strconv"
	"strings"
)

// DefaultAdminAddr is where /healthz and /metrics listen unless
// OBSTACK_ADMIN_ADDR says otherwise. The healthcheck probe in cmd/ingest reads
// the same constant, so the served port and the probed port cannot drift.
const DefaultAdminAddr = ":8080"

// Config is the fully validated configuration of one ingest process.
type Config struct {
	// ClickHouseDSN addresses the write user, e.g.
	// clickhouse://obstack_ingest:pw@clickhouse:9000/obstack. Empty when the
	// telemetry is kept in Postgres.
	ClickHouseDSN string

	// PostgresTelemetry is true under OBSTACK_TELEMETRY_STORE=postgres; see
	// EnvTelemetryStore.
	PostgresTelemetry bool

	OTLPGRPCAddr string
	OTLPHTTPAddr string

	// AdminAddr serves /healthz and /metrics.
	AdminAddr string

	// MigrateOnBoot decides whether this process applies the schema or only
	// verifies it. True — the default — is compose and every single-node
	// self-hoster, where the serving container is the only migration runner
	// there is. Kubernetes sets it false on the Deployment and applies the
	// schema from a pre-upgrade Job running `ingest migrate`, so N replicas
	// never race on DDL. False is not "skip": the process still refuses to
	// serve a schema that is behind its own migrations.
	MigrateOnBoot bool

	// VercelDrainSecret enables the Vercel log drain's `x-vercel-signature`
	// check when set (D287). Empty means the bearer key alone authenticates
	// that route — the posture every other route on the mux runs under. It is
	// resolved HERE rather than read inside the handler so the process can
	// state at boot which posture it came up in: a mistyped variable name is
	// then a visible default instead of silent non-verification.
	VercelDrainSecret string

	// Serverless is true under OBSTACK_INGEST_MODE=serverless and false when the
	// variable is unset; see EnvMode.
	Serverless bool

	// ListenAddr is the one address a serverless process serves, from $PORT. It
	// is empty in the default mode, which binds the three addresses above.
	ListenAddr string

	// CronSecret is what a scheduler presents as `Authorization: Bearer …` to run
	// one tick of a loop. Empty means the cron routes refuse everyone, and
	// CronSecretProblem then says why.
	CronSecret        string
	CronSecretProblem string

	// RetentionDays is how long every workspace keeps its telemetry when no plans
	// apply (EnvBillingMode is `off`). Zero means that each workspace's plan
	// decides, which is every other deployment.
	RetentionDays int32

	// RevokeDevKey revokes the public key the migrations seed, at every boot and
	// before anything is served; see EnvRevokeDevKey.
	RevokeDevKey bool

	// AppURL is where the web app is, without a slash at the end; see EnvAppURL.
	AppURL string

	// RemoteWrite takes Prometheus remote write; see EnvRemoteWrite.
	RemoteWrite bool

	// LokiPush takes what agents send to Loki; see EnvLokiPush.
	LokiPush bool
}

// PlansApply reports whether plans limit anything here. Without them no export is
// sampled for its quota and RetentionDays is the retention.
func (c Config) PlansApply() bool { return c.RetentionDays == 0 }

// EnvBillingMode is the web app's variable. Ingest asks it one question: `off`
// means a self-hosted deployment that sells nothing, so no workspace has a plan to
// run out of. The other values name payment rails, which ingest never talks to.
//
// EnvRetentionDays goes with it, because the plan is otherwise what says how long
// telemetry is kept. MaxRetentionDays is the most the storage keeps by itself
// (migrations 0004 and 0005); a record that is older on arrival is refused.
const (
	EnvBillingMode       = "OBSTACK_BILLING_MODE"
	BillingOff           = "off"
	EnvRetentionDays     = "OBSTACK_RETENTION_DAYS"
	defaultRetentionDays = 30
	MaxRetentionDays     = 90
)

// EnvRevokeDevKey is for every deployment that is not a developer's own. The
// migrations seed the API key `ok_dev_local`, which is printed in the repository
// and which the samples and the test harnesses send.
const EnvRevokeDevKey = "OBSTACK_REVOKE_DEV_KEY"

// EnvMode picks how the process runs. Unset is the always-on service: it
// acknowledges on enqueue (D23) and drives its loops on tickers. `serverless` is
// for a platform that pauses an instance the moment its last request is
// answered: rows and usage counts are stored before the response, and the loops
// are cron routes. Any other value stops boot, because a typo that silently
// meant "always-on" would lose data on such a platform without an error.
const (
	EnvMode        = "OBSTACK_INGEST_MODE"
	ModeServerless = "serverless"
)

// EnvTelemetryStore picks the database that holds traces, logs and metrics.
// Unset is ClickHouse. `postgres` keeps them in the product's own Postgres
// (OBSTACK_POSTGRES_DSN, schema `telemetry`), for a deployment that runs no
// ClickHouse at all. The web app reads the same variable.
//
// With Postgres an export is stored before it is answered in either mode, and only
// OTLP over HTTP is served. The always-on service's micro-batcher and its gRPC
// receiver write to ClickHouse and have no Postgres half.
const (
	EnvTelemetryStore = "OBSTACK_TELEMETRY_STORE"
	StoreClickHouse   = "clickhouse"
	StorePostgres     = "postgres"
)

// EnvAppURL is where people open the web app, "https://obstack.example.com". An
// alert's message links there. Unset, the message has no link. It is the web app's
// own variable of the same name and meaning.
const EnvAppURL = "OBSTACK_APP_URL"

// EnvRemoteWrite turns the route for Prometheus remote write on or off. Unset it is on,
// and off in serverless mode: a Prometheus sends every few seconds, day and night, and
// there each request is paid for. The OpenTelemetry Collector brings the same metrics
// with one or two requests a minute.
const EnvRemoteWrite = "OBSTACK_PROMETHEUS_REMOTE_WRITE"

// EnvLokiPush turns the route for the agents of Grafana Loki on or off. Unset it is on,
// and off in serverless mode, for the same reason: at their defaults each of them sends
// once a second, and Docker's driver does so for every container.
const EnvLokiPush = "OBSTACK_LOKI_PUSH"

// EnvCronSecret is the name Vercel Cron reads its bearer secret from, so it is
// the platform's spelling rather than an OBSTACK_ one.
const EnvCronSecret = "CRON_SECRET"

// minCronSecret is the shortest secret the cron routes accept, the length the
// platform's own guide asks for.
const minCronSecret = 16

// Load reads and validates the environment. It fails rather than defaulting on
// anything that would let the service boot into a useless state: a missing DSN
// means no writes.
//
// There are no API keys here any more: the OBSTACK_API_KEYS variable is deleted
// (D98). Keys are Postgres rows read through internal/keystore, which is the
// only lookup path there is — an env map beside it would be a second answer to
// the same question, and the two would eventually disagree.
func Load() (Config, error) {
	postgres, err := PostgresTelemetry()
	if err != nil {
		return Config{}, err
	}
	serverless, err := loadServerless()
	if err != nil {
		return Config{}, err
	}
	var dsn string
	if !postgres {
		if dsn, err = LoadDSN(); err != nil {
			return Config{}, err
		}
	}
	retentionDays, err := loadRetentionDays()
	if err != nil {
		return Config{}, err
	}
	revokeDevKey, err := EnvBool(EnvRevokeDevKey, false)
	if err != nil {
		return Config{}, err
	}

	migrateOnBoot, err := EnvBool("OBSTACK_MIGRATE_ON_BOOT", true)
	if err != nil {
		return Config{}, err
	}

	remoteWrite, err := EnvBool(EnvRemoteWrite, !serverless)
	if err != nil {
		return Config{}, err
	}
	lokiPush, err := EnvBool(EnvLokiPush, !serverless)
	if err != nil {
		return Config{}, err
	}

	cfg := Config{
		ClickHouseDSN:     dsn,
		PostgresTelemetry: postgres,
		OTLPGRPCAddr:      envOr("OBSTACK_OTLP_GRPC_ADDR", ":4317"),
		OTLPHTTPAddr:      envOr("OBSTACK_OTLP_HTTP_ADDR", ":4318"),
		AdminAddr:         envOr("OBSTACK_ADMIN_ADDR", DefaultAdminAddr),
		MigrateOnBoot:     migrateOnBoot,
		VercelDrainSecret: os.Getenv(EnvVercelDrainSecret),
		Serverless:        serverless,
		RetentionDays:     retentionDays,
		RevokeDevKey:      revokeDevKey,
		AppURL:            loadAppURL(),
		RemoteWrite:       remoteWrite,
		LokiPush:          lokiPush,
	}
	if serverless {
		if cfg.ListenAddr, err = loadPort(); err != nil {
			return Config{}, err
		}
		cfg.CronSecret, cfg.CronSecretProblem = loadCronSecret()
	}
	return cfg, nil
}

// PostgresTelemetry reads EnvTelemetryStore. It is exported for the `pg-migrate`
// subcommand, which applies the telemetry schema only where it is used.
func PostgresTelemetry() (bool, error) {
	switch v := strings.TrimSpace(os.Getenv(EnvTelemetryStore)); v {
	case "", StoreClickHouse:
		return false, nil
	case StorePostgres:
		return true, nil
	default:
		return false, fmt.Errorf("%s must be unset, %q or %q, got %q", EnvTelemetryStore, StoreClickHouse, StorePostgres, v)
	}
}

// loadRetentionDays refuses a value it cannot keep to: more than the storage holds
// would be a promise nothing keeps, and zero would delete everything.
func loadRetentionDays() (int32, error) {
	if strings.TrimSpace(os.Getenv(EnvBillingMode)) != BillingOff {
		return 0, nil
	}
	v := strings.TrimSpace(os.Getenv(EnvRetentionDays))
	if v == "" {
		return defaultRetentionDays, nil
	}
	days, err := strconv.ParseInt(v, 10, 32)
	if err != nil || days < 1 || days > MaxRetentionDays {
		return 0, fmt.Errorf("%s must be a whole number of days from 1 to %d, got %q", EnvRetentionDays, MaxRetentionDays, v)
	}
	return int32(days), nil
}

// loadAppURL drops an address that would make a broken link in every message. It
// does not refuse to start: telemetry is worth more than a link.
func loadAppURL() string {
	v := strings.TrimRight(strings.TrimSpace(os.Getenv(EnvAppURL)), "/")
	if v == "" {
		return ""
	}
	u, err := url.Parse(v)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.RawQuery != "" || u.Fragment != "" {
		slog.Warn("alert messages will have no link: this is not the web app's address, like https://obstack.example.com",
			"variable", EnvAppURL, "value", v)
		return ""
	}
	return v
}

func loadServerless() (bool, error) {
	switch v := strings.TrimSpace(os.Getenv(EnvMode)); v {
	case "":
		return false, nil
	case ModeServerless:
		return true, nil
	default:
		return false, fmt.Errorf("%s must be unset or %q, got %q", EnvMode, ModeServerless, v)
	}
}

// loadPort reads $PORT, the platform's contract for where to listen. The
// fallback is the image's documented unprivileged port, not 80: the image runs
// as a user that may not be able to bind 80.
func loadPort() (string, error) {
	v := envOr("PORT", "8080")
	if n, err := strconv.ParseUint(v, 10, 16); err != nil || n == 0 {
		return "", fmt.Errorf("PORT must be a port number, got %q", v)
	}
	return ":" + v, nil
}

// loadCronSecret does not fail boot over a missing or short secret: telemetry
// must still be accepted while an operator fixes it. The cron routes stay shut
// and the reason is returned for the boot log. The value is never part of it.
func loadCronSecret() (secret, problem string) {
	switch v := os.Getenv(EnvCronSecret); {
	case v == "":
		return "", EnvCronSecret + " is not set"
	case len(v) < minCronSecret:
		return "", fmt.Sprintf("%s is shorter than %d characters", EnvCronSecret, minCronSecret)
	default:
		return v, ""
	}
}

// EnvVercelDrainSecret is the drain signature secret's variable name. It is a
// constant rather than a literal because the chart, compose and the docs all
// have to name the same string, and a K3-stable operator-facing name that
// exists in only one place cannot drift.
const EnvVercelDrainSecret = "OBSTACK_VERCEL_DRAIN_SECRET"

// LoadDSN reads the one variable a migrations-only process needs. The `migrate`
// subcommand goes through here rather than Load because everything else Load
// validates — the listen addresses, the boot flag deciding who owns the schema —
// belongs to serving traffic, and a Job that applies DDL and exits should not
// fail on a validator it never consults.
func LoadDSN() (string, error) {
	dsn := os.Getenv("CLICKHOUSE_DSN")
	if dsn == "" {
		return "", fmt.Errorf("CLICKHOUSE_DSN is required")
	}
	return InjectDSNPassword(dsn, "OBSTACK_CLICKHOUSE_DSN_PASSWORD")
}

// InjectDSNPassword layers a password from envVar onto dsn's user-info
// component when envVar is set, and returns dsn unchanged when it is not
// (D275). It exists so the chart's `existingSecret` path can hand this
// process a DSN with no password in it at all — a user and a host, nothing
// else — and deliver the password separately, through `secretKeyRef` into
// envVar, so no Secret value ever sits inside a rendered manifest's DSN
// string. The chart's own (non-`existingSecret`) Secret still renders the
// password straight into the DSN literal, same as before this existed;
// envVar is unset on that path, and this is a no-op there. Both callers here
// use it against the exact same env-var shape their DSN loader already has —
// one definition, so the two stores cannot drift in how the split works.
func InjectDSNPassword(dsn, envVar string) (string, error) {
	pw := os.Getenv(envVar)
	if pw == "" {
		return dsn, nil
	}
	u, err := url.Parse(dsn)
	if err != nil {
		return "", fmt.Errorf("parse dsn for %s: %w", envVar, err)
	}
	if u.User == nil {
		return "", fmt.Errorf("%s is set but the dsn has no username to attach it to", envVar)
	}
	u.User = url.UserPassword(u.User.Username(), pw)
	return u.String(), nil
}

func envOr(name, fallback string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return fallback
}

// EnvBool returns an error where envOr silently falls back, because a boolean
// that coerced `ture` to false would quietly change which process owns the
// schema and the operator would learn about it from a broken query, not a log
// line. Empty still means unset, as everywhere else here.
//
// Exported because the Postgres boot flag lives in package main — its DSN is
// deliberately not a Config field (see cmd/ingest/main.go) — and two copies of
// "which value stops boot" is exactly the drift this function exists to refuse.
func EnvBool(name string, fallback bool) (bool, error) {
	// Trimmed before parsing, but no more forgiving than that: a YAML block
	// scalar or a hand-edited .env trivially leaves a trailing space, and
	// refusing to boot over one is a false positive. `ture` still fails — the
	// strictness that matters is about intent, not formatting.
	v := strings.TrimSpace(os.Getenv(name))
	if v == "" {
		return fallback, nil
	}
	b, err := strconv.ParseBool(v)
	if err != nil {
		return false, fmt.Errorf("%s must be true or false, got %q", name, v)
	}
	return b, nil
}
