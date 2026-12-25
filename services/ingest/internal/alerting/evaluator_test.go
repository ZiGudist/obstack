package alerting

import (
	"encoding/json"
	"fmt"
	"math"
	"math/rand/v2"
	"os"
	"slices"
	"testing"
	"time"

	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/pmetric"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/telemetrytest"
)

// Hermetic half of T4 (the metrics.test.ts / retention_test.go posture):
// nothing here needs a server. The state machine and the eval legs are proven
// against real stores in integration_test.go.

// ---- the histogram quantile, pinned to the TS half's own fixtures ----------
//
// `histogramQuantile` is a PORT of apps/web/src/server/queries/metrics.ts's
// function of the same name: the alerting leg finalizes a histogram's merged
// bucket counts in Go, where the TS query layer finalizes the identical state
// for a chart. Nothing makes the two agree by construction, so the cases below
// are metrics.test.ts's own known distribution and expected values, copied
// verbatim — a drift on either side turns one of the two suites red.
var (
	knownBounds = []float64{0, 10, 20, 30, 40}
	knownCounts = []float64{0, 10, 10, 10, 10, 0}
)

func TestHistogramQuantileMatchesTheContractFixtures(t *testing.T) {
	for _, tc := range []struct {
		name   string
		bounds []float64
		counts []float64
		q      float64
		want   float64
		ok     bool
	}{
		{"p50 of a uniform distribution", knownBounds, knownCounts, 0.5, 20, true},
		{"p90 interpolates inside its bucket", knownBounds, knownCounts, 0.9, 36, true},
		{"p25 lands exactly on a bucket edge", knownBounds, knownCounts, 0.25, 10, true},
		{"p12.5 lands halfway through a bucket", knownBounds, knownCounts, 0.125, 5, true},
		{"an all-empty histogram is a gap, never a zero", knownBounds, []float64{0, 0, 0, 0, 0, 0}, 0.5, 0, false},
		{"mass below the first bound clamps to it", knownBounds, []float64{5, 0, 0, 0, 0, 0}, 0.5, 0, true},
		{"mass above the last bound clamps to it", knownBounds, []float64{0, 0, 0, 0, 0, 5}, 0.5, 40, true},
		{"one open bucket has no boundary to report", []float64{}, []float64{5}, 0.5, 0, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, ok := histogramQuantile(tc.bounds, tc.counts, tc.q)
			if ok != tc.ok {
				t.Fatalf("ok = %v, want %v", ok, tc.ok)
			}
			if ok && got != tc.want {
				t.Errorf("value = %v, want %v", got, tc.want)
			}
		})
	}
}

// exponentialPoint is the stored row of an exponential histogram that has recorded
// these values with an SDK's defaults.
func exponentialPoint(t *testing.T, name string, at time.Time, values []float64) mapping.MetricRow {
	t.Helper()
	md := pmetric.NewMetrics()
	metric := md.ResourceMetrics().AppendEmpty().ScopeMetrics().AppendEmpty().Metrics().AppendEmpty()
	metric.SetName(name)
	metric.SetUnit("s")
	hist := metric.SetEmptyExponentialHistogram()
	hist.SetAggregationTemporality(pmetric.AggregationTemporalityDelta)
	dp := hist.DataPoints().AppendEmpty()
	dp.SetTimestamp(pcommon.NewTimestampFromTime(at))
	telemetrytest.Exponential(dp, 160, 20, values)
	rows, rejected := mapping.MetricRows("ws", md, mapping.NewSeriesCache(mapping.DefaultSeriesCap))
	if len(rows) != 1 || rejected.Total() != 0 {
		t.Fatalf("%d rows, rejected %q; want one row", len(rows), rejected.Message())
	}
	return rows[0]
}

