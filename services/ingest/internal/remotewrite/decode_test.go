package remotewrite_test

import (
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"reflect"
	"slices"
	"testing"

	"github.com/klauspost/compress/snappy"
	"google.golang.org/protobuf/encoding/protowire"

	"github.com/ZiGudist/obstack/services/ingest/internal/remotewrite"
	"github.com/ZiGudist/obstack/services/ingest/internal/remotewrite/remotewritetest"
	"github.com/ZiGudist/obstack/services/ingest/internal/shape"
	"github.com/ZiGudist/obstack/services/ingest/internal/snappyproto"
)

const limit = 1 << 20

func request() remotewrite.Request {
	s := remotewritetest.Series("http_requests_total", 1_766_620_800_000, 41, "code", "200", "job", "api", "instance", "api-1:8080")
	s.Samples = append(s.Samples, remotewrite.Sample{At: 1_766_620_815_000, Value: 42.5})
	s.Histograms = []int64{-1, 1_766_620_800_000}
	return remotewrite.Request{
		Series: []remotewrite.Series{s, remotewritetest.Series("up", 1_766_620_800_000, 1)},
		Types:  map[string]string{"http_requests_total": "counter", "node_vmstat_pgfault": "unknown"},
	}
}

func TestDecode(t *testing.T) {
	want := request()
	got, err := remotewrite.Decode(remotewritetest.Body(want), limit)
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Errorf("Decode = %+v, %v; want %+v", got, err, want)
	}
	if got.Samples() != 3 {
		t.Errorf("Samples = %d, want 3", got.Samples())
	}
}

// Two requests as Prometheus 3.17.0 sent them, with write_relabel_configs that kept a
// few metrics of itself and of node_exporter: one of samples, one of types.
func TestDecodeOfPrometheus(t *testing.T) {
	decode := func(file string) remotewrite.Request {
		body, err := os.ReadFile("testdata/" + file)
		if err != nil {
			t.Fatal(err)
		}
		req, err := remotewrite.Decode(body, limit)
		if err != nil {
			t.Fatalf("Decode of %s = %v", file, err)
		}
		return req
	}
	samples, types := decode("prometheus-3.17-samples.snappy"), decode("prometheus-3.17-types.snappy")
	if len(samples.Series) != 109 || samples.Samples() != 109 || len(samples.Types) != 0 {
		t.Errorf("the samples have %d series, %d samples and %d types, want 109, 109 and 0", len(samples.Series), samples.Samples(), len(samples.Types))
	}
	want := remotewritetest.Series("go_gc_duration_seconds", 1_798_153_853_657, 0.000139542, "quantile", "0.5", "job", "node", "instance", "127.0.0.1:19100")
	if got := samples.Series[2]; !reflect.DeepEqual(got, want) {
		t.Errorf("the third series = %+v, want %+v", got, want)
	}
	if len(types.Series) != 0 || len(types.Types) != 359 {
		t.Errorf("the types have %d series and %d types, want 0 and 359", len(types.Series), len(types.Types))
	}
	for name, want := range map[string]string{
		"go_gc_duration_seconds":              "summary",
		"prometheus_http_requests_total":      "counter",
		"prometheus_http_response_size_bytes": "histogram",
		"prometheus_tsdb_wal_segment_current": "gauge",
	} {
		if got := types.Types[name]; got != want {
			t.Errorf("the type of %s = %q, want %q", name, got, want)
		}
	}
}

// The size is the first thing in the body. This one claims four gigabytes with five
// bytes, and must not be given them.
func TestDecodeChecksTheSizeFirst(t *testing.T) {
	claim := binary.AppendUvarint(nil, 1<<32-1)
	allocated := testing.AllocsPerRun(10, func() {
		if _, err := remotewrite.Decode(claim, limit); !errors.Is(err, snappyproto.ErrTooLarge) {
			t.Fatalf("Decode = %v, want ErrTooLarge", err)
		}
	})
	if allocated > 1 { // the map of the types
		t.Errorf("Decode allocated %v times before it refused the size", allocated)
	}
	if _, err := remotewrite.Decode(snappy.Encode(nil, make([]byte, limit+1)), limit); !errors.Is(err, snappyproto.ErrTooLarge) {
		t.Errorf("Decode of one byte too many = %v, want ErrTooLarge", err)
	}
}

