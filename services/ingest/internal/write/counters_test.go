package write

import (
	"context"
	"errors"
	"math"
	"math/rand/v2"
	"os"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/pmetric"

	"github.com/ZiGudist/obstack/services/ingest/internal/accountstest"
	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/metering"
	"github.com/ZiGudist/obstack/services/ingest/internal/pgtelemetry"
	"github.com/ZiGudist/obstack/services/ingest/internal/telemetrytest"
)

// These tests are about running totals when several receivers store those of one
// sender. Each instance is a writer on a pool of its own, so the only thing two of
// them share is the databases.

// counterStore is the store under test with the place of its baselines: beside the
// telemetry in Postgres, or beside the accounts when that is in ClickHouse.
type counterStore struct {
	*telemetrytest.Store
	dsn       string
	baselines *pgxpool.Pool
	schema    string
}

func openCounters(t *testing.T) counterStore {
	t.Helper()
	store := telemetrytest.Open(t)
	if store.PG != nil {
		return counterStore{store, telemetrytest.PostgresDSN(), store.PG, "telemetry."}
	}
	dsn := accountstest.DSN(t)
	return counterStore{store, dsn, accountstest.Pool(t, dsn), ""}
}

// instance is a writer that stores an export before it answers.
type instance interface {
	StoreMetrics(ctx context.Context, workspaceID string, md pmetric.Metrics, usage metering.Usage) (mapping.Rejected, error)
}

func (s counterStore) instance(t *testing.T, cfg Config) instance {
	t.Helper()
	pool := accountstest.Pool(t, s.dsn)
	if s.PG != nil {
		return NewPostgres(pool, cfg)
	}
	cfg.DSN, cfg.Pool = telemetrytest.ClickHouseDSN(), pool
	d, err := NewDirect(cfg)
	if err != nil {
		t.Fatalf("new direct writer: %v", err)
	}
	t.Cleanup(func() { d.Close() })
	return d
}

// queued is a writer to ClickHouse that answers first and stores in batches.
func (s counterStore) queued(t *testing.T) *Writer {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	w, err := New(ctx, Config{DSN: telemetrytest.ClickHouseDSN(), Pool: accountstest.Pool(t, s.dsn), FlushInterval: 20 * time.Millisecond})
	if err != nil {
		t.Fatalf("new writer: %v", err)
	}
	return w
}

// total is what a process has counted since it started: a sum, and a histogram
// with the bounds 1 and 2.
type total struct {
	sum     float64
	buckets [3]uint64
	hSum    float64
}

func (t total) count() uint64 { return t.buckets[0] + t.buckets[1] + t.buckets[2] }

func (t total) plus(o total) total {
	t.sum += o.sum
	t.hSum += o.hSum
	for i := range t.buckets {
		t.buckets[i] += o.buckets[i]
	}
	return t
}

// export is the total as an OpenTelemetry SDK with default settings sends it.
func (t total) export(start, at time.Time) pmetric.Metrics {
	md := pmetric.NewMetrics()
	metrics := md.ResourceMetrics().AppendEmpty().ScopeMetrics().AppendEmpty().Metrics()

	sum := metrics.AppendEmpty()
	sum.SetName("c.requests")
	s := sum.SetEmptySum()
	s.SetAggregationTemporality(pmetric.AggregationTemporalityCumulative)
	s.SetIsMonotonic(true)
	dp := s.DataPoints().AppendEmpty()
	dp.SetDoubleValue(t.sum)
	stamp(dp, start, at)

	hist := metrics.AppendEmpty()
	hist.SetName("c.duration")
	h := hist.SetEmptyHistogram()
	h.SetAggregationTemporality(pmetric.AggregationTemporalityCumulative)
	hdp := h.DataPoints().AppendEmpty()
	hdp.ExplicitBounds().FromRaw([]float64{1, 2})
	hdp.BucketCounts().FromRaw(t.buckets[:])
	hdp.SetSum(t.hSum)
	hdp.SetCount(t.count())
	stamp(hdp, start, at)
	return md
}

func stamp(dp interface {
	SetStartTimestamp(pcommon.Timestamp)
	SetTimestamp(pcommon.Timestamp)
}, start, at time.Time) {
	if !start.IsZero() {
		dp.SetStartTimestamp(pcommon.NewTimestampFromTime(start))
	}
	dp.SetTimestamp(pcommon.NewTimestampFromTime(at))
}

