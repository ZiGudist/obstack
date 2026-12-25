package remotewrite_test

import (
	"fmt"
	"math"
	"testing"
	"time"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/remotewrite"
	"github.com/ZiGudist/obstack/services/ingest/internal/remotewrite/remotewritetest"
)

// rows is what is stored of the series, before the difference of the totals is taken.
func rows(t *testing.T, kinds map[string]remotewrite.Kind, series ...remotewrite.Series) (rows []mapping.MetricRow, rejected mapping.Rejected, waiting int) {
	t.Helper()
	md, waiting := remotewrite.Request{Series: series}.Metrics(kinds)
	rows, rejected = mapping.MetricRows("ws", md, mapping.NewSeriesCache(100))
	return rows, rejected, waiting
}

func TestMetrics(t *testing.T) {
	now := time.Now().Truncate(time.Millisecond)
	got, rejected, waiting := rows(t,
		map[string]remotewrite.Kind{"http_requests_total": remotewrite.Counter, "x_count": remotewrite.Waiting},
		remotewritetest.Series("http_requests_total", now.UnixMilli(), 41, "code", "200", "job", "api", "instance", "api-1:8080"),
		remotewritetest.Series("up", now.UnixMilli(), 1, "job", "api", "instance", "api-1:8080"),
		remotewritetest.Series("x_count", now.UnixMilli(), 7),
	)
	if rejected.Total() != 0 || waiting != 1 || len(got) != 3 {
		t.Fatalf("%d rows, %d waiting, rejected: %q; want 3, 1 and none", len(got), waiting, rejected.Message())
	}
	counter, gauge, kept := got[0], got[1], got[2]
	if counter.Type != mapping.MetricTypeSum || !counter.IsMonotonic || !counter.Cumulative || counter.StartTime.UnixNano() != 0 ||
		counter.Value != 41 || !counter.Timestamp.Equal(now) || counter.Service != "api" ||
		fmt.Sprint(counter.Attributes) != "map[code:200]" ||
		fmt.Sprint(counter.ResourceAttributes) != "map[service.instance.id:api-1:8080 service.name:api]" {
		t.Errorf("the counter is %+v", counter)
	}
	if gauge.Type != mapping.MetricTypeGauge || gauge.Value != 1 || gauge.Cumulative || gauge.KeptBack {
		t.Errorf("the gauge is %+v", gauge)
	}
	if !kept.KeptBack || !kept.Cumulative || kept.Service != "" {
		t.Errorf("the one that waits is %+v", kept)
	}
}

// A metric that waits may never be stored, so it takes no place among the series.
func TestMetricsWaitOutsideTheCap(t *testing.T) {
	cache := mapping.NewSeriesCache(1)
	now := time.Now().UnixMilli()
	md, _ := remotewrite.Request{Series: []remotewrite.Series{
		remotewritetest.Series("x_count", now, 7), remotewritetest.Series("y_count", now, 7), remotewritetest.Series("up", now, 1),
	}}.Metrics(map[string]remotewrite.Kind{"x_count": remotewrite.Waiting, "y_count": remotewrite.Waiting})
	if rows, rejected := mapping.MetricRows("ws", md, cache); len(rows) != 3 || rejected.Total() != 0 || cache.ActiveCount("ws") != 1 {
		t.Errorf("%d rows, %d rejected, %d active series; want 3, none and 1", len(rows), rejected.Total(), cache.ActiveCount("ws"))
	}
}

// Neither has anything to store, and neither is an error of the sender.
func TestMetricsWithoutARow(t *testing.T) {
	now := time.Now().UnixMilli()
	stale := math.Float64frombits(0x7ff0000000000002)
	got, rejected, waiting := rows(t, map[string]remotewrite.Kind{"x_count": remotewrite.Waiting},
		remotewritetest.Series("up", now, stale),
		remotewritetest.Series("rpc_seconds", now, math.NaN(), "quantile", "0.5"),
		remotewritetest.Series("x_count", now, stale),
		remotewritetest.Series("x_bucket", now, 3, "le", "0.5"),
	)
	if len(got) != 0 || rejected.Total() != 0 || waiting != 0 {
		t.Errorf("%d rows, %d rejected, %d waiting; want nothing", len(got), rejected.Total(), waiting)
	}
	if got, _, _ := rows(t, nil, remotewritetest.Series("disk_bucket", now, 3)); len(got) != 1 {
		t.Errorf("a metric that is only called like a bucket has %d rows, want 1", len(got))
	}
}

func TestMetricsRefused(t *testing.T) {
	now := time.Now().UnixMilli()
	var labels []string
	for i := range 5000 {
		labels = append(labels, fmt.Sprintf("l%d", i), "v")
	}
	native := remotewritetest.Series("rpc_seconds", now, 0)
	native.Samples, native.Histograms = nil, []int64{now, now}
	got, rejected, _ := rows(t, nil,
		native,
		remotewritetest.Series("wide", now, 1, labels...),
		remotewritetest.Series("no_time", 0, 1),
		remotewritetest.Series("long_ago", math.MinInt64, 1),
		remotewritetest.Series("far_ahead", math.MaxInt64, 1),
		remotewritetest.Series("good", now, 1),
	)
	if len(got) != 1 || got[0].Name != "good" {
		t.Errorf("%d rows, want only the good one", len(got))
	}
	if rejected.Unsupported.Count != 2 || rejected.Attributes.Count != 1 || rejected.PointTimes.Old.Count != 2 || rejected.PointTimes.Ahead.Count != 1 {
		t.Errorf("rejected = %+v", rejected)
	}
}
