package keystore

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/ZiGudist/obstack/services/ingest/internal/auth"
	"github.com/ZiGudist/obstack/services/ingest/internal/pricing"
)

// Postgres unreachable and nothing cached: the default store's 401 would make an
// exporter drop the batch, so a store that is often cold says "retry". What is
// known stays known, and a key that is really unknown is still a 401.
func TestServerlessUnreachablePostgresIsNotAnUnknownKey(t *testing.T) {
	s, lookup, clock := newTestStore(t, map[string]string{"ok_live": "ws_1"})
	s.goServerless()
	s.now = clock.now

	mustResolve(t, s, "ok_live", "ws_1")
	mustRefuse(t, s, "ok_unknown")

	lookup.err = errors.New("connection refused")
	clock.advance(keyCacheTTL + time.Second)
	mustResolve(t, s, "ok_live", "ws_1") // fail-static, as in the default mode
	if _, err := s.Workspace("ok_never_seen"); !errors.Is(err, auth.ErrUnavailable) {
		t.Errorf("a token Postgres could not be asked about = %v, want ErrUnavailable", err)
	}
}

// The first requests of a cold instance arrive together. Each of them needs the
// real quota verdict: serving the base state to all but one would let an
// over-quota workspace in unsampled on every cold start.
func TestServerlessColdCallersWaitForTheQuotaVerdict(t *testing.T) {
	const callers = 8
	reading, release := make(chan struct{}), make(chan struct{})
	s := newStore(
		func(context.Context, string) (auth.Identity, bool, error) {
			return auth.Identity{WorkspaceID: "ws_over", KeyID: "key"}, true, nil
		},
		func(context.Context, string) (State, error) {
			close(reading) // a second read would panic: still one read per workspace
			<-release
			return State{OverQuota: true, Prices: pricing.Default}, nil
		},
	)
	s.goServerless()

	verdicts := make(chan bool, callers)
	for range callers {
		go func() {
			if _, err := s.Workspace("ok_live"); err != nil {
				t.Errorf("Workspace: %v", err)
			}
			verdicts <- s.State("ws_over").OverQuota
		}()
	}
	<-reading
	select {
	case v := <-verdicts:
		t.Fatalf("a caller went ahead before the state was read, with OverQuota = %v", v)
	case <-time.After(50 * time.Millisecond):
	}
	close(release)
	for range callers {
		if !<-verdicts {
			t.Error("a concurrent first caller saw the workspace as under quota")
		}
	}
}
