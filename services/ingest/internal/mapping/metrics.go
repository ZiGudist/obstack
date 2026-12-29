// Metric mapping (D363 packet §1, amended D375–D378). This file turns a
// decoded OTLP metrics payload into obstack.metric_points rows, per the D363
// DDL packet's binding design (implemented verbatim; deviations escalate to
// the advisor).
//
// # Series identity (D8, packet §1, amended D375/D378)
//
// A series is identified by (name, series_hash) where
//
//	series_hash = sipHash64(name ‖ type ‖ service ‖ sorted KVs of
//	              mapUpdate(resource_attrs, point_attrs))
//
// computed here, at ingest, never at query time. D375: the hash is OTLP
// stream identity, so the FULL attribute picture feeds it — resource
// attributes merged with the point's own, point attributes winning any key
// collision (mapUpdate(map1, map2): map2 overrides map1 for shared keys,
// exactly mirroring ClickHouse's mapUpdate so the Go and SQL sides of the
// merged label set agree by construction). workspace_id still does not need
// to be baked in — it is already a leading ORDER BY column. D378: type joins
// the hash too, so a name emitted as both a gauge and a sum (dual emission)
// is honestly two series, never a silent merge.
//
// The RAW table still stores attributes and resource_attributes as two
// separate maps (OTLP fidelity, D375) — the merge above exists only to
// compute the hash, never the stored columns.
//
// # Delta normalization (D363 packet §1)
//
// Every row obstack stores is DELTA, but a row leaves this file as the sender's
// number. A cumulative monotonic sum and a cumulative histogram are marked
// Cumulative: they still hold the total since StartTime, and whoever stores them
// first takes the difference to the total before, with counters.go and the
// baselines that all receivers share. Everything else is stored as it is:
//
//   - gauges — a gauge has no "since last report" to normalize;
//   - cumulative sums that are not monotonic (a queue's length, open connections).
//     Such a value is a level, a drop in it is not a reset, and the readers know a
//     level by the type gauge — so that is the type it is stored and hashed under;
//   - sums and histograms of delta temporality, which already carry a per-window
//     value.
//
// A summary has no type of its own here: its count and its sum are running totals
// like the ones above, and each of its quantiles is a gauge (summaryRows). An
// exponential histogram has none either: it is a histogram, with the buckets of
// exponential.go.
//
// h_min/h_max are never delta'd (there is no subtraction that turns two
// extrema into a third one that means anything) — they pass through the raw
// data point's Min()/Max(), which the 1m rollup then reduces with its own
// min()/max() aggregate combinators.
//
// # Cardinality and admission (D363 packet §2, amended D376)
//
// SeriesCache keys every point by (workspace, series), which makes it the
// per-workspace active-series count that gates the workspace's cap: every code
// path below registers its series. D376: admission happens INSIDE
// MetricRows, not downstream — a point on a series the cache does not yet
// know, arriving while the workspace is already at cap, is dropped whole and
// RETURNED in Rejected, like every other point that gets no row for a reason the
// sender can change. The consumer tells the sender, and meters the count through
// receive's countDrop, which is the only place both drop surfaces (the Prometheus
// counter and the workspace's api_key_health columns) fire from one call site.
// Mapping cannot fire it itself: the health leg needs the API key identity,
// which this package never sees.
// An established series — one that was admitted today — is ALWAYS admitted, cap or
// no cap (deterministic, no flapping); a rejected series allocates NO cache entry
// (binding) — a workspace stuck at cap costs nothing beyond the cap itself.
//
// The cap can fall, because it is the plan's. What was admitted today then goes on
// until the UTC day ends, and from 00:00 only as many as the new cap takes: whichever
// come first, as on every other day and in a receiver that has just started.
//
// Boot reconciliation (T4's job, across process restarts) calls Seed with the
// hashes obstack.metric_series already considers active — those become
// established immediately, so the cap can never reject a series this process
// simply has not seen yet.
//
// A data point carrying more than maxPointAttrs attributes is dropped whole
// (ReasonMapping, not ReasonCardinality — the attribute limit and the series
// cap are different guards): a partial attribute set would corrupt the
// series identity it is meant to describe.
//
// # Activity window (D377, clock ruled D380)
//
// Every cache entry carries lastSeen, set/refreshed at admission with the
// CACHE'S clock — ingest wall-clock (SeriesCache.Now, server time.Now() in
// production), full stop (D380). The producer-supplied point timestamp never
// drives lastSeen, ActiveCount, the cap check, or reap: a cap whose clock the
// sender controls is not a cap — a backdated stream would otherwise buy
// itself an exemption from the very guard it is supposed to trip. This is
// deliberately NOT the same "last_seen" obstack.metric_series shows after the
// write — that stored column keeps the point's own timestamp (a fact about
// the data, D13/D379); the two serve different purposes and are allowed to
// disagree. Boot Seed still reads that stored column's hashes (unchanged),
// stamping them with the cache's own Now() when it loads them, same as any
// other admission.
//
// ActiveCount counts entries whose lastSeen falls within the current UTC
// day, matching packet §2's "active = last_seen within the current UTC day"
// exactly (including for the cap check itself: a series idle since
// yesterday, still resident, does not occupy today's cap even though it has
// not been evicted yet). Entries idle more than 24h are evicted — reaped
// once per MetricRows call for the workspace being processed, before
// admission is decided for that export's points — bounding memory to
// roughly a day's worth of activity per workspace rather than everything a
// workspace has ever emitted.
//
// # Scaling seam (packet §1, recorded not silent)
//
// SeriesCache state lives in one process's memory. The writers read the store's
// active series into it every minute, so each replica counts what the others have
// admitted, up to a minute late: with several, a workspace that sends many new series
// within a minute can go over its cap by that much. Running totals do not depend on
// it.
package mapping

