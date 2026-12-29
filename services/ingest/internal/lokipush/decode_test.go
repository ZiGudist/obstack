package lokipush_test

import (
	"bytes"
	"cmp"
	"compress/gzip"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/klauspost/compress/snappy"
	"google.golang.org/protobuf/encoding/protowire"

	"github.com/ZiGudist/obstack/services/ingest/internal/lokipush"
	"github.com/ZiGudist/obstack/services/ingest/internal/snappyproto"
)

const limit = 1 << 20

func labels(namesAndValues ...string) (out []lokipush.Label) {
	for i := 0; i < len(namesAndValues); i += 2 {
		out = append(out, lokipush.Label{Name: namesAndValues[i], Value: namesAndValues[i+1]})
	}
	return out
}

// sorted is a push with its labels by name, because a JSON object has no order.
func sorted(req lokipush.Request) lokipush.Request {
	byName := func(a, b lokipush.Label) int { return cmp.Compare(a.Name, b.Name) }
	for _, s := range req.Streams {
		slices.SortFunc(s.Labels, byName)
		for _, e := range s.Entries {
			slices.SortFunc(e.Metadata, byName)
		}
	}
	return req
}

// One push of each agent as it was sent, ten lines a second of one file or container.
// The trace id is structured metadata, for all but the driver.
func TestDecodeOfTheAgents(t *testing.T) {
	const line = " msg=\"request done\""
	for _, tc := range []struct {
		file           string
		streams, lines int
		labels         []lokipush.Label
		first          lokipush.Entry
	}{
		{"alloy-1.23.snappy", 2, 108,
			labels("filename", "/logs/app.log", "host", "f6a0875288a9", "level", "error", "service_name", "checkout"),
			lokipush.Entry{At: 1798158813118836982, Line: "level=error seq=0000120 trace_id=00000000000000000000000000000002" + line,
				Metadata: labels("trace_id", "00000000000000000000000000000002")}},
		{"promtail-3.6.snappy", 1, 108,
			labels("app", "checkout", "filename", "/logs/app.log", "host", "9819153f1ebd"),
			lokipush.Entry{At: 1798158813164924066, Line: "level=info seq=0000119 trace_id=00000000000000000000000000000001" + line,
				Metadata: labels("trace_id", "00000000000000000000000000000001")}},
		{"docker-driver-3.7.snappy", 1, 107,
			labels("container_name", "checkout", "filename", "/var/log/docker/9078bcbcd3331811ee11779835027462573da7fb124bd73e7f3b5cce9ef94c8a/json.log", "host", "74de53e568e2", "source", "stdout"),
			lokipush.Entry{At: 1798158813666069912, Line: "level=info seq=0000107 trace_id=00000000000000000000000000000003" + line}},
		{"vector-0.64.snappy", 1, 97,
			labels("host", "5a27299d75fe", "service_name", "checkout"),
			lokipush.Entry{At: 1798158854312198177, Line: "level=error seq=0000520 trace_id=00000000000000000000000000000003" + line,
				Metadata: labels("level", "error", "trace_id", "00000000000000000000000000000003")}},
		// It makes a stream of every line, once a label comes from the line.
		{"fluent-bit-5.2.json.gz", 98, 98,
			labels("level", "info", "service_name", "checkout"),
			lokipush.Entry{At: 1798158811951029354, Line: "level=info seq=0000109 trace_id=00000000000000000000000000000005" + line,
				Metadata: labels("trace_id", "00000000000000000000000000000005")}},
	} {
		body, err := os.ReadFile("testdata/" + tc.file)
		if err != nil {
			t.Fatal(err)
		}
		var req lokipush.Request
		if tc.file == "fluent-bit-5.2.json.gz" {
			req, err = lokipush.DecodeJSON(gunzip(t, body))
		} else {
			req, err = lokipush.Decode(body, limit)
		}
		if err != nil || req.Unread.Lines != 0 || len(req.Streams) != tc.streams {
			t.Errorf("%s: %d streams, unread %+v, %v; want %d streams", tc.file, len(req.Streams), req.Unread, err, tc.streams)
			continue
		}
		lines := 0
		for _, s := range sorted(req).Streams {
			lines += len(s.Entries)
		}
		if got := req.Streams[0]; lines != tc.lines || !reflect.DeepEqual(got.Labels, tc.labels) || !reflect.DeepEqual(got.Entries[0], tc.first) {
			t.Errorf("%s: %d lines, the first %+v of %+v; want %d, %+v of %+v", tc.file, lines, got.Entries[0], got.Labels, tc.lines, tc.first, tc.labels)
		}
	}
}

