// Package keystore resolves API keys against Postgres, which is the one
// authority for them (D98): OBSTACK_API_KEYS is deleted and no second lookup
// path exists. A token resolves by the SHA-256 of its exact string against
// api_keys.token_hash — the same contract the web app hashes with at issue time
// — and the token's shape is never inspected, so the seeded `ok_dev_local` dev
// row and an issued `ok_live_…` resolve through identical code (D139).
//
// It holds two maps behind one mutex, on one TTL, with one staleness story
// (D164): a token map from token hash to the auth.Identity it names, and a
// workspace map from workspace to the state the write path needs — whether the
// workspace is over its plan's quota, how many active series the plan takes, and
// the price table its D108 overrides were already layered into. The state entry carries its own expiry, so every
// Workspace() call checks it and, when it is due, refreshes it synchronously
// under one per-workspace singleflight (D196): exactly one caller re-reads
// Postgres while any concurrent caller for that workspace serves the entry
// already there, so the refresh costs at most one trip per workspace per TTL no
// matter how many keys carry the workspace's traffic. State reads the entry
// without ever blocking: the consume path must never wait on Postgres. The table
// is built here, on that refresh, and never on the export path (D167/D174) — the
// layering sorts, so building it per export would put a sort in the hot path to
// produce the same table thirty seconds' worth of exports already share.
//
// Lookups are cached read-through, positive and negative alike, for
// keyCacheTTL. A Postgres round trip per export would make the control plane a
// dependency of the data path, and ingest is never the customer's outage
// (PRD §9). The cost is stated rather than hidden: a revoked key keeps working
// for up to keyCacheTTL, and a quota crossing is honored within it.
//
// # The failure asymmetry, on the record (D164d)
//
// Auth is fail-static: when Postgres is unreachable the cache keeps serving what
// it already resolved, expired or not — an outage of ours is not evidence that a
// customer's key was revoked. The honest limit of that fallback: Postgres down +
// cold cache ⇒ valid keys 401 until Postgres returns.
//
// Quota and pricing overrides are fail-open: Postgres down, or a workspace whose
// state was never fetched, reads back as not-over-quota on base prices. The two
// directions are deliberate and opposite. Our outage must never sample away a
// paying customer's traces, so quota degrades open; auth degrading open would be
// a security hole, so it degrades static. Fail-open quota is our commercial risk
// and nobody else's.
//
// The series limit is what was last read, however long ago (SeriesLimit): a free
// workspace does not get Pro's for the length of our outage, and one that pays keeps
// its own. A workspace that was never read has none, and the caller takes the largest.
//
// # Memory (D155, restated at D164f)
//
// A token entry widened by one short string — the key id — and the
// keyCacheMaxEntries bound still protects the class it was written for: unknown
// tokens are attacker-chosen and unbounded, while positives are bounded by the
// api_keys rows customers actually issued. The workspace map is not
// attacker-growable at all: an entry appears only for a workspace some valid key
// resolved to. Its size driver is override rows, which the web app caps at 100
// per workspace (enforced transactionally, D197) and the refresh read bounds to
// the same 100, so the worst case is tens of megabytes and no second bound
// constant is needed.
package keystore

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/ZiGudist/obstack/services/ingest/internal/auth"
	"github.com/ZiGudist/obstack/services/ingest/internal/pricing"
)

const (
	// keyCacheTTL bounds how stale an answer can be. Positive and negative
	// entries share it, workspace state shares it too — one TTL, or the product
	// would have two staleness stories to tell about the same 30 seconds — and a
	// hit does not extend it: refreshing on hit would mean a busy key is never
	// re-read, so the busiest key in the system would be the last one to notice
	// its own revocation. Revocation and a quota crossing are therefore honored
	// within keyCacheTTL rather than instantly, and the product says so where
	// keys are revoked and where usage is shown.
	keyCacheTTL = 30 * time.Second

	// keyCacheMaxEntries bounds the token cache. Unknown tokens are
	// attacker-chosen and unbounded, so a cache with no bound is a memory
	// exhaustion channel; see remember for which entry class the bound protects.
	// The workspace map needs no bound of its own — see the package doc.
	keyCacheMaxEntries = 10_000

	// lookupTimeout bounds one Postgres round trip on the auth path: the token
	// read, and — separately, since a fresh token can still find the workspace
	// state due — the two statements that refresh that state. The auth seam
	// carries no request context — both transports authenticate before they read
	// a body — so each read gets its own deadline; without one a wedged Postgres
	// would hold exports open instead of falling through to the cache.
	lookupTimeout = 3 * time.Second
)