import (
	"bytes"
	"encoding/binary"
	"maps"
	"math"
	"math/bits"
	"slices"
	"strconv"
	"sync"
	"time"

	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/pmetric"
)

// Type values, matching the Enum8 in 0005_metrics.sql.
const (
	MetricTypeGauge     = "gauge"
	MetricTypeSum       = "sum"
	MetricTypeHistogram = "histogram"
)

// maxPointAttrs is the D363 §2 attribute-count guard.
const maxPointAttrs = 64

// maxBuckets is how many a histogram may have. They are added up over time for all
// workspaces together, and a point of a few bytes can have millions. Senders have 15 by
// default, and an exponential histogram is stored with 467.
const maxBuckets = 1_000

// MetricRow is one row of obstack.metric_points. Field order is the writer's
// business; this struct is addressed by name.
type MetricRow struct {
	WorkspaceID string
	Name        string
	Type        string // MetricTypeGauge | MetricTypeSum | MetricTypeHistogram
	Unit        string
	Service     string
	SeriesHash  uint64
	Timestamp   time.Time
	Value       float64 // a gauge's or a sum's | 0 for histograms
	IsMonotonic bool

	Bounds       []float64 // histograms only; len = len(BucketCounts) - 1, or none (ExponentialBounds)
	BucketCounts []uint64  // histograms only
	HSum         float64
	HCount       uint64
	HMin         float64
	HMax         float64

	Attributes         map[string]string
	ResourceAttributes map[string]string

	// Cumulative marks a sum or histogram that still holds the total since
	// StartTime, for Counters.Deltas to take the difference of.
	Cumulative bool
	StartTime  time.Time
	// KeptBack marks one that is no row, whatever it grew: see the constant.
	KeptBack bool

	shape *expShape // an exponential histogram's
}

// KeptBack is a key in the metadata of a cumulative sum whose sender does not know
// yet whether it is a counter. (Prometheus tells the types once a minute, apart from
// the values.) Its points only say where counting begins, for a series that has no
// baseline: once it turns out to be a counter, the growth since then is counted. They
// have no row and take no place under the cap. OTLP's exporters never set it.
const KeptBack = "obstack.kept_back"