// How far the percentiles of an exponential histogram are from those of the values
// themselves. Values that are all the same are the hardest: a percentile is a place
// inside one bucket, and here only one of its places is right.
func TestExponentialPercentiles(t *testing.T) {
	rng := rand.New(rand.NewPCG(7, 8))
	latencies := func(n int, median, width float64) []float64 {
		values := make([]float64, n)
		for i := range values {
			values[i] = min(max(median*math.Exp(width*rng.NormFloat64()), 0.001), 10)
		}
		return values
	}
	for _, tc := range []struct {
		name   string
		values func(i int) []float64
		most   float64 // the largest error allowed
	}{
		{"latencies from 1 ms to 10 s", func(i int) []float64 { return latencies(20_000, 0.05*math.Exp2(rng.Float64()), 1.4) }, 0.03},
		{"latencies close together", func(i int) []float64 { return latencies(20_000, 0.05*math.Exp2(rng.Float64()), 0.3) }, 0.03},
		{"four in five fast, the rest slow", func(i int) []float64 {
			return slices.Concat(latencies(16_000, 0.004*math.Exp2(rng.Float64()), 0.25), latencies(4_000, 0.8*math.Exp2(rng.Float64()), 0.3))
		}, 0.03},
		{"always the same, 1 ms to 64 s", func(i int) []float64 {
			return slices.Repeat([]float64{0.001 * math.Pow(64_000, float64(i)/50)}, 100)
		}, 0.045},
	} {
		for _, q := range []float64{0.5, 0.95, 0.99} {
			var sum, most float64
			const rounds = 50
			for i := range rounds {
				values := tc.values(i)
				row := metricRow{}
				for _, n := range exponentialPoint(t, "d", time.Now(), values).BucketCounts {
					row.HistCounts = append(row.HistCounts, float64(n))
				}
				got, ok := metricValue(Condition{Type: "histogram", Agg: fmt.Sprintf("p%.0f", 100*q)}, row, 60)
				if !ok {
					t.Fatalf("%s: no p%.0f", tc.name, 100*q)
				}
				slices.Sort(values)
				err := math.Abs(got/values[int(math.Ceil(q*float64(len(values))))-1] - 1)
				sum, most = sum+err, max(most, err)
			}
			t.Logf("%s: p%.0f is off by %.2f%% on average, %.2f%% at most", tc.name, 100*q, 100*sum/rounds, 100*most)
			if most > tc.most {
				t.Errorf("%s: p%.0f is off by up to %.2f%%, want %.2f%% at most", tc.name, 100*q, 100*most, 100*tc.most)
			}
		}
	}
}

// ---- event composition (T2's stamp: structured fields, never a render clone) ----

func TestEventTextComposesFromStructuredFields(t *testing.T) {
	trace := mustCondition(t, `{"source":"trace","signal":"p95_ms","service":"checkout","window":"15m","op":">","threshold":8000}`)
	rate := mustCondition(t, `{"source":"metric","metric":"net.io","type":"sum","agg":"rate","window":"5m","op":">","threshold":1000,"filters":{}}`)
	metric := mustCondition(t, `{"source":"metric","metric":"svc.cpu","type":"gauge","agg":"avg","window":"5m","op":">","threshold":80,"filters":{"env":"prod","region":"eu"}}`)

	for _, tc := range []struct {
		name       string
		rule       string
		cond       Condition
		obs        observation
		wantTitle  string
		wantDetail string
	}{
		{
			name:       "trace leg, firing",
			rule:       "p95 checkout",
			cond:       trace,
			obs:        observation{value: 9214, unit: "ms", hasData: true},
			wantTitle:  "p95 checkout: 9214ms > 8000ms",
			wantDetail: "p95_ms for service checkout over the last 15m measured 9214ms against a threshold of 8000ms.",
		},
		{
			name:      "metric leg, firing, filters sorted by key",
			rule:      "cpu hot",
			cond:      metric,
			obs:       observation{value: 93.5, unit: "%", hasData: true},
			wantTitle: "cpu hot: 93.5% > 80%",
			wantDetail: "svc.cpu (gauge avg) over the last 5m filtered to env=prod, region=eu " +
				"measured 93.5% against a threshold of 80%.",
		},
		{
			name:       "metric leg, firing on a rate, which is per second",
			rule:       "Traffic",
			cond:       rate,
			obs:        observation{value: 4096, unit: "By", hasData: true},
			wantTitle:  "Traffic: 4096By/s > 1000By/s",
			wantDetail: "net.io (sum rate) over the last 5m measured 4096By/s against a threshold of 1000By/s.",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			title, detail := firingText(tc.rule, tc.cond, tc.obs)
			if title != tc.wantTitle {
				t.Errorf("title = %q, want %q", title, tc.wantTitle)
			}
			if detail != tc.wantDetail {
				t.Errorf("detail = %q, want %q", detail, tc.wantDetail)
			}
		})
	}

	title, detail := resolutionText("p95 checkout", trace, observation{value: 42, unit: "ms", hasData: true})
	if title != "p95 checkout: resolved" {
		t.Errorf("resolution title = %q, want %q", title, "p95 checkout: resolved")
	}
	want := "p95_ms for service checkout over the last 15m measured 42ms, back within the 8000ms threshold."
	if detail != want {
		t.Errorf("resolution detail = %q, want %q", detail, want)
	}
}