// The lookup, whole: one indexed equality on token_hash — its UNIQUE is that
// index — with revoked rows excluded in the same predicate, so a revoked key and
// an unknown one come back identically. The D6 posture at the SQL level. The key
// id rides along because the health rows are per key (D100) and the receive path
// has nothing else to attribute an accepted record to.
//
// `scope = 'ingest'` (S8.1, D644/D658): a `read` or `setup` key — the two the MCP
// endpoint admits — is not a credential this door accepts, and it is refused in
// the SAME predicate as revoked and unknown, so the three come back as one
// answer (D6). The web's resolve is this statement's mirror with the other two
// scopes; `0014_api_key_scope.sql` is the vocabulary's authority.
const lookupSQL = `SELECT id, workspace_id FROM api_keys WHERE token_hash = $1 AND revoked_at IS NULL AND scope = 'ingest'`

// Over quota, in the one definition D163 fixes: the calendar month's spans plus
// logs in UTC, against the quota of the workspace's plan — absent workspace_plans
// row means free, which is why the catalog joins through COALESCE rather than
// requiring a row every signup would have to write. The web app's usage.ts states
// the same sum; a second definition here in Go would be the S2.3 L3 divergence.
//
// The month boundary is UTC on both sides of the comparison (D179). The inner
// `AT TIME ZONE 'UTC'` takes now() to a UTC wall clock and date_trunc finds that
// month's first instant; the outer one reads that instant back as UTC rather than
// as whatever TimeZone the session happens to carry. Without it the boundary is
// the server's local month, which is right on a UTC host and silently wrong
// everywhere else — and a wrong month boundary is a wrong bill.
//
// The same row says how many active series the plan takes.
const planSQL = `
SELECT COALESCE((
           SELECT sum(u.spans + u.logs)
           FROM usage_ledger u
           WHERE u.workspace_id = w.id
             AND u.period_start >= date_trunc('month', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
       ), 0) >= p.event_quota, p.series_limit
FROM workspaces w
LEFT JOIN workspace_plans wp ON wp.workspace_id = w.id
JOIN plans p ON p.id = COALESCE(wp.plan_id, 'free')
WHERE w.id = $1`

// The workspace's pricing overrides on the D9 row shape (D108). Read once per
// refresh, never per span. The hard `ORDER BY match LIMIT 100` is the read-side
// half of the D197 cap: the web app enforces at most 100 override rows per
// workspace transactionally, and should that ever be breached this bounds what
// reaches the cache to the same 100, deterministically — the same rows every
// refresh, never an unbounded read on the auth path.
const overridesSQL = `SELECT match, input_per_mtok, output_per_mtok FROM pricing_overrides WHERE workspace_id = $1 ORDER BY match LIMIT 100`

// Store resolves tokens and caches what it resolved, along with the workspace
// state that resolution turned up. It satisfies auth.Resolver.
type Store struct {
	pool *pgxpool.Pool

	// lookup is one Postgres round trip, a field rather than a direct call so
	// the cache semantics — which decide who is authorised while Postgres is
	// unreachable — are testable with no database to point at. fetchState is the
	// same seam for the workspace half.
	lookup     lookupFunc
	fetchState stateFunc
	// now is the clock, likewise: a 30 s TTL is not a thing a test can wait out.
	now func() time.Time

	mu    sync.Mutex
	cache map[string]entry
	state map[string]stateEntry
	// refreshing marks the workspaces whose state a caller is currently
	// re-reading, so the per-workspace singleflight (D196) can let exactly one
	// refresher through and send the rest on serving the entry already cached.
	refreshing map[string]bool

	// serverless changes the two answers above that assume a cache which has been
	// warm since boot; see NewServerless. refreshed is closed when the refresh it
	// belongs to ends, and only exists in this mode.
	serverless bool
	refreshed  map[string]chan struct{}
}

