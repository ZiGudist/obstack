package config

import (
	"strings"
	"testing"
)

// Every default at once, as an equality: the environment is read only for what
// Config carries, and the key map that used to be loaded here is deleted (D98)
// — this is what its absence looks like, a Load with nothing in the environment
// but the DSN. The boot flag is set rather than assumed, because unset is a
// default under test and the developer's own shell must not decide what it is.
func TestLoadDefaults(t *testing.T) {
	t.Setenv("CLICKHOUSE_DSN", "clickhouse://obstack_ingest:pw@clickhouse:9000/obstack")
	t.Setenv("OBSTACK_MIGRATE_ON_BOOT", "")

	cfg, err := Load()
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	want := Config{
		ClickHouseDSN: "clickhouse://obstack_ingest:pw@clickhouse:9000/obstack",
		OTLPGRPCAddr:  ":4317",
		OTLPHTTPAddr:  ":4318",
		AdminAddr:     DefaultAdminAddr,
		MigrateOnBoot: true,
		RemoteWrite:   true,
		LokiPush:      true,
	}
	if cfg != want {
		t.Errorf("Load = %+v, want %+v", cfg, want)
	}
}

func TestLoadMigrateOnBoot(t *testing.T) {
	for _, tc := range []struct {
		raw     string
		want    bool
		wantErr bool
	}{
		{raw: "", want: true},
		{raw: "false", want: false},
		{raw: "0", want: false},
		{raw: "true", want: true},
		// A typo must not silently move who owns the schema.
		{raw: "ture", wantErr: true},
	} {
		t.Run(tc.raw, func(t *testing.T) {
			t.Setenv("CLICKHOUSE_DSN", "clickhouse://x@y:9000/obstack")
			t.Setenv("OBSTACK_MIGRATE_ON_BOOT", tc.raw)

			cfg, err := Load()
			if tc.wantErr {
				if err == nil {
					t.Fatalf("Load(%q) succeeded, want error", tc.raw)
				}
				return
			}
			if err != nil {
				t.Fatalf("Load(%q): %v", tc.raw, err)
			}
			if cfg.MigrateOnBoot != tc.want {
				t.Errorf("MigrateOnBoot = %v, want %v", cfg.MigrateOnBoot, tc.want)
			}
		})
	}
}

// The migrate subcommand's loader takes the DSN and nothing else, and says so
// when it is missing: a Job that fails has to name the variable to go set.
func TestLoadDSN(t *testing.T) {
	t.Setenv("CLICKHOUSE_DSN", "clickhouse://obstack_ingest:pw@clickhouse:9000/obstack")

	dsn, err := LoadDSN()
	if err != nil {
		t.Fatalf("LoadDSN: %v", err)
	}
	if want := "clickhouse://obstack_ingest:pw@clickhouse:9000/obstack"; dsn != want {
		t.Errorf("LoadDSN = %q, want %q", dsn, want)
	}

	t.Setenv("CLICKHOUSE_DSN", "")
	if _, err := LoadDSN(); err == nil {
		t.Error("LoadDSN succeeded with no CLICKHOUSE_DSN, want error")
	}
}

func TestLoadRejectsIncompleteEnv(t *testing.T) {
	t.Setenv("CLICKHOUSE_DSN", "")
	t.Setenv("OBSTACK_MIGRATE_ON_BOOT", "")
	if _, err := Load(); err == nil {
		t.Fatal("Load succeeded with no CLICKHOUSE_DSN, want error")
	}
}

// D275: the chart's `existingSecret` path hands this process a DSN with no
// password in it and the password separately, via secretKeyRef into
// OBSTACK_CLICKHOUSE_DSN_PASSWORD. LoadDSN has to fold the two back into one
// connection string.
func TestLoadDSNInjectsPassword(t *testing.T) {
	t.Setenv("CLICKHOUSE_DSN", "clickhouse://obstack_ingest@clickhouse:9000/obstack")
	t.Setenv("OBSTACK_CLICKHOUSE_DSN_PASSWORD", "s3cret")

	dsn, err := LoadDSN()
	if err != nil {
		t.Fatalf("LoadDSN: %v", err)
	}
	if want := "clickhouse://obstack_ingest:s3cret@clickhouse:9000/obstack"; dsn != want {
		t.Errorf("LoadDSN = %q, want %q", dsn, want)
	}
}

// Additive per D275: a chart that never sets the password env (today's
// default, chart-owned-Secret posture) must see the DSN it was given pass
// through untouched, password embedded or not.
func TestInjectDSNPasswordNoopWhenEnvUnset(t *testing.T) {
	t.Setenv("OBSTACK_CLICKHOUSE_DSN_PASSWORD", "")
	const dsn = "clickhouse://obstack_ingest:dev@clickhouse:9000/obstack"

	got, err := InjectDSNPassword(dsn, "OBSTACK_CLICKHOUSE_DSN_PASSWORD")
	if err != nil {
		t.Fatalf("InjectDSNPassword: %v", err)
	}
	if got != dsn {
		t.Errorf("InjectDSNPassword = %q, want unchanged %q", got, dsn)
	}
}

