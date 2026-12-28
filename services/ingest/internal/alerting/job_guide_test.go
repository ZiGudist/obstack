package alerting

import (
	"context"
	"errors"
	"fmt"
	"net/http/httptest"
	"os"
	osexec "os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"go.opentelemetry.io/collector/pdata/plog"
	"go.opentelemetry.io/collector/pdata/pmetric"
	"go.opentelemetry.io/collector/pdata/ptrace"

	"github.com/ZiGudist/obstack/services/ingest/internal/auth"
	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/receive"
	"github.com/ZiGudist/obstack/services/ingest/internal/telemetrytest"
)

const cronGuide = "../../../../apps/web/src/content/docs/guides/cron-jobs/index.mdx"

// storeAtOnce puts what the receiver takes into the store that is under test.
type storeAtOnce struct {
	t     *testing.T
	store *telemetrytest.Store
	last  mapping.SpanRow
}

func (s *storeAtOnce) ConsumeTraces(_ context.Context, workspaceID string, td ptrace.Traces) mapping.Rejected {
	rows, rejected := mapping.SpanRows(workspaceID, td, nil)
	for _, row := range rows {
		s.store.SeedSpan(s.t, row)
		s.last = row
	}
	return rejected
}
func (*storeAtOnce) ConsumeLogs(context.Context, string, plog.Logs) (_ mapping.Rejected) { return }
func (*storeAtOnce) ConsumeMetrics(context.Context, string, pmetric.Metrics) (_ mapping.Rejected) {
	return
}

type oneKey struct{ workspaceID string }

func (k oneKey) Workspace(token string) (auth.Identity, error) {
	if token != "ok_test" {
		return auth.Identity{}, auth.ErrUnauthorized
	}
	return auth.Identity{WorkspaceID: k.workspaceID, KeyID: "key"}, nil
}

// The files that the guide to cron jobs tells a person to make, run against the real
// receiver: what they report is a run that a rule knows, whether the job failed or not.
func TestTheScriptOfTheCronGuideReportsRunsThatARuleKnows(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	store := telemetrytest.Open(t)
	f := newFixture(ctx, t)
	store.Forget(t, f.workspace)
	arrived := &storeAtOnce{t: t, store: store}
	receiver := httptest.NewServer(receive.New(receive.Config{Auth: auth.New(oneKey{f.workspace}), Consumer: arrived}).Handler())
	defer receiver.Close()

	page, err := os.ReadFile(cronGuide)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	conf, script := filepath.Join(dir, "obstack-job.conf"), filepath.Join(dir, "obstack-job")
	write := func(path, tag string, replace ...string) {
		t.Helper()
		found := regexp.MustCompile(`(?s)<<'` + tag + `'\n(.*?\n)` + tag + "\n").FindSubmatch(page)
		if found == nil {
			t.Fatalf("the guide has no file between two %s", tag)
		}
		text := string(found[1])
		for i := 0; i < len(replace); i += 2 {
			if !strings.Contains(text, replace[i]) {
				t.Fatalf("the guide's %s does not have %q", tag, replace[i])
			}
			text = strings.ReplaceAll(text, replace[i], replace[i+1])
		}
		if err := os.WriteFile(path, []byte(text), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	write(conf, "CONF", "<the HTTP address of your ingest>", receiver.URL, "<your obstack API key>", "ok_test")
	write(script, "SCRIPT", "/etc/obstack-job.conf", conf)
	clock := filepath.Join(dir, "date")
	report := func(hoursAgo int, name string, code int, command ...string) string {
		t.Helper()
		if err := os.WriteFile(clock, fmt.Appendf(nil, "#!/bin/sh\necho $(( $(/bin/date \"$@\") - %d ))\n", hoursAgo*3600), 0o700); err != nil {
			t.Fatal(err)
		}
		cmd := osexec.CommandContext(ctx, "/bin/sh", append([]string{script, name}, command...)...)
		cmd.Env = append(os.Environ(), "PATH="+dir+":"+os.Getenv("PATH"))
		out, err := cmd.CombinedOutput()
		var exit *osexec.ExitError
		if err != nil && !errors.As(err, &exit) {
			t.Fatal(err)
		}
		if exit != nil && exit.ExitCode() != code || exit == nil && code != 0 {
			t.Errorf("the job %q ended with %v, want %d: it has to end as its command did", name, err, code)
		}
		return string(out)
	}

	ev := newEvaluatorAgainstStore(ctx, t, f.pool)
	s := &runs{f: f}
	const name = `The "nightly" back\up of 100%`
	if out := report(26, name, 0, "echo", "saved it all"); out != "saved it all\n" {
		t.Errorf("the job wrote %q, want its own words and nothing of ours", out)
	}
	host, err := osexec.CommandContext(ctx, "uname", "-n").Output()
	if err != nil {
		t.Fatal(err)
	}
	service := "cron@" + strings.TrimSpace(string(host))
	job := Condition{Source: SourceJob, Job: name, Service: &service, Every: "25h"}
	first, err := ev.lastRun(ctx, f.workspace, job, 27*time.Hour)
	if ago := time.Since(first.end); err != nil || (ago-26*time.Hour).Abs() > time.Minute {
		t.Fatalf("the run is in the store as %+v, %v", first, err)
	}

	rule := f.seedRule(ctx, t, "Backup", `{"source":"job","job":"The \"nightly\" back\\up of 100%","service":null,"every":"25h"}`, "critical", f.channelID)
	s.tick(ctx, t, ev)
	s.want(ctx, t, "26 hours without a run", rule, stateFiring, "no run since")
	report(0, name, 3, "sh", "-c", "exit 3")
	s.wait(ctx, t, ev, 0)
	s.want(ctx, t, "it ran, and failed", rule, stateOK, "no run since", "resolved")

	if got := arrived.last; got.StatusCode != "error" || got.StatusMessage != "exit code 3" {
		t.Errorf("a job that failed arrives as %q (%q), want an error with its exit code", got.StatusCode, got.StatusMessage)
	}
}