// lookupFunc reports the identity a live key's hash names, with found false when
// no unrevoked row matches. A false found is an answer; an error is the absence
// of one.
type lookupFunc func(ctx context.Context, tokenHash string) (auth.Identity, bool, error)

// stateFunc reads the workspace state D164 caches: the over-quota verdict and
// the workspace's pricing overrides, in two statements under one deadline, and
// hands back the price table those overrides were layered into.
type stateFunc func(ctx context.Context, workspaceID string) (State, error)

// State is what the write path needs to know about a workspace and cannot
// afford to ask Postgres for.
type State struct {
	// OverQuota is the D163 verdict as of the last refresh. True switches
	// ingestion to sampled (D165).
	OverQuota bool
	// SeriesLimit is how many active series the plan takes, and 0 for a workspace
	// without a row. Ask Store.SeriesLimit, which outlives a failed refresh.
	SeriesLimit int
	// Prices is the table the workspace's spans are costed with: the embedded
	// list with the workspace's D108 override rows already layered over it,
	// built on the refresh that read them (D174). It is never nil on the way out
	// of State — a workspace with no overrides, and every workspace while
	// Postgres is away, gets pricing.Default itself, so the export path can use
	// it without a nil check standing in for a pricing decision.
	Prices *pricing.Table
}

// entry is one cached answer. An empty Identity.WorkspaceID is a negative entry
// — a token Postgres had no live row for.
type entry struct {
	identity  auth.Identity
	expiresAt time.Time
}

// stateEntry is one workspace's cached state, on the same TTL as a token entry.
type stateEntry struct {
	state     State
	expiresAt time.Time
}

// New builds a store over the process pool. The pool is created and closed by
// main, not here (D164e): the metering flusher writes through the same one, and
// two pools to the same Postgres would be two connection budgets nobody sized.
func New(pool *pgxpool.Pool) *Store {
	s := newStore(nil, nil)
	s.pool = pool
	s.lookup = s.queryIdentity
	s.fetchState = s.queryState
	return s
}

// NewServerless is New for a process that starts cold many times a day
// (OBSTACK_INGEST_MODE=serverless). A cold cache is then ordinary rather than a
// boot-time edge, and two answers the package doc accepts at boot stop being
// acceptable:
//
//   - Postgres unreachable with nothing cached was a 401, which an exporter
//     treats as final and drops the batch on. It is auth.ErrUnavailable here, a
//     503 the sender retries.
//   - Concurrent first requests for a workspace were served the base state while
//     one of them read the real one: not over quota, list prices. They wait for
//     that read here. It is bounded by lookupTimeout.
//
// What stays fail-open is the read itself failing (D164d).
func NewServerless(pool *pgxpool.Pool) *Store {
	s := New(pool)
	s.goServerless()
	return s
}

func (s *Store) goServerless() {
	s.serverless = true
	s.refreshed = map[string]chan struct{}{}
	// The wall clock, not the monotonic one time.Now also carries and After
	// prefers: that one may stand still while an instance is paused, and a revoked
	// key would then outlive keyCacheTTL by the length of the pause.
	s.now = func() time.Time { return time.Now().Round(0) }
}

func newStore(lookup lookupFunc, fetchState stateFunc) *Store {
	return &Store{
		lookup:     lookup,
		fetchState: fetchState,
		now:        time.Now,
		cache:      map[string]entry{},
		state:      map[string]stateEntry{},
		refreshing: map[string]bool{},
	}
}