// Every sample is stored with all labels of its series, so a small body can be a lot.
func TestDecodeOfTooMuch(t *testing.T) {
	labels := make([]string, 0, 200)
	for i := range 100 {
		labels = append(labels, fmt.Sprintf("l%d", i), "")
	}
	s := remotewritetest.Series("m", 1, 1, labels...)
	s.Samples = slices.Repeat(s.Samples, shape.MaxParts/100)
	req := remotewrite.Request{Series: []remotewrite.Series{s}}
	if _, err := remotewrite.Decode(remotewritetest.Body(req), limit); err != nil {
		t.Errorf("Decode of as much as there can be = %v", err)
	}
	req.Series[0].Samples = append(s.Samples, s.Samples[0])
	if _, err := remotewrite.Decode(remotewritetest.Body(req), limit); !errors.Is(err, shape.ErrTooMany) {
		t.Errorf("Decode of one sample more = %v, want ErrTooMany", err)
	}
}

func TestDecodeMalformed(t *testing.T) {
	whole := remotewritetest.Message(request())
	for name, body := range map[string][]byte{
		"empty":             {},
		"not snappy":        []byte("not snappy"),
		"cut off":           remotewritetest.Body(request())[:40],
		"no metric name":    remotewritetest.Body(remotewrite.Request{Series: []remotewrite.Series{remotewritetest.Series("", 1, 1, "a", "b")}}),
		"field number 0":    snappy.Encode(nil, []byte{0, 0}),
		"end of a group":    snappy.Encode(nil, []byte{1<<3 | 4}),
		"cut off, snappy":   snappy.Encode(nil, whole[:len(whole)-1]),
		"longer than it is": snappy.Encode(nil, []byte{1<<3 | 2, 100, 1}),
	} {
		if req, err := remotewrite.Decode(body, limit); err == nil {
			t.Errorf("%s: Decode = %+v, want an error", name, req)
		}
	}
}

// What a later version of the protocol adds is passed over, and so is a field that has
// another wire type than the one it is known by.
func TestDecodeUnknownFields(t *testing.T) {
	msg := remotewritetest.Message(remotewrite.Request{Series: []remotewrite.Series{remotewritetest.Series("up", 1, 1)}})
	msg = protowire.AppendVarint(protowire.AppendTag(msg, 1, protowire.VarintType), 7)
	msg = protowire.AppendFixed32(protowire.AppendTag(msg, 9, protowire.Fixed32Type), 7)
	msg = protowire.AppendTag(protowire.AppendTag(msg, 10, protowire.StartGroupType), 10, protowire.EndGroupType)
	req, err := remotewrite.Decode(snappy.Encode(nil, msg), limit)
	if err != nil || len(req.Series) != 1 {
		t.Errorf("Decode = %+v, %v; want the one series", req, err)
	}
}

// Prometheus names a family once for each type that its exporters give it, in any
// order. Whatever the order, it is the same type every time.
func TestDecodeDisagreeingTypes(t *testing.T) {
	one := func(name string) []byte {
		return remotewritetest.Message(remotewrite.Request{Types: map[string]string{"x": name}})
	}
	for _, tc := range []struct{ a, b, want string }{
		{"counter", "gauge", "counter"},
		{"unknown", "gauge", "gauge"},
		{"histogram", "unknown", "histogram"},
	} {
		for _, msg := range [][]byte{append(one(tc.a), one(tc.b)...), append(one(tc.b), one(tc.a)...)} {
			req, err := remotewrite.Decode(snappy.Encode(nil, msg), limit)
			if err != nil || req.Types["x"] != tc.want {
				t.Errorf("%s and %s: %q, %v; want %q", tc.a, tc.b, req.Types["x"], err, tc.want)
			}
		}
	}
}

func FuzzDecode(f *testing.F) {
	f.Add(remotewritetest.Message(request()))
	f.Fuzz(func(t *testing.T, msg []byte) {
		req, err := remotewrite.Decode(snappy.Encode(nil, msg), limit)
		if err == nil {
			req.Metrics(nil)
		}
	})
}