// counted is the growth that is stored for a workspace.
func (s counterStore) counted(t *testing.T, workspaceID string) (got total) {
	t.Helper()
	var buckets []float64
	var count float64
	s.Read(t, `
		SELECT sumIf(value, name = 'c.requests'), sum(h_sum), toFloat64(sum(h_count)),
		       arrayMap(n -> toFloat64(n), sumForEachIf(bucket_counts, name = 'c.duration'))
		  FROM obstack.metric_points WHERE workspace_id = ?`, `
		SELECT coalesce(sum(sum_delta) FILTER (WHERE name = 'c.requests'), 0),
		       coalesce(sum(h_sum), 0), coalesce(sum(h_count), 0),
		       coalesce(telemetry.sum_counts(hist_counts) FILTER (WHERE name = 'c.duration'), '{}')
		  FROM telemetry.metric_points_1m JOIN telemetry.metric_series USING (workspace_id, series_hash)
		 WHERE workspace_id = $1`, []any{workspaceID}, &got.sum, &got.hSum, &count, &buckets)
	for i, n := range buckets {
		got.buckets[i] = uint64(n)
	}
	if uint64(count) != got.count() {
		t.Errorf("h_count is %v, and the buckets hold %d", count, got.count())
	}
	return got
}

// outOfTime tells the limits that an export has for each step from everything else that
// can go wrong with one.
func outOfTime(err error) bool {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		return pgErr.Code == "55P03" || pgErr.Code == "25P03" // the two of pgtelemetry's limitCounterLock
	}
	return errors.Is(err, context.DeadlineExceeded) || errors.Is(err, os.ErrDeadlineExceeded) || errors.Is(err, errOpenTimeout)
}

// The stored sum is what the counters really grew by, whichever instance an export
// reaches and in whatever order: across a restart of the sender, a second copy of
// it that sends under the same name, exports that arrive twice, and a restart of
// every instance. The exports of a workspace take turns, so in a burst this large the
// last ones can run out of time. That is a 503, and a sender repeats what gets one.
func TestCountersAddUpAcrossInstances(t *testing.T) {
	store := openCounters(t)
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	rng := rand.New(rand.NewPCG(1, 2))
	now := time.Now().UTC()

	type sent struct {
		workspace string
		md        pmetric.Metrics
	}
	var exports []sent
	want := map[string]total{}
	for range 2 {
		workspace := newWorkspace(t, store.Store)
		for _, start := range []time.Time{
			now.Add(-4 * time.Minute),  // a process
			now.Add(-3 * time.Minute),  // its second copy, which overlaps with it
			now.Add(-90 * time.Second), // the process after a restart
		} {
			var so total
			for i := range 12 {
				so = so.plus(total{
					sum:     float64(rng.IntN(100)),
					buckets: [3]uint64{rng.Uint64N(9), rng.Uint64N(9), rng.Uint64N(9)},
					hSum:    float64(rng.IntN(50)),
				})
				e := sent{workspace, so.export(start, start.Add(time.Duration(i+1)*7*time.Second))}
				exports = append(exports, e)
				if rng.IntN(4) == 0 {
					exports = append(exports, e)
				}
			}
			want[workspace] = want[workspace].plus(so)
		}
	}
	rng.Shuffle(len(exports), func(i, j int) { exports[i], exports[j] = exports[j], exports[i] })

	for _, half := range [][]sent{exports[:len(exports)/2], exports[len(exports)/2:]} {
		instances := make([]instance, 4)
		for i := range instances {
			instances[i] = store.instance(t, Config{})
		}
		var sending sync.WaitGroup
		for i, e := range half {
			sending.Go(func() {
				for {
					_, err := instances[i%len(instances)].StoreMetrics(ctx, e.workspace, e.md, metering.Usage{})
					if err == nil {
						return
					}
					if !outOfTime(err) || ctx.Err() != nil {
						t.Errorf("store: %v", err)
						return
					}
				}
			})
		}
		sending.Wait()
	}

	for workspace, want := range want {
		if got := store.counted(t, workspace); got != want {
			t.Errorf("%s: stored %+v, want %+v", workspace, got, want)
		}
	}
}