func TestInjectDSNPasswordSetsPassword(t *testing.T) {
	t.Setenv("OBSTACK_POSTGRES_DSN_PASSWORD", "rotated")

	got, err := InjectDSNPassword("postgres://obstack@postgres:5432/obstack", "OBSTACK_POSTGRES_DSN_PASSWORD")
	if err != nil {
		t.Fatalf("InjectDSNPassword: %v", err)
	}
	if want := "postgres://obstack:rotated@postgres:5432/obstack"; got != want {
		t.Errorf("InjectDSNPassword = %q, want %q", got, want)
	}
}

// A DSN this malformed is a configuration mistake, reported by the variable
// name an operator goes and fixes rather than a parse error three frames deep.
func TestInjectDSNPasswordRejectsUnparseableDSN(t *testing.T) {
	t.Setenv("OBSTACK_POSTGRES_DSN_PASSWORD", "pw")

	// A port url.Parse actually rejects, not merely an odd-looking string:
	// url.Parse accepts `not a dsn` as a relative path with no error, so a
	// test using that would assert the no-username branch below all over
	// again and never reach the parse error at all.
	if _, err := InjectDSNPassword("postgres://obstack@postgres:not-a-port/obstack", "OBSTACK_POSTGRES_DSN_PASSWORD"); err == nil {
		t.Error("InjectDSNPassword accepted an unparseable dsn, want error")
	}
}

// A password with nothing to attach to (no username in the DSN) is also a
// configuration mistake, not a value to silently drop.
func TestInjectDSNPasswordRequiresAUsername(t *testing.T) {
	t.Setenv("OBSTACK_POSTGRES_DSN_PASSWORD", "pw")

	if _, err := InjectDSNPassword("postgres://postgres:5432/obstack", "OBSTACK_POSTGRES_DSN_PASSWORD"); err == nil {
		t.Error("InjectDSNPassword accepted a dsn with no username, want error")
	}
}

// One switch, and only two answers: a typo that fell back to the always-on mode
// would lose data on a platform that pauses the process.
func TestLoadMode(t *testing.T) {
	for _, tc := range []struct {
		mode, port, secret string
		want               Config
		problem, wantErr   bool
	}{
		{mode: "", port: "9", secret: "ignored outside serverless mode"},
		{mode: "serverless", secret: "0123456789abcdef", want: Config{Serverless: true, ListenAddr: ":8080", CronSecret: "0123456789abcdef"}},
		{mode: " serverless ", port: "80", secret: "0123456789abcdef", want: Config{Serverless: true, ListenAddr: ":80", CronSecret: "0123456789abcdef"}},
		{mode: "serverless", secret: "0123456789abcde", want: Config{Serverless: true, ListenAddr: ":8080"}, problem: true},
		{mode: "serverless", want: Config{Serverless: true, ListenAddr: ":8080"}, problem: true},
		{mode: "serverless", port: "http", wantErr: true},
		{mode: "serverles", wantErr: true},
		{mode: "true", wantErr: true},
	} {
		t.Run(tc.mode+"/"+tc.port+"/"+tc.secret, func(t *testing.T) {
			t.Setenv("CLICKHOUSE_DSN", "clickhouse://x@y:9000/obstack")
			t.Setenv(EnvMode, tc.mode)
			t.Setenv("PORT", tc.port)
			t.Setenv(EnvCronSecret, tc.secret)

			cfg, err := Load()
			if (err != nil) != tc.wantErr {
				t.Fatalf("Load error = %v, want error: %v", err, tc.wantErr)
			}
			got := Config{Serverless: cfg.Serverless, ListenAddr: cfg.ListenAddr, CronSecret: cfg.CronSecret}
			if got != tc.want {
				t.Errorf("Load = %+v, want %+v", got, tc.want)
			}
			if (cfg.CronSecretProblem != "") != tc.problem {
				t.Errorf("CronSecretProblem = %q, want one: %v", cfg.CronSecretProblem, tc.problem)
			}
			if tc.secret != "" && strings.Contains(cfg.CronSecretProblem, tc.secret) {
				t.Error("CronSecretProblem contains the secret")
			}
		})
	}
}