func TestFormatObservedValueCarriesTheUnit(t *testing.T) {
	for _, tc := range []struct {
		value float64
		unit  string
		want  string
	}{
		{9214, "ms", "9214ms"},
		{25, "%", "25%"},
		{0.9312, "1", "0.9312"}, // OTLP's dimensionless unit renders bare
		{20, "", "20"},
		{93.456, "%", "93.46%"},
		{0, "ms", "0ms"},
		{8, "{restart}", "8"},
		{8, "{request}/s", "8/s"},
	} {
		if got := formatObserved(Condition{}, tc.value, tc.unit); got != tc.want {
			t.Errorf("formatObserved(%v, %q) = %q, want %q", tc.value, tc.unit, got, tc.want)
		}
	}
}

// The app shows the same units, and reads the same file (format.test.ts).
func TestUnitSuffixLeavesOutWhatIsNotAUnit(t *testing.T) {
	raw, err := os.ReadFile("testdata/unit-fixtures.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixtures struct {
		Cases []struct{ Unit, Shown, Rate string }
	}
	if err := json.Unmarshal(raw, &fixtures); err != nil {
		t.Fatal(err)
	}
	if len(fixtures.Cases) == 0 {
		t.Fatal("the shared fixture has no cases")
	}
	for _, tc := range fixtures.Cases {
		if got := unitSuffix(tc.Unit); got != tc.Shown {
			t.Errorf("unitSuffix(%q) = %q, want %q", tc.Unit, got, tc.Shown)
		}
		for agg, want := range map[string]string{"rate": tc.Rate, "sum": tc.Shown} {
			if got := formatObserved(Condition{Agg: agg}, 5, tc.Unit); got != "5"+want {
				t.Errorf("%s of 5 in %q = %q, want %q", agg, tc.Unit, got, "5"+want)
			}
		}
	}
}

func TestCrossedReadsTheOperator(t *testing.T) {
	for _, tc := range []struct {
		op        string
		observed  float64
		threshold float64
		want      bool
	}{
		{">", 10, 5, true},
		{">", 5, 5, false},
		{"<", 1, 5, true},
		{"<", 5, 5, false},
	} {
		if got := crossed(tc.op, tc.observed, tc.threshold); got != tc.want {
			t.Errorf("crossed(%q, %v, %v) = %v, want %v", tc.op, tc.observed, tc.threshold, got, tc.want)
		}
	}
}

func mustCondition(t *testing.T, raw string) Condition {
	t.Helper()
	c, err := ParseCondition([]byte(raw))
	if err != nil {
		t.Fatalf("parse %s: %v", raw, err)
	}
	return c
}