// One counter, each of whose exports reaches another instance than the one before.
func TestCounterRulesAcrossInstances(t *testing.T) {
	store := openCounters(t)
	instances := []instance{store.instance(t, Config{}), store.instance(t, Config{}), store.instance(t, Config{})}
	now := time.Now().UTC()
	at := func(second int) time.Time { return now.Add(time.Duration(second) * time.Second) }
	yesterday := now.Add(-24 * time.Hour)

	type point struct {
		start, at time.Time
		value     uint64
	}
	for _, tc := range []struct {
		name   string
		points []point
		want   uint64
	}{
		{"a new process counts from its start", []point{
			{at(0), at(1), 5}, {at(0), at(2), 12},
		}, 12},
		{"what was counted before obstack knew the process is not new", []point{
			{yesterday, at(1), 1000}, {yesterday, at(2), 1004}, {yesterday, at(3), 1009},
		}, 9},
		{"a restart that names its new start", []point{
			{yesterday, at(1), 1000}, {yesterday, at(2), 1004}, {at(3), at(4), 1500}, {at(3), at(5), 1501},
		}, 1505},
		{"a restart that does not", []point{
			{yesterday, at(1), 1000}, {yesterday, at(2), 1004}, {yesterday, at(3), 3}, {yesterday, at(4), 5},
		}, 9},
		{"an export that arrives late, and one that arrives twice", []point{
			{at(0), at(1), 5}, {at(0), at(3), 12}, {at(0), at(2), 8}, {at(0), at(3), 12}, {at(0), at(4), 13},
		}, 13},
		{"the last export of a process that the next one overtook", []point{
			{at(0), at(1), 5}, {at(3), at(4), 2}, {at(0), at(2), 9}, {at(3), at(5), 4},
		}, 13},
		{"a sender that names no start", []point{
			{time.Time{}, at(1), 100}, {time.Time{}, at(2), 107}, {time.Time{}, at(3), 2},
		}, 9},
		{"a start that is the time of the first point, which says that nobody knows", []point{
			{at(1), at(1), 100}, {at(1), at(2), 107}, {at(1), at(3), 110}, {at(9), at(9), 130}, {at(9), at(10), 131},
		}, 31},
		{"a start that is always the time of the point", []point{
			{at(1), at(1), 100}, {at(2), at(2), 107}, {at(3), at(3), 110},
		}, 10},
	} {
		t.Run(tc.name, func(t *testing.T) {
			workspace := newWorkspace(t, store.Store)
			for i, p := range tc.points {
				so := total{sum: float64(p.value), buckets: [3]uint64{0, p.value, 0}, hSum: float64(2 * p.value)}
				if _, err := instances[i%len(instances)].StoreMetrics(context.Background(), workspace, so.export(p.start, p.at), metering.Usage{}); err != nil {
					t.Fatalf("point %d: %v", i, err)
				}
			}
			want := total{sum: float64(tc.want), buckets: [3]uint64{0, tc.want, 0}, hSum: float64(2 * tc.want)}
			if got := store.counted(t, workspace); got != want {
				t.Errorf("stored %+v, want %+v", got, want)
			}
		})
	}
}