// WithoutBuckets is a key in the metadata of an exponential histogram whose points
// came in a form that its buckets are not read from. They are refused. OTLP's
// exporters never set it.
const WithoutBuckets = "obstack.without_buckets"

// MetricRows maps a decoded metrics payload to obstack.metric_points rows, those of
// running totals marked Cumulative, and enforces the workspace's cap at admission
// (D376). A data point that cannot
// be mapped is dropped and counted here (D6), same posture as SpanRows — one
// bad point does not cost the rest of the export.
//
// rejected holds the points that have no row, for the sender to be told. The ones
// the cap rejected (D376) are not counted here because a cardinality drop has two
// surfaces — the Prometheus counter and the workspace's
// api_key_health.dropped_cardinality column — and the health one needs the API
// key identity this package never sees; the consumer fires both from receive's
// single countDrop call site.
func MetricRows(workspaceID string, md pmetric.Metrics, cache *SeriesCache) (rows []MetricRow, rejected Rejected) {
	cache.reap(workspaceID)
	rejected.SeriesCap = cache.capOf(workspaceID)
	rows = make([]MetricRow, 0, md.DataPointCount())
	room := maxExpPoints
	for _, rm := range md.ResourceMetrics().All() {
		res := mapResource(rm.Resource().Attributes())
		res.series = newSeriesOf(res)
		res.attributes = clipNames(res.attributes)
		for _, sm := range rm.ScopeMetrics().All() {
			for _, metric := range sm.Metrics().All() {
				switch metric.Type() {
				case pmetric.MetricTypeGauge:
					rows = append(rows, gaugeRows(workspaceID, res, metric, metric.Gauge().DataPoints(), cache, &rejected)...)
				case pmetric.MetricTypeSum:
					rows = append(rows, sumRows(workspaceID, res, metric, cache, &rejected)...)
				case pmetric.MetricTypeHistogram:
					rows = append(rows, histogramRows(workspaceID, res, metric, cache, &rejected)...)
				case pmetric.MetricTypeSummary:
					rows = append(rows, summaryRows(workspaceID, res, metric, cache, &rejected)...)
				case pmetric.MetricTypeExponentialHistogram:
					rows = append(rows, exponentialRows(workspaceID, res, metric, &room, cache, &rejected)...)
				}
			}
		}
	}
	// Last, because a series is hashed whole: two that differ only after the cut stay two.
	for i := range rows {
		r := &rows[i]
		r.Name, r.Unit, r.Attributes = clipName(r.Name), clipName(r.Unit), clipNames(r.Attributes)
	}
	return rows, rejected
}

// dataPoint is what baseRow reads of a point, whichever type it is.
type dataPoint interface {
	Attributes() pcommon.Map
	Timestamp() pcommon.Timestamp
	Flags() pmetric.DataPointFlags
}

// baseRow builds the columns common to every point regardless of temperament:
// identity (series_hash, D375/D378), the promoted resource columns, and the
// point's own attribute Map. ok is false when the point gives no row:
//
//   - it is flagged "no recorded value": its series has stopped, and the zero in it
//     is not a reading. Nothing is lost with it, so it is not a rejected point; it
//     touches no baseline and takes no place under the cap;
//   - it carries more than maxPointAttrs attributes (D363 §2) — dropped whole and
//     counted, because a partial attribute set would corrupt the series it belongs
//     to;
//   - its time is too long ago or too far ahead (RejectedTimes); without one it is in
//     1970.
func baseRow(workspaceID string, res resource, metric pmetric.Metric, mtype string, dp dataPoint, rejected *Rejected) (row MetricRow, hash uint64, ok bool) {
	if dp.Flags().NoRecordedValue() {
		return MetricRow{}, 0, false
	}
	attrs := dp.Attributes()
	if attrs.Len() > maxPointAttrs {
		rejected.Attributes.add(metric.Name(), 1)
		return MetricRow{}, 0, false
	}
	if rejected.PointTimes.refuses(metric.Name(), dp.Timestamp()) {
		return MetricRow{}, 0, false
	}
	pointAttrs := flattenAttributes(attrs)
	hash = res.series.hash(metric.Name(), mtype, pointAttrs)
	row = MetricRow{
		WorkspaceID:        workspaceID,
		Name:               metric.Name(),
		Type:               mtype,
		Unit:               metric.Unit(),
		Service:            res.service,
		SeriesHash:         hash,
		Timestamp:          dp.Timestamp().AsTime(),
		Attributes:         pointAttrs,
		ResourceAttributes: res.attributes,
	}
	return row, hash, true
}