// Remote write and the agents of Loki send many small requests, so where each is paid
// for somebody has to ask for it.
func TestLoadWhatIsOffInServerlessMode(t *testing.T) {
	for name, on := range map[string]func(Config) bool{
		EnvRemoteWrite: func(c Config) bool { return c.RemoteWrite },
		EnvLokiPush:    func(c Config) bool { return c.LokiPush },
	} {
		for _, tc := range []struct {
			mode, value   string
			want, wantErr bool
		}{
			{want: true},
			{value: "false"},
			{mode: ModeServerless},
			{mode: ModeServerless, value: "true", want: true},
			{value: "on", wantErr: true},
		} {
			t.Run(name+"/"+tc.mode+"/"+tc.value, func(t *testing.T) {
				t.Setenv("CLICKHOUSE_DSN", "clickhouse://x@y:9000/obstack")
				t.Setenv(EnvMode, tc.mode)
				t.Setenv(name, tc.value)
				cfg, err := Load()
				if (err != nil) != tc.wantErr || on(cfg) != tc.want {
					t.Errorf("on: %v, %v; want %v, an error: %v", on(cfg), err, tc.want, tc.wantErr)
				}
			})
		}
	}
}

// The store setting decides which database a process needs at all, so each value
// is checked together with what it stops requiring.
func TestLoadTelemetryStore(t *testing.T) {
	for _, tc := range []struct {
		name, store, mode, clickHouseDSN string
		wantPostgres                     bool
		wantErr                          string
	}{
		{name: "unset is ClickHouse", clickHouseDSN: "clickhouse://x@y:9000/obstack"},
		{name: "clickhouse by name", store: "clickhouse", clickHouseDSN: "clickhouse://x@y:9000/obstack"},
		{name: "clickhouse still needs its DSN", store: "clickhouse", mode: "serverless", wantErr: "CLICKHOUSE_DSN"},
		{name: "postgres needs no ClickHouse", store: "postgres", mode: "serverless", wantPostgres: true},
		{name: "postgres in the always-on service", store: "postgres", wantPostgres: true},
		{name: "a typo stops boot", store: "postgress", mode: "serverless", clickHouseDSN: "clickhouse://x@y:9000/obstack", wantErr: "OBSTACK_TELEMETRY_STORE"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("OBSTACK_MIGRATE_ON_BOOT", "")
			t.Setenv("PORT", "")
			t.Setenv(EnvTelemetryStore, tc.store)
			t.Setenv(EnvMode, tc.mode)
			t.Setenv("CLICKHOUSE_DSN", tc.clickHouseDSN)

			cfg, err := Load()
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("Load = %v, want an error naming %s", err, tc.wantErr)
				}
				return
			}
			if err != nil {
				t.Fatalf("Load: %v", err)
			}
			if cfg.PostgresTelemetry != tc.wantPostgres || cfg.ClickHouseDSN != tc.clickHouseDSN {
				t.Errorf("Load = postgres %v, dsn %q", cfg.PostgresTelemetry, cfg.ClickHouseDSN)
			}
		})
	}
}

// Billing off is what takes plans out of ingest, so the setting that replaces them
// is read only then, and a value it cannot keep to stops boot.
func TestLoadBillingOff(t *testing.T) {
	for _, tc := range []struct {
		name, billing, days string
		want                int32
		wantErr             bool
	}{
		{name: "unset: plans apply"},
		{name: "a payment rail: plans apply", billing: "polar", days: "14"},
		{name: "off", billing: "off", want: 30},
		{name: "off with a retention", billing: "off", days: "90", want: 90},
		{name: "off with more than the storage keeps", billing: "off", days: "91", wantErr: true},
		{name: "off with zero, which would delete everything", billing: "off", days: "0", wantErr: true},
		{name: "off with a typo", billing: "off", days: "30d", wantErr: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("CLICKHOUSE_DSN", "clickhouse://x@y:9000/obstack")
			t.Setenv(EnvBillingMode, tc.billing)
			t.Setenv(EnvRetentionDays, tc.days)

			cfg, err := Load()
			if tc.wantErr {
				if err == nil || !strings.Contains(err.Error(), EnvRetentionDays) {
					t.Fatalf("Load = %v, want an error naming %s", err, EnvRetentionDays)
				}
				return
			}
			if err != nil {
				t.Fatalf("Load: %v", err)
			}
			if cfg.RetentionDays != tc.want || cfg.PlansApply() != (tc.want == 0) {
				t.Errorf("Load = %d days, plans apply %v", cfg.RetentionDays, cfg.PlansApply())
			}
		})
	}
}

func TestLoadAppURL(t *testing.T) {
	t.Setenv("CLICKHOUSE_DSN", "clickhouse://x@y:9000/obstack")
	for raw, want := range map[string]string{
		"":                                   "",
		" https://obstack.example.com/ ":     "https://obstack.example.com",
		"http://localhost:3000":              "http://localhost:3000",
		"https://example.com/tools/obstack/": "https://example.com/tools/obstack",
		// No link, and still a receiver.
		"obstack.example.com":                  "",
		"javascript:alert(1)":                  "",
		"https://obstack.example.com/?from=me": "",
	} {
		t.Setenv(EnvAppURL, raw)
		if cfg, err := Load(); err != nil || cfg.AppURL != want {
			t.Errorf("Load with %s=%q = %q, %v, want %q", EnvAppURL, raw, cfg.AppURL, err, want)
		}
	}
}