// The running totals of an exponential histogram, whose scale goes down while it runs.
// Each export reaches another instance, and what is stored is every value once.
func TestExponentialCountersAcrossInstances(t *testing.T) {
	store := openCounters(t)
	workspace := newWorkspace(t, store.Store)
	ctx := context.Background()
	instances := []instance{store.instance(t, Config{}), store.instance(t, Config{})}
	start := time.Now().UTC().Add(-4 * time.Minute) // a new workspace counts from five minutes back
	var values []float64
	var scales []int32
	for export := range 8 {
		for i := range 100 {
			values = append(values, math.Exp2(float64((i-50)*(export+1))/14))
		}
		md := pmetric.NewMetrics()
		metric := md.ResourceMetrics().AppendEmpty().ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
		metric.SetName("c.duration")
		hist := metric.SetEmptyExponentialHistogram()
		hist.SetAggregationTemporality(pmetric.AggregationTemporalityCumulative)
		dp := hist.DataPoints().AppendEmpty()
		telemetrytest.Exponential(dp, 160, 20, values)
		stamp(dp, start, start.Add(time.Duration(export+1)*30*time.Second))
		scales = append(scales, dp.Scale())
		// The second time is a sender's repeat: it adds nothing.
		for range 2 {
			if rejected, err := instances[export%2].StoreMetrics(ctx, workspace, md, metering.Usage{}); err != nil || rejected.Total() != 0 {
				t.Fatalf("store: %v, rejected %q", err, rejected.Message())
			}
		}
	}
	if scales[0] < 4 || scales[len(scales)-1] > 2 {
		t.Fatalf("the scales were %v, want some above and some below the stored buckets'", scales)
	}

	var bounds uint64
	var count float64
	var buckets []float64
	store.Read(t, `
		SELECT toUInt64(max(length(bounds))), toFloat64(sum(h_count)), arrayMap(n -> toFloat64(n), sumForEachMerge(hist_counts))
		  FROM obstack.metric_points_1m WHERE workspace_id = ?`, `
		SELECT max(cardinality(bounds)), sum(h_count), telemetry.sum_counts(hist_counts)
		  FROM telemetry.metric_points_1m WHERE workspace_id = $1`, []any{workspace}, &bounds, &count, &buckets)
	var inBuckets float64
	for _, n := range buckets {
		inBuckets += n
	}
	if bounds != 0 || mapping.ExponentialBounds(len(buckets)) == nil {
		t.Errorf("stored %d bounds and %d counts", bounds, len(buckets))
	}
	if count != float64(len(values)) || inBuckets != count {
		t.Errorf("stored a count of %v and %v in the buckets, want %d", count, inBuckets, len(values))
	}
}

// levels is an export without a running total: a gauge, and a sum and a histogram
// that say what changed.
func levels(at time.Time) pmetric.Metrics {
	md := total{sum: 1, buckets: [3]uint64{1, 1, 1}, hSum: 3}.export(at.Add(-time.Minute), at)
	metrics := md.ResourceMetrics().At(0).ScopeMetrics().At(0).Metrics()
	metrics.At(0).Sum().SetAggregationTemporality(pmetric.AggregationTemporalityDelta)
	metrics.At(1).Histogram().SetAggregationTemporality(pmetric.AggregationTemporalityDelta)
	gaugeMetric("c.level", 1, at).ResourceMetrics().MoveAndAppendTo(md.ResourceMetrics())
	return md
}

func (s counterStore) counters(t *testing.T, workspaceID string) (locks, baselines int) {
	t.Helper()
	if err := s.baselines.QueryRow(context.Background(), `
		SELECT (SELECT count(*) FROM `+s.schema+`counter_workspaces WHERE workspace_id = $1),
		       (SELECT count(*) FROM `+s.schema+`counter_baselines WHERE workspace_id = $1)`, workspaceID).Scan(&locks, &baselines); err != nil {
		t.Fatalf("count the counter rows: %v", err)
	}
	return locks, baselines
}