// gaugeRows passes every point through untouched (a gauge has no "since last
// report" to normalize) — it still touches the cache so the series is
// admitted and counts toward the workspace's active-series total. dps are the
// metric's: a gauge's, or those of a sum that is a level (sumRows).
func gaugeRows(workspaceID string, res resource, metric pmetric.Metric, dps pmetric.NumberDataPointSlice, cache *SeriesCache, rejected *Rejected) []MetricRow {
	rows := make([]MetricRow, 0, dps.Len())
	for _, dp := range dps.All() {
		row, hash, ok := baseRow(workspaceID, res, metric, MetricTypeGauge, dp, rejected)
		if !ok {
			continue
		}
		if !cache.touch(workspaceID, hash, rejected.SeriesCap) {
			rejected.NewSeries.add(metric.Name(), 1)
			continue
		}
		row.Value = numberValue(dp)
		rows = append(rows, row)
	}
	return rows
}

// sumRows maps a sum. One that is cumulative and can go down is stored as the gauge
// it is.
func sumRows(workspaceID string, res resource, metric pmetric.Metric, cache *SeriesCache, rejected *Rejected) []MetricRow {
	sum := metric.Sum()
	dps := sum.DataPoints()
	cumulative := sum.AggregationTemporality() == pmetric.AggregationTemporalityCumulative
	if cumulative && !sum.IsMonotonic() {
		return gaugeRows(workspaceID, res, metric, dps, cache, rejected)
	}
	_, keptBack := metric.Metadata().Get(KeptBack)
	keptBack = keptBack && cumulative
	rows := make([]MetricRow, 0, dps.Len())
	for _, dp := range dps.All() {
		row, hash, ok := baseRow(workspaceID, res, metric, MetricTypeSum, dp, rejected)
		if !ok {
			continue
		}
		if !keptBack && !cache.touch(workspaceID, hash, rejected.SeriesCap) {
			rejected.NewSeries.add(metric.Name(), 1)
			continue
		}
		row.IsMonotonic = sum.IsMonotonic()
		row.Value = numberValue(dp)
		row.Cumulative, row.StartTime, row.KeptBack = cumulative, dp.StartTimestamp().AsTime(), keptBack
		rows = append(rows, row)
	}
	return rows
}

// histogramPoint is what the two kinds of histogram have in common. Only their
// buckets differ.
type histogramPoint interface {
	dataPoint
	StartTimestamp() pcommon.Timestamp
	Count() uint64
	Sum() float64
	HasMin() bool
	Min() float64
	HasMax() bool
	Max() float64
}

// histogramRow is the row of a histogram's point without its buckets. h_min/h_max are
// the raw data point's extrema, reduced by the 1m rollup's own min()/max() combinators.
func histogramRow(workspaceID string, res resource, metric pmetric.Metric, hashType string, dp histogramPoint, cumulative bool, cache *SeriesCache, rejected *Rejected) (row MetricRow, ok bool) {
	row, hash, ok := baseRow(workspaceID, res, metric, hashType, dp, rejected)
	if !ok {
		return row, false
	}
	if !cache.touch(workspaceID, hash, rejected.SeriesCap) {
		rejected.NewSeries.add(metric.Name(), 1)
		return row, false
	}
	row.Type = MetricTypeHistogram
	row.HSum = dp.Sum()
	row.HCount = dp.Count()
	if dp.HasMin() {
		row.HMin = dp.Min()
	}
	if dp.HasMax() {
		row.HMax = dp.Max()
	}
	row.Cumulative, row.StartTime = cumulative, dp.StartTimestamp().AsTime()
	return row, true
}