// Workspace resolves a bearer token to the identity it writes as. Every failure
// — unknown, revoked, and a Postgres it could not reach with nothing cached — is
// the same auth.ErrUnauthorized, because distinguishable answers would turn the
// endpoint into a key-probing oracle (D6).
func (s *Store) Workspace(token string) (auth.Identity, error) {
	hash := hashToken(token)

	cached, ok := s.cached(hash)
	if ok && s.now().Before(cached.expiresAt) {
		if cached.identity.WorkspaceID == "" {
			return auth.Identity{}, auth.ErrUnauthorized
		}
		// A fresh token entry is not fresh workspace state: the state carries its
		// own expiry (D196). Check it and, when it is due, refresh under the
		// singleflight — so a quota crossing is honored within one TTL for every
		// key of the workspace, not only the one whose token read happened to
		// coincide with the crossing.
		s.refreshState(cached.identity.WorkspaceID)
		return cached.identity, nil
	}

	ctx, cancel := context.WithTimeout(context.Background(), lookupTimeout)
	defer cancel()

	identity, found, err := s.lookup(ctx, hash)
	if err != nil {
		// Fail-static. An entry already resolved keeps resolving, expired or
		// not, and is never evicted here: our outage is not evidence about the
		// customer's key. A negative or absent entry stays a 401 — answering
		// with a workspace nobody ever read out of Postgres is not staleness,
		// it is invention.
		if ok && cached.identity.WorkspaceID != "" {
			return cached.identity, nil
		}
		if s.serverless {
			return auth.Identity{}, auth.ErrUnavailable
		}
		return auth.Identity{}, auth.ErrUnauthorized
	}

	s.remember(hash, identity, found)
	if !found {
		return auth.Identity{}, auth.ErrUnauthorized
	}

	// The token read just resolved a workspace; refresh its state on the same
	// call when the state entry is due. The cache-hit path above does the same,
	// so the state's own TTL — not the token's — is what decides when a quota
	// crossing is picked up, and the singleflight keeps it to one read per
	// workspace per TTL however many keys arrive at once.
	s.refreshState(identity.WorkspaceID)
	return identity, nil
}

// State is the non-blocking read the consume path takes per request: a map hit
// under the same mutex, never a query, and never a table build. Missing or
// expired reads back as baseState — fail-open, per the package doc — so a
// Postgres outage cannot start sampling a paying customer's traces away, and
// cannot leave the writer without a price list either.
func (s *Store) State(workspaceID string) State {
	s.mu.Lock()
	defer s.mu.Unlock()

	e, ok := s.state[workspaceID]
	if !ok || !s.now().Before(e.expiresAt) {
		return baseState()
	}
	return e.state
}

// SeriesLimit is how many active series the workspace's plan takes, as last read, or 0
// if it never was. Unlike State it does not forget: between two reads, and for as long
// as they fail, the limit is the one that was there. A map hit too.
func (s *Store) SeriesLimit(workspaceID string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.state[workspaceID].state.SeriesLimit
}

// baseState is the fail-open answer spelled out in one place: not over quota, on
// the embedded list.
func baseState() State { return State{Prices: pricing.Default} }

func (s *Store) cached(hash string) (entry, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()

	e, ok := s.cache[hash]
	return e, ok
}

// remember caches one answer. Which entry class the bound protects is the whole
// design: unknown tokens are attacker-chosen and unbounded, valid ones are the
// customer's and few. So a positive entry is always stored — evicting an
// arbitrary negative to make room when the cache is full — and a new negative is
// dropped at the cap instead. A dropped negative costs a round trip per request
// for that one token; a dropped positive would cost the fail-static guarantee,
// which is not a trade an unknown key gets to force.
func (s *Store) remember(hash string, identity auth.Identity, found bool) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if _, replacing := s.cache[hash]; !replacing && len(s.cache) >= keyCacheMaxEntries {
		if !found {
			return
		}
		s.evictNegative()
	}
	if !found {
		identity = auth.Identity{}
	}
	s.cache[hash] = entry{identity: identity, expiresAt: s.now().Add(keyCacheTTL)}
}

// evictNegative drops one negative entry — map iteration order, so "arbitrary"
// means arbitrary. A cache holding nothing but positives grows by one rather
// than evicting a key that the next Postgres outage would then 401: the bound
// exists to stop unknown tokens filling memory, and the positive set is bounded
// by how many keys the customers issued.
func (s *Store) evictNegative() {
	for hash, e := range s.cache {
		if e.identity.WorkspaceID == "" {
			delete(s.cache, hash)
			return
		}
	}
}