func gunzip(t *testing.T, body []byte) []byte {
	gz, err := gzip.NewReader(bytes.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	if body, err = io.ReadAll(gz); err != nil {
		t.Fatal(err)
	}
	return body
}

func appendMessage(msg []byte, field protowire.Number, value []byte) []byte {
	return protowire.AppendBytes(protowire.AppendTag(msg, field, protowire.BytesType), value)
}

func appendNumber(msg []byte, field protowire.Number, value int64) []byte {
	return protowire.AppendVarint(protowire.AppendTag(msg, field, protowire.VarintType), uint64(value))
}

// stream is a stream with one line, as it is on the wire.
func stream(labels string, seconds, nanos int64, line string) []byte {
	entry := appendMessage(nil, 1, appendNumber(appendNumber(nil, 1, seconds), 2, nanos))
	return appendMessage(nil, 1, appendMessage(appendMessage(nil, 1, []byte(labels)), 2, appendMessage(entry, 2, []byte(line))))
}

// The labels of a stream are text, in the form that Loki prints them in.
func TestDecodeLabels(t *testing.T) {
	for _, tc := range []struct {
		labels string
		want   []lokipush.Label // nil: not readable
	}{
		{`{app="shop", env="live"}`, labels("app", "shop", "env", "live")},
		{` { app = "shop",env="live", } `, labels("app", "shop", "env", "live")},
		{`{path="C:\\logs", said="\"no\"\n", name="caf\u00e9"}`, labels("path", `C:\logs`, "said", "\"no\"\n", "name", "café")},
		{`{comma="a, b=\"}\"", empty=""}`, labels("comma", `a, b="}"`, "empty", "")},
		{`{"service.name"="shop", raw=` + "`a\\b`}", labels("service.name", "shop", "raw", `a\b`)},
		{`{}`, []lokipush.Label{}},
		{`{app="shop"`, nil},
		{`{app="shop" "x"}`, nil},
		{`{app=shop}`, nil},
		{`{="shop"}`, nil},
		{`{path="C:\logs"}`, nil}, // as Vector writes it, and Loki does not read it either
		{`app="shop"`, nil},
		{``, nil},
	} {
		req, err := lokipush.Decode(snappy.Encode(nil, append(stream(tc.labels, 1, 2, "x"), stream(`{app="good"}`, 1, 2, "y")...)), limit)
		if err != nil {
			t.Fatalf("%s: %v", tc.labels, err)
		}
		if tc.want == nil {
			if len(req.Streams) != 1 || req.Unread.Lines != 1 || req.Unread.Why == "" {
				t.Errorf("%s: %+v, want one stream, and one line unread", tc.labels, req)
			}
			continue
		}
		if len(req.Streams) != 2 || !slices.Equal(req.Streams[0].Labels, tc.want) {
			t.Errorf("%s: %+v, want %+v", tc.labels, req, tc.want)
		}
	}
}

func TestDecodeTimes(t *testing.T) {
	for _, tc := range []struct{ seconds, nanos, want int64 }{
		{1_766_620_800, 123_456_789, 1_766_620_800_123_456_789},
		{0, 0, 0},
		{-1, 5, -999_999_995},
		{-62_135_596_800, 0, math.MinInt64}, // the time that a Go program never set
		{math.MaxInt64, 999_999_999, math.MaxInt64},
	} {
		req, err := lokipush.Decode(snappy.Encode(nil, stream("{}", tc.seconds, tc.nanos, "x")), limit)
		if err != nil || req.Streams[0].Entries[0].At != tc.want {
			t.Errorf("%d s and %d ns: %+v, %v; want %d", tc.seconds, tc.nanos, req, err, tc.want)
		}
	}
}

// The size is the first thing in the body. This one claims four gigabytes with five
// bytes, and must not be given them.
func TestDecodeChecksTheSizeFirst(t *testing.T) {
	claim := binary.AppendUvarint(nil, 1<<32-1)
	allocated := testing.AllocsPerRun(10, func() {
		if _, err := lokipush.Decode(claim, limit); !errors.Is(err, snappyproto.ErrTooLarge) {
			t.Fatalf("Decode = %v, want ErrTooLarge", err)
		}
	})
	if allocated > 0 {
		t.Errorf("Decode allocated %v times before it refused the size", allocated)
	}
	if _, err := lokipush.Decode(snappy.Encode(nil, make([]byte, limit+1)), limit); !errors.Is(err, snappyproto.ErrTooLarge) {
		t.Errorf("Decode of one byte too many = %v, want ErrTooLarge", err)
	}
}

func TestDecodeMalformed(t *testing.T) {
	whole := stream(`{app="shop"}`, 1, 2, "x")
	for name, body := range map[string][]byte{
		"empty":             {},
		"not snappy":        []byte("not snappy"),
		"JSON":              []byte(`{"streams":[]}`),
		"field number 0":    snappy.Encode(nil, []byte{0, 0}),
		"cut off":           snappy.Encode(nil, whole[:len(whole)-1]),
		"longer than it is": snappy.Encode(nil, []byte{1<<3 | 2, 100, 1}),
		"a line cut off":    snappy.Encode(nil, appendMessage(nil, 1, appendMessage(nil, 2, []byte{2<<3 | 2, 9}))),
	} {
		if req, err := lokipush.Decode(body, limit); err == nil {
			t.Errorf("%s: Decode = %+v, want an error", name, req)
		}
	}
}

func TestDecodeJSON(t *testing.T) {
	const good = `{"stream":{"app":"shop"},"values":[["1766620800000000001","y"]]}`
	stored := lokipush.Stream{Labels: labels("app", "shop"), Entries: []lokipush.Entry{{At: 1766620800000000001, Line: "y"}}}
	for name, tc := range map[string]struct {
		body   string // of the stream before the good one
		want   []lokipush.Stream
		unread int
	}{
		"with metadata": {`{"stream":{"app":"shop","env":"live"},"values":[["1","a\n",{"trace_id":"ab","user":"7"}],["2","b",{}]]}`,
			[]lokipush.Stream{{Labels: labels("app", "shop", "env", "live"), Entries: []lokipush.Entry{
				{At: 1, Line: "a\n", Metadata: labels("trace_id", "ab", "user", "7")}, {At: 2, Line: "b", Metadata: []lokipush.Label{}}}}}, 0},
		"other than text": {`{"stream":{"shard":3},"values":[[1,{"msg":"a"},{"took":1.5,"none":null}]]}`,
			[]lokipush.Stream{{Labels: labels("shard", "3"), Entries: []lokipush.Entry{
				{At: 1, Line: `{"msg":"a"}`, Metadata: labels("none", "", "took", "1.5")}}}}, 0},
		"without labels": {`{"values":[["1","a"]]}`,
			[]lokipush.Stream{{Labels: []lokipush.Label{}, Entries: []lokipush.Entry{{At: 1, Line: "a"}}}}, 0},
		"without lines": {`{"stream":{"app":"shop"},"values":[]}`, nil, 0},
		"some of them wrong": {`{"stream":{"app":"shop"},"values":[["1"],["soon","a"],["1.5","a"],{"ts":"1","line":"a"},["1","a",["b"]],["1766620800000000001","y"]]}`,
			[]lokipush.Stream{stored}, 5},
		"labels as in protobuf": {`{"stream":"{app=\"shop\"}","values":[["1","a"],["2","b"]]}`, nil, 2},
		"no object":             {`["1","a"]`, nil, 1},
	} {
		req, err := lokipush.DecodeJSON([]byte(`{"streams":[` + tc.body + `,` + good + `]}`))
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		want := append(tc.want, stored)
		if sorted(req); !reflect.DeepEqual(req.Streams, want) || req.Unread.Lines != tc.unread || (req.Unread.Why != "") != (tc.unread > 0) {
			t.Errorf("%s: %+v, want %+v and %d unread", name, req, want, tc.unread)
		}
	}
}

// Loki takes no more than so many labels with a line either.
func TestDecodeTooManyLabels(t *testing.T) {
	object := func(labels int) string {
		names := make([]string, labels)
		for i := range names {
			names[i] = fmt.Sprintf(`"l%d":"v"`, i)
		}
		return "{" + strings.Join(names, ",") + "}"
	}
	for name, tc := range map[string]struct {
		stream, line int
		read, unread int
	}{
		"as many as there can be": {128, 128, 2, 0},
		"one more with a line":    {1, 129, 1, 1},
		"one more with a stream":  {129, 1, 0, 2},
	} {
		inJSON := fmt.Sprintf(`{"streams":[{"stream":%s,"values":[["1","a",%s],["2","b"]]}]}`, object(tc.stream), object(tc.line))
		fromJSON, err := lokipush.DecodeJSON([]byte(inJSON))
		if err != nil {
			t.Fatal(err)
		}
		pairs := strings.NewReplacer(`"l`, "l", `":`, "=").Replace(object(tc.stream))
		line := appendMessage(nil, 2, []byte("a"))
		for range tc.line {
			line = appendMessage(line, 3, appendMessage(nil, 1, []byte("l")))
		}
		msg := appendMessage(appendMessage(nil, 1, []byte(pairs)), 2, line)
		fromProto, err := lokipush.Decode(snappy.Encode(nil, appendMessage(nil, 1, appendMessage(msg, 2, appendMessage(nil, 2, []byte("b"))))), limit)
		if err != nil {
			t.Fatal(err)
		}
		for _, req := range []lokipush.Request{fromJSON, fromProto} {
			check(t, req, nil)
			read := 0
			for _, s := range req.Streams {
				read += len(s.Entries)
			}
			if read != tc.read || req.Unread.Lines != tc.unread {
				t.Errorf("%s: %d lines read and %+v, want %d and %d", name, read, req.Unread, tc.read, tc.unread)
			}
		}
	}
}

func TestDecodeJSONMalformed(t *testing.T) {
	for _, body := range []string{``, `{`, `[]`, `{}`, `null`, `{"streams":null}`, `{"streams":{}}`, `{"resourceLogs":[]}`, `{"streams":[]} x`} {
		if req, err := lokipush.DecodeJSON([]byte(body)); err == nil {
			t.Errorf("%s: DecodeJSON = %+v, want an error", body, req)
		}
	}
	if req, err := lokipush.DecodeJSON([]byte(`{"streams":[]}`)); err != nil || len(req.Streams) != 0 || req.Unread.Lines != 0 {
		t.Errorf("no streams: %+v, %v; want nothing, and no error", req, err)
	}
}

// Whatever is in a body: no panic, no stream without lines, and a reason where lines
// were not read.
func check(t *testing.T, req lokipush.Request, err error) {
	if err != nil {
		return
	}
	for _, s := range req.Streams {
		if len(s.Entries) == 0 {
			t.Errorf("a stream without lines: %+v", s)
		}
	}
	if (req.Unread.Lines > 0) != (req.Unread.Why != "") {
		t.Errorf("unread %+v", req.Unread)
	}
}

func FuzzDecode(f *testing.F) {
	for _, file := range []string{"alloy-1.23.snappy", "promtail-3.6.snappy", "docker-driver-3.7.snappy", "vector-0.64.snappy"} {
		body, err := os.ReadFile("testdata/" + file)
		if err != nil {
			f.Fatal(err)
		}
		msg, err := snappy.Decode(nil, body)
		if err != nil {
			f.Fatal(err)
		}
		f.Add(msg)
	}
	f.Add(stream(`{path="C:\\logs", "a.b"="c"}`, -1, 2, "x"))
	f.Fuzz(func(t *testing.T, msg []byte) {
		req, err := lokipush.Decode(snappy.Encode(nil, msg), limit)
		check(t, req, err)
		req, err = lokipush.Decode(msg, limit)
		check(t, req, err)
	})
}

func FuzzDecodeJSON(f *testing.F) {
	f.Add([]byte(`{"streams":[{"stream":{"app":"shop"},"values":[["1766620800000000001","y",{"trace_id":"ab"}]]}]}`))
	f.Add([]byte(`{"streams":[{"stream":"{}","values":[["1"],[1,2,3],{}]},null,3]}`))
	f.Fuzz(func(t *testing.T, body []byte) {
		req, err := lokipush.DecodeJSON(body)
		check(t, req, err)
	})
}