// histogramRows maps a histogram with explicit buckets.
func histogramRows(workspaceID string, res resource, metric pmetric.Metric, cache *SeriesCache, rejected *Rejected) []MetricRow {
	hist := metric.Histogram()
	dps := hist.DataPoints()
	rows := make([]MetricRow, 0, dps.Len())
	cumulative := hist.AggregationTemporality() == pmetric.AggregationTemporalityCumulative
	for _, dp := range dps.All() {
		if max(dp.BucketCounts().Len(), dp.ExplicitBounds().Len()) > maxBuckets {
			rejected.Buckets.add(metric.Name(), 1)
			continue
		}
		if row, ok := histogramRow(workspaceID, res, metric, MetricTypeHistogram, dp, cumulative, cache, rejected); ok {
			row.Bounds = dp.ExplicitBounds().AsRaw()
			row.BucketCounts = dp.BucketCounts().AsRaw()
			if !cumulative { // Deltas does it for a total
				row.dropLoneBucket()
			}
			rows = append(rows, row)
		}
	}
	return rows
}

// dropLoneBucket leaves out the bucket of a histogram without bounds, which has
// everything in it and says no more than the count. Added up with exponential
// histograms, whose rows have no bounds either, it would be taken for values of zero.
func (r *MetricRow) dropLoneBucket() {
	if len(r.BucketCounts) == 1 {
		r.BucketCounts = nil
	}
}

// exponentialType is what an exponential histogram's series are hashed under. A
// service can send a metric as both kinds of histogram, for example while a new version
// of it replaces the old one, and the counts of the two cannot be in one row.
const exponentialType = "exponential histogram"

// exponentialRows maps an exponential histogram, whose rows have the buckets of
// exponential.go. room is how many more of them the export may have.
func exponentialRows(workspaceID string, res resource, metric pmetric.Metric, room *int, cache *SeriesCache, rejected *Rejected) []MetricRow {
	hist := metric.ExponentialHistogram()
	dps := hist.DataPoints()
	if _, ok := metric.Metadata().Get(WithoutBuckets); ok {
		rejected.Unsupported.add(metric.Name(), dps.Len())
		return nil
	}
	var rows []MetricRow
	cumulative := hist.AggregationTemporality() == pmetric.AggregationTemporalityCumulative
	for _, dp := range dps.All() {
		if *room == 0 {
			rejected.Exponential.add(metric.Name(), 1)
			continue
		}
		if row, ok := histogramRow(workspaceID, res, metric, exponentialType, dp, cumulative, cache, rejected); ok {
			row.BucketCounts, row.shape = expCounts(dp)
			rows = append(rows, row)
			*room--
		}
	}
	return rows
}

// summaryType is what a summary's series are hashed under, in place of the type that
// they are stored as. A sender can have a counter of its own that is called like a
// summary's count, and one baseline for both would count neither right.
const summaryType = "summary"