// refreshState re-reads a workspace's state when its entry is missing or due,
// under a per-workspace singleflight (D196): exactly one caller does the read,
// and any concurrent caller for the same workspace returns at once and serves
// the entry already cached rather than pile a second read onto Postgres — the
// fail-static shape applied to staleness. A failed read is dropped rather than
// cached or retried: the entry that is already there keeps serving until it
// expires, and then the workspace reads back as the fail-open base state — not
// over quota, on the embedded list. Quota is the one thing this package is
// allowed to forget under an outage.
func (s *Store) refreshState(workspaceID string) {
	s.mu.Lock()
	e, ok := s.state[workspaceID]
	if (ok && s.now().Before(e.expiresAt)) || s.refreshing[workspaceID] {
		// Current, or already being refreshed by another caller — either way this
		// caller adds no read and serves what is there.
		inProgress := s.refreshed[workspaceID]
		s.mu.Unlock()
		if inProgress != nil {
			<-inProgress
		}
		return
	}
	s.refreshing[workspaceID] = true
	if s.serverless {
		s.refreshed[workspaceID] = make(chan struct{})
	}
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		delete(s.refreshing, workspaceID)
		if done := s.refreshed[workspaceID]; done != nil {
			close(done)
			delete(s.refreshed, workspaceID)
		}
		s.mu.Unlock()
	}()

	// The state refresh gets its own deadline: it can run on a cache-hit call
	// that did no token read, so there is no request context to inherit.
	ctx, cancel := context.WithTimeout(context.Background(), lookupTimeout)
	defer cancel()

	state, err := s.fetchState(ctx, workspaceID)
	if err != nil {
		return
	}

	s.mu.Lock()
	s.state[workspaceID] = stateEntry{state: state, expiresAt: s.now().Add(keyCacheTTL)}
	s.mu.Unlock()
}

func (s *Store) queryIdentity(ctx context.Context, tokenHash string) (auth.Identity, bool, error) {
	var identity auth.Identity
	err := s.pool.QueryRow(ctx, lookupSQL, tokenHash).Scan(&identity.KeyID, &identity.WorkspaceID)
	if errors.Is(err, pgx.ErrNoRows) {
		return auth.Identity{}, false, nil
	}
	if err != nil {
		return auth.Identity{}, false, fmt.Errorf("api key lookup: %w", err)
	}
	return identity, true, nil
}

// queryState is the two statements D164 allows on this path, in the order that
// matters: the quota verdict first, because it is the one that changes what the
// service does with the next request. The rows the second one returns are layered
// into a table here and not kept — the built table and the rows it was built from
// would be two representations of one fact, and only one of them can be the one
// the writer prices with (D174).
func (s *Store) queryState(ctx context.Context, workspaceID string) (State, error) {
	state := baseState()

	err := s.pool.QueryRow(ctx, planSQL, workspaceID).Scan(&state.OverQuota, &state.SeriesLimit)
	// No row means no such workspace — nothing to be over the quota of.
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return State{}, fmt.Errorf("workspace plan lookup: %w", err)
	}

	rows, err := s.pool.Query(ctx, overridesSQL, workspaceID)
	if err != nil {
		return State{}, fmt.Errorf("pricing overrides lookup: %w", err)
	}
	defer rows.Close()
	var overrides []pricing.Rate
	for rows.Next() {
		var override pricing.Rate
		if err := rows.Scan(&override.Match, &override.InputPerMTok, &override.OutputPerMTok); err != nil {
			return State{}, fmt.Errorf("pricing overrides lookup: %w", err)
		}
		overrides = append(overrides, override)
	}
	if err := rows.Err(); err != nil {
		return State{}, fmt.Errorf("pricing overrides lookup: %w", err)
	}

	// A workspace with no rows gets pricing.Default back, not a copy of it.
	state.Prices = pricing.Default.WithOverrides(overrides)
	return state, nil
}

// hashToken is the D139 contract, one definition per language: SHA-256 over the
// UTF-8 bytes of the exact full token string, lowercase hex. The web app hashes
// the same way when it issues a key, which is the only thing that makes a stored
// row mean the same to both; the pinned cross-language vector is asserted in
// both suites.
func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}