// While one instance is storing the totals of a workspace, only the totals of that
// workspace wait, and then they go by what it stored.
func TestOnlyCountersOfOneWorkspaceTakeTurns(t *testing.T) {
	store := openCounters(t)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	busy, other := newWorkspace(t, store.Store), newWorkspace(t, store.Store)
	w := store.instance(t, Config{})
	send := func(ctx context.Context, workspaceID string, md pmetric.Metrics) error {
		_, err := w.StoreMetrics(ctx, workspaceID, md, metering.Usage{})
		return err
	}
	now := time.Now().UTC()
	if err := send(ctx, busy, total{sum: 5}.export(now, now.Add(time.Second))); err != nil {
		t.Fatal(err)
	}

	// Another instance has stored a total of 8, and has not committed yet.
	tx, err := store.baselines.Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback(context.Background()) //nolint:errcheck // committed below
	for _, sql := range []string{
		"SELECT 1 FROM " + store.schema + "counter_workspaces WHERE workspace_id = $1 FOR UPDATE",
		"UPDATE " + store.schema + "counter_baselines SET value = 8 WHERE workspace_id = $1 AND buckets IS NULL",
	} {
		if _, err := tx.Exec(ctx, sql, busy); err != nil {
			t.Fatal(err)
		}
	}
	// Asked of the server, because a pooler tells its clients another number.
	var holder int
	if err := tx.QueryRow(ctx, "SELECT pg_backend_pid()").Scan(&holder); err != nil {
		t.Fatal(err)
	}
	waiting := make(chan error, 1)
	go func() { waiting <- send(ctx, busy, total{sum: 12}.export(now, now.Add(2*time.Second))) }()
	for blocked := false; !blocked; time.Sleep(5 * time.Millisecond) {
		if err := store.baselines.QueryRow(ctx, `
			SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY (pg_blocking_pids(pid)))`,
			holder).Scan(&blocked); err != nil {
			t.Fatal(err)
		}
	}

	if err := send(ctx, busy, levels(now)); err != nil {
		t.Errorf("gauges and deltas of the same workspace: %v", err)
	}
	if err := send(ctx, other, total{sum: 1}.export(now, now.Add(time.Second))); err != nil {
		t.Errorf("totals of another workspace: %v", err)
	}
	select {
	case err := <-waiting:
		t.Fatalf("the workspace's next total did not wait: %v", err)
	default:
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatal(err)
	}
	if err := <-waiting; err != nil {
		t.Fatalf("the workspace's next total: %v", err)
	}
	if got := store.counted(t, busy).sum; got != 5+1+(12-8) {
		t.Errorf("stored %v, want 10: 5, the delta of 1, and what 12 is more than 8", got)
	}
}

// Whoever sends no running total has nothing to do with any of this.
func TestLevelsAndDeltasKeepNoCounters(t *testing.T) {
	store := openCounters(t)
	workspaceID := newWorkspace(t, store.Store)
	if _, err := store.instance(t, Config{}).StoreMetrics(context.Background(), workspaceID, levels(time.Now()), metering.Usage{}); err != nil {
		t.Fatal(err)
	}
	if got := store.counted(t, workspaceID).sum; got != 1 {
		t.Errorf("stored %v, want 1", got)
	}
	if locks, baselines := store.counters(t, workspaceID); locks != 0 || baselines != 0 {
		t.Errorf("%d lock rows and %d baselines, want none", locks, baselines)
	}
}

// An export that was not stored has moved no baseline, so its retry counts it, and
// only once however often it comes.
func TestCounterRetryAfterARollback(t *testing.T) {
	if !telemetrytest.Postgres() {
		return // the tests below are about ClickHouse's two writes
	}
	store := openCounters(t)
	workspaceID := newWorkspace(t, store.Store)
	cache := mapping.NewSeriesCache(mapping.DefaultSeriesCap)
	now := time.Now().UTC()
	send := func(second int, value float64, with ...func(*pgx.Batch)) error {
		rows, _ := mapping.MetricRows(workspaceID, total{sum: value}.export(now, now.Add(time.Duration(second)*time.Second)), cache)
		return pgtelemetry.StoreTotals(context.Background(), store.PG, workspaceID, rows, with...)
	}
	fail := func(b *pgx.Batch) { b.Queue("SELECT 1 / 0") }

	for _, tc := range []struct {
		second int
		value  float64
		with   []func(*pgx.Batch)
		want   float64
	}{
		{1, 5, []func(*pgx.Batch){fail}, 0},
		{1, 5, nil, 5},
		{2, 9, []func(*pgx.Batch){fail}, 5},
		{2, 9, nil, 9},
		{2, 9, nil, 9},
	} {
		if err := send(tc.second, tc.value, tc.with...); (err != nil) != (tc.with != nil) {
			t.Fatalf("store %v: %v", tc.value, err)
		}
		if got := store.counted(t, workspaceID).sum; got != tc.want {
			t.Errorf("after %v (failing: %v) %v is stored, want %v", tc.value, tc.with != nil, got, tc.want)
		}
	}
}