// summaryRows stores a summary in the way Prometheus shows one: the counters
// <name>_count and <name>_sum, which OTLP defines as running totals, and for each
// quantile the gauge <name> with the attribute "quantile". A quantile is NaN when
// nothing was observed lately, and then has no row.
//
// To the sender and to usage, all of it is the one point that was sent. At the
// series cap that point is rejected when any series of it is, and those that are
// established are stored all the same.
func summaryRows(workspaceID string, res resource, metric pmetric.Metric, cache *SeriesCache, rejected *Rejected) []MetricRow {
	dps := metric.Summary().DataPoints()
	rows := make([]MetricRow, 0, 2*dps.Len())
	for _, dp := range dps.All() {
		base, _, ok := baseRow(workspaceID, res, metric, summaryType, dp, rejected)
		if !ok {
			continue
		}
		full := false
		for _, row := range summaryPoint(base, dp) {
			row.SeriesHash = res.series.hash(row.Name, summaryType, row.Attributes)
			if !cache.touch(workspaceID, row.SeriesHash, rejected.SeriesCap) {
				full = true
				continue
			}
			rows = append(rows, row)
		}
		if full {
			rejected.NewSeries.add(metric.Name(), 1)
		}
	}
	return rows
}

// summaryPoint is base once for each number in the point.
func summaryPoint(base MetricRow, dp pmetric.SummaryDataPoint) []MetricRow {
	count := base
	count.Name, count.Type, count.Unit = base.Name+"_count", MetricTypeSum, "" // of observations
	count.Value, count.IsMonotonic = float64(dp.Count()), true
	count.Cumulative, count.StartTime = true, dp.StartTimestamp().AsTime()

	sum := count
	sum.Name, sum.Unit, sum.Value = base.Name+"_sum", base.Unit, dp.Sum()

	rows := []MetricRow{count, sum}
	for _, q := range dp.QuantileValues().All() {
		if math.IsNaN(q.Value()) {
			continue
		}
		row := base
		row.Type, row.Value = MetricTypeGauge, q.Value()
		row.Attributes = maps.Clone(base.Attributes)
		row.Attributes["quantile"] = strconv.FormatFloat(q.Quantile(), 'g', -1, 64)
		rows = append(rows, row)
	}
	return rows
}

// numberValue reads a NumberDataPoint's value regardless of which of the two
// OTLP wire representations it arrived in.
func numberValue(dp pmetric.NumberDataPoint) float64 {
	switch dp.ValueType() {
	case pmetric.NumberDataPointValueTypeDouble:
		return dp.DoubleValue()
	case pmetric.NumberDataPointValueTypeInt:
		return float64(dp.IntValue())
	default:
		return 0
	}
}

// DefaultSeriesCap is the D363 §2 cardinality cap: 25,000 active series per workspace,
// sized to cover a mid-size k8s cluster's metrics volume with headroom while still
// catching a label-explosion bug within minutes. It is what a workspace has where no
// plan applies, and what a plan takes until its row says otherwise (`plans.series_limit`,
// 0023): the hosted free plan's says less, and Scale's says more.
const DefaultSeriesCap = 25_000

// LargestPlanCap is what the largest plan takes, which is Scale (0027). It stands in for
// a plan that could not be read, and bounds what is kept for a workspace on any plan.
const LargestPlanCap = 50_000

// SeriesCache knows the series that each workspace has sent lately, and is where the
// cap on them is admitted (D376). See the package doc's "Cardinality and
// admission" and "Activity window" sections for the full contract.
type SeriesCache struct {
	mu   sync.Mutex
	cap  int
	byWS map[string]*workspaceSeries

	// CapOf is a workspace's own cap, asked once per export, so that a plan that changes
	// is in force without a restart. Nil gives every workspace the one of NewSeriesCache.
	CapOf func(workspaceID string) int

	// Now returns the current time. A field, not a direct time.Now() call, so
	// the D377 24h idle-eviction and current-UTC-day active window are
	// testable without waiting a day. NewSeriesCache sets it to time.Now;
	// tests may override it.
	Now func() time.Time
}

type workspaceSeries struct {
	// lastSeen is when each series was last seen, by the cache's own ingest wall-clock
	// (D380), never by the point's timestamp.
	lastSeen map[uint64]time.Time
	// active counts the ones last seen on day or later. A workspace at its cap asks
	// for every point that it sends, and counting them each time holds the lock that
	// all workspaces share.
	active int
	day    time.Time
}

// see records a series as seen now.
func (s *workspaceSeries) see(hash uint64, now time.Time) {
	if s.countActive(now); s.lastSeen[hash].Before(s.day) {
		s.active++
	}
	s.lastSeen[hash] = now
}

// countActive is how many series were last seen on now's day in UTC.
func (s *workspaceSeries) countActive(now time.Time) int {
	if today := startOfUTCDay(now); !today.Equal(s.day) {
		s.day, s.active = today, 0
		for _, lastSeen := range s.lastSeen {
			if !lastSeen.Before(today) {
				s.active++
			}
		}
	}
	return s.active
}

// NewSeriesCache returns an empty, ready-to-use cache admitting at most cap
// active series per workspace (D376). One instance is shared for the ingest
// process's lifetime.
func NewSeriesCache(cap int) *SeriesCache {
	return &SeriesCache{
		cap:  cap,
		byWS: make(map[string]*workspaceSeries),
		Now:  time.Now,
	}
}

func (c *SeriesCache) capOf(workspaceID string) int {
	if c.CapOf != nil {
		return c.CapOf(workspaceID)
	}
	return c.cap
}

// ActiveCount returns the number of series observed for workspaceID whose
// lastSeen falls within the current UTC day (packet §2's definition of
// "active", exactly) — the same number the cap is admitted against.
func (c *SeriesCache) ActiveCount(workspaceID string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.workspaceLocked(workspaceID).countActive(c.Now())
}

func startOfUTCDay(t time.Time) time.Time {
	t = t.UTC()
	return time.Date(t.Year(), t.Month(), t.Day(), 0, 0, 0, 0, time.UTC)
}

// reap drops entries idle more than 24h (D377) so an abandoned series' slot
// frees up rather than permanently occupying the cap. Called once per
// MetricRows export for the workspace being processed, before admission is
// decided for any of that export's points.
func (c *SeriesCache) reap(workspaceID string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	ws := c.byWS[workspaceID]
	if ws == nil {
		return
	}
	now := c.Now()
	ws.countActive(now) // none that goes is counted from here on
	cutoff := now.Add(-24 * time.Hour)
	for hash, lastSeen := range ws.lastSeen {
		if lastSeen.Before(cutoff) {
			delete(ws.lastSeen, hash)
		}
	}
}

// Seed loads a workspace's already-established series into the cache — T4's
// boot reconciliation from obstack.metric_series (packet §2: the hashes with
// last_seen >= today). Seeded hashes become established immediately: D376's
// cap can never reject a series that predates this process, and they count
// toward ActiveCount right away. A hash already present is left alone, unless it
// was last seen here before today.
func (c *SeriesCache) Seed(workspaceID string, hashes []uint64) {
	c.mu.Lock()
	defer c.mu.Unlock()
	ws := c.workspaceLocked(workspaceID)
	now := c.Now()
	today := startOfUTCDay(now)
	for _, h := range hashes {
		if ws.lastSeen[h].Before(today) {
			ws.see(h, now)
		}
	}
}

func (c *SeriesCache) workspaceLocked(workspaceID string) *workspaceSeries {
	ws := c.byWS[workspaceID]
	if ws == nil {
		ws = &workspaceSeries{lastSeen: make(map[uint64]time.Time)}
		c.byWS[workspaceID] = ws
	}
	return ws
}

// touch implements D376: an established series (admitted today) is always admitted
// again, cap or no cap, and has its lastSeen refreshed to the cache's ingest wall-clock
// (c.Now(), D380 — never a caller-supplied time); any other is admitted only while the
// workspace's active count is under cap — and if rejected, allocates NO entry (binding).
func (c *SeriesCache) touch(workspaceID string, seriesHash uint64, cap int) (admitted bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	ws, now := c.workspaceLocked(workspaceID), c.Now()
	if active := ws.countActive(now); active >= cap && ws.lastSeen[seriesHash].Before(ws.day) {
		return false
	}
	ws.see(seriesHash, now)
	return true
}