// The cap and its answer are the same for totals: what is refused has no baseline.
func TestCountersPastTheSeriesCap(t *testing.T) {
	store := openCounters(t)
	workspaceID := newWorkspace(t, store.Store)
	now := time.Now().UTC()
	for second := 1; second <= 2; second++ {
		w := store.instance(t, Config{SeriesCap: func(string) int { return 1 }})
		rejected, err := w.StoreMetrics(context.Background(), workspaceID,
			total{sum: 5, buckets: [3]uint64{1, 0, 0}}.export(now, now.Add(time.Duration(second)*time.Second)), metering.Usage{})
		if err != nil {
			t.Fatal(err)
		}
		if rejected.NewSeries.Count != 1 || rejected.Total() != 1 {
			t.Errorf("export %d: rejected %+v, want the histogram for the cap", second, rejected)
		}
	}
	if got, want := store.counted(t, workspaceID), (total{sum: 5}); got != want {
		t.Errorf("stored %+v, want %+v", got, want)
	}
	if _, baselines := store.counters(t, workspaceID); baselines != 1 {
		t.Errorf("%d baselines, want 1", baselines)
	}
}

// The always-on receiver answers before it stores, and what two of them store is
// still what the counters grew by, in the order in which their batches happen to go
// out.
func TestCountersAddUpAcrossQueuedWriters(t *testing.T) {
	if telemetrytest.Postgres() {
		return
	}
	store := openCounters(t)
	workspaceID := newWorkspace(t, store.Store)
	now := time.Now().UTC()
	writers := []*Writer{store.queued(t), store.queued(t)}
	var want total
	for i := range 40 {
		want = want.plus(total{sum: 3, buckets: [3]uint64{1, 0, 2}, hSum: 5})
		writers[i%2].ConsumeMetrics(context.Background(), workspaceID, want.export(now, now.Add(time.Duration(i+1)*time.Second)))
		if i%8 == 7 {
			time.Sleep(30 * time.Millisecond) // another batch
		}
	}
	for _, w := range writers {
		if err := w.Close(context.Background()); err != nil {
			t.Fatal(err)
		}
	}
	if got := store.counted(t, workspaceID); got != want {
		t.Errorf("stored %+v, want %+v", got, want)
	}
}

// flaky is a ClickHouse that does not open a batch, or that takes one and does not
// say so.
type flaky struct {
	driver.Conn
	away, mute bool
	opened     int
}

func (f *flaky) PrepareBatch(ctx context.Context, query string, opts ...driver.PrepareBatchOption) (driver.Batch, error) {
	f.opened++
	if f.away {
		return nil, errors.New("no answer")
	}
	batch, err := f.Conn.PrepareBatch(ctx, query, opts...)
	return muteBatch{batch, f.mute}, err
}

type muteBatch struct {
	driver.Batch
	mute bool
}

func (b muteBatch) Send() error {
	if err := b.Batch.Send(); err != nil || !b.mute {
		return err
	}
	return context.DeadlineExceeded
}

// Two databases, and either can fail: growth that was certainly not stored comes
// with the next total, and what may have been stored is never sent again.
func TestCountersWhenAStoreFails(t *testing.T) {
	if telemetrytest.Postgres() {
		return // one transaction there: TestCounterRetryAfterARollback
	}
	store := openCounters(t)
	workspaceID := newWorkspace(t, store.Store)
	now := time.Now().UTC()
	w := store.queued(t)
	t.Cleanup(func() { w.Close(context.Background()) })
	conn := &flaky{Conn: w.conn}
	w.conn = conn
	pool := w.baselines.Pool
	closed := accountstest.Pool(t, store.dsn)
	closed.Close()

	so := total{}
	for i, step := range []struct {
		name       string
		away, mute bool
		noPostgres bool
		fails      bool
		want       float64 // of the 10 that every step adds
	}{
		{name: "both answer", want: 10},
		{name: "ClickHouse is away", away: true, fails: true, want: 10},
		{name: "it is back", want: 30},
		{name: "Postgres is away", noPostgres: true, want: 30},
		{name: "it is back too", want: 50},
		{name: "ClickHouse stores a batch and does not say so", mute: true, want: 60},
		{name: "and the next one", want: 70},
	} {
		so = so.plus(total{sum: 10})
		conn.away, conn.mute, conn.opened = step.away, step.mute, 0
		w.baselines.Pool = pool
		if step.noPostgres {
			w.baselines.Pool = closed
		}
		rows, _ := mapping.MetricRows(workspaceID, so.export(now, now.Add(time.Duration(i+1)*time.Second)), w.seriesCache)
		if err := w.insertTotals(context.Background(), rows); (err != nil) != step.fails {
			t.Errorf("%s: error %v, want one: %v", step.name, err, step.fails)
		}
		w.sending <- struct{}{} // it is done
		<-w.sending
		if got := store.counted(t, workspaceID).sum; got != step.want {
			t.Errorf("%s: %v stored, want %v", step.name, got, step.want)
		}
		if conn.opened != 1 {
			t.Errorf("%s: %d inserts, want 1", step.name, conn.opened)
		}
	}
}