// seriesOf hashes the series of one resource's points. Its attributes are put in order
// once: to merge and sort them again for each point took most of the time of an export with
// a large resource.
type seriesOf struct {
	service  string
	resource [][2]string // name and value, by name
	buf      bytes.Buffer
}

func newSeriesOf(res resource) *seriesOf {
	s := &seriesOf{service: res.service, resource: make([][2]string, 0, len(res.attributes))}
	for _, name := range slices.Sorted(maps.Keys(res.attributes)) {
		s.resource = append(s.resource, [2]string{name, res.attributes[name]})
	}
	return s
}

// hash implements the D363 §1 series identity, amended D375/D378: sipHash64 over
// the metric name, its type, its service, and the sorted KVs of
// mapUpdate(resourceAttrs, pointAttrs) — a point's attribute wins over the
// resource's of the same name, as in ClickHouse's mapUpdate — and never
// workspace_id (already a leading ORDER BY column). Fields are length-prefixed
// so no concatenation of two different (name, type, service, attrs) tuples can
// produce the same bytes.
func (s *seriesOf) hash(name, mtype string, point map[string]string) uint64 {
	s.buf.Reset()
	writeField(&s.buf, name)
	writeField(&s.buf, mtype)
	writeField(&s.buf, s.service)
	own := slices.Sorted(maps.Keys(point))
	writeOwn := func() {
		writeField(&s.buf, own[0])
		writeField(&s.buf, point[own[0]])
		own = own[1:]
	}
	for _, of := range s.resource {
		for len(own) > 0 && own[0] < of[0] {
			writeOwn()
		}
		if len(own) > 0 && own[0] == of[0] {
			writeOwn()
			continue
		}
		writeField(&s.buf, of[0])
		writeField(&s.buf, of[1])
	}
	for len(own) > 0 {
		writeOwn()
	}
	return sipHash64(0, 0, s.buf.Bytes())
}

func writeField(buf *bytes.Buffer, s string) {
	var lenBuf [4]byte
	binary.LittleEndian.PutUint32(lenBuf[:], uint32(len(s)))
	buf.Write(lenBuf[:])
	buf.WriteString(s)
}

// sipHash64 is SipHash-2-4 (Aumasson & Bernstein), 64-bit output. obstack has
// no cross-process or cross-language contract on this value — D8: computed
// once, at ingest, and never recomputed anywhere else, including ClickHouse —
// so a fixed zero key is deliberate: series_hash only has to be stable and
// well distributed across this function's own calls, not portable to another
// implementation of "sipHash64".
func sipHash64(k0, k1 uint64, data []byte) uint64 {
	v0 := k0 ^ 0x736f6d6570736575
	v1 := k1 ^ 0x646f72616e646f6d
	v2 := k0 ^ 0x6c7967656e657261
	v3 := k1 ^ 0x7465646279746573

	round := func() {
		v0 += v1
		v1 = bits.RotateLeft64(v1, 13)
		v1 ^= v0
		v0 = bits.RotateLeft64(v0, 32)
		v2 += v3
		v3 = bits.RotateLeft64(v3, 16)
		v3 ^= v2
		v0 += v3
		v3 = bits.RotateLeft64(v3, 21)
		v3 ^= v0
		v2 += v1
		v1 = bits.RotateLeft64(v1, 17)
		v1 ^= v2
		v2 = bits.RotateLeft64(v2, 32)
	}

	n := len(data)
	end := n - n%8
	for i := 0; i < end; i += 8 {
		m := binary.LittleEndian.Uint64(data[i : i+8])
		v3 ^= m
		round()
		round()
		v0 ^= m
	}

	last := uint64(n) << 56
	for i, b := range data[end:] {
		last |= uint64(b) << (8 * uint(i))
	}
	v3 ^= last
	round()
	round()
	v0 ^= last

	v2 ^= 0xff
	round()
	round()
	round()
	round()

	return v0 ^ v1 ^ v2 ^ v3
}