// slowTurn is a ClickHouse whose batch gets its first row when the export's time is up.
type slowTurn struct {
	driver.Conn
	expire func()
}

func (s slowTurn) PrepareBatch(ctx context.Context, query string, opts ...driver.PrepareBatchOption) (driver.Batch, error) {
	batch, err := s.Conn.PrepareBatch(ctx, query, opts...)
	return expiring{batch, s.expire}, err
}

type expiring struct {
	driver.Batch
	expire func()
}

func (b expiring) Append(v ...any) error {
	b.expire()
	return b.Batch.Append(v...)
}

// An export can wait for its turn until its time is almost up. Its baselines have moved
// by then, so no retry finds the growth again: its rows still have to be stored.
func TestCountersOfAnExportThatWaited(t *testing.T) {
	if telemetrytest.Postgres() {
		return // rows and baselines are one transaction there
	}
	store := openCounters(t)
	workspaceID := newWorkspace(t, store.Store)
	d := store.instance(t, Config{}).(*Direct)
	ctx, expire := context.WithCancel(context.Background())
	var conn driver.Conn = slowTurn{*d.conn.Load(), expire}
	d.conn.Store(&conn)

	now := time.Now().UTC()
	rows, _ := mapping.MetricRows(workspaceID, total{sum: 10}.export(now, now.Add(time.Second)), mapping.NewSeriesCache(mapping.DefaultSeriesCap))
	if err := d.storeTotals(ctx, rows); err != nil {
		t.Errorf("store: %v", err)
	}
	if got := store.counted(t, workspaceID).sum; got != 10 {
		t.Errorf("%v stored, want 10", got)
	}
	// One whose time is up before anything has changed is not stored, and its retry is.
	rows, _ = mapping.MetricRows(workspaceID, total{sum: 15}.export(now, now.Add(2*time.Second)), mapping.NewSeriesCache(mapping.DefaultSeriesCap))
	if err := d.storeTotals(ctx, rows); !errors.Is(err, context.Canceled) {
		t.Errorf("store with no time left: %v, want that it was cancelled", err)
	}
	if err := d.storeTotals(context.Background(), rows); err != nil {
		t.Errorf("the retry: %v", err)
	}
	if got := store.counted(t, workspaceID).sum; got != 15 {
		t.Errorf("%v stored after the retry, want 15", got)
	}
}

// The time of an export can also be up while Postgres commits the baselines. Leaving
// would not stop that, and the growth would be in neither place.
func TestCountersOfASlowCommit(t *testing.T) {
	if telemetrytest.Postgres() {
		return // rows and baselines are one transaction there
	}
	store := openCounters(t)
	workspaceID := newWorkspace(t, store.Store)
	d := store.instance(t, Config{}).(*Direct)
	arrived, release := accountstest.HoldCommits(t, store.dsn, "counter_baselines")
	now := time.Now().UTC()
	rows, _ := mapping.MetricRows(workspaceID, total{sum: 10}.export(now, now.Add(time.Second)), mapping.NewSeriesCache(mapping.DefaultSeriesCap))

	ctx, expire := context.WithCancel(context.Background())
	stored := make(chan error, 1)
	go func() { stored <- d.storeTotals(ctx, slices.Clone(rows)) }()
	arrived()
	expire()
	time.Sleep(20 * time.Millisecond) // for whoever leaves on that
	release()
	err := <-stored
	if err != nil {
		// Its sender comes back.
		if err := d.storeTotals(context.Background(), rows); err != nil {
			t.Fatalf("the retry: %v", err)
		}
	}
	if got := store.counted(t, workspaceID).sum; got != 10 {
		t.Errorf("%v stored, want 10; the export's error: %v", got, err)
	}
}
