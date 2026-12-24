// Package remotewritetest writes remote write requests the way Prometheus does.
package remotewritetest

import (
	"math"
	"slices"

	"github.com/klauspost/compress/snappy"
	"google.golang.org/protobuf/encoding/protowire"

	"github.com/ZiGudist/obstack/services/ingest/internal/remotewrite"
)

// Series is a series with one sample. Labels are names and values in turn.
func Series(name string, at int64, value float64, labels ...string) remotewrite.Series {
	s := remotewrite.Series{Name: name, Samples: []remotewrite.Sample{{At: at, Value: value}}}
	for i := 0; i < len(labels); i += 2 {
		switch labels[i] {
		case "job":
			s.Job = labels[i+1]
		case "instance":
			s.Instance = labels[i+1]
		default:
			s.Labels = append(s.Labels, remotewrite.Label{Name: labels[i], Value: labels[i+1]})
		}
	}
	return s
}

// Body is the request on the wire: a protobuf message in a snappy block.
func Body(req remotewrite.Request) []byte { return snappy.Encode(nil, Message(req)) }

// Message is the request before compression.
func Message(req remotewrite.Request) (msg []byte) {
	for _, s := range req.Series {
		msg = appendMessage(msg, 1, series(s))
	}
	types := []string{"unknown", "counter", "gauge", "histogram", "gaugehistogram", "summary", "info", "stateset"}
	for family, name := range req.Types {
		var metadata []byte
		if n := slices.Index(types, name); n > 0 { // a zero is left out on the wire
			metadata = appendNumber(metadata, 1, uint64(n))
		}
		metadata = appendMessage(metadata, 2, []byte(family))
		metadata = appendMessage(metadata, 4, []byte("What "+family+" means."))
		msg = appendMessage(msg, 3, metadata)
	}
	return msg
}

func series(s remotewrite.Series) (msg []byte) {
	labels := slices.Clone(s.Labels)
	for _, l := range []remotewrite.Label{{Name: "__name__", Value: s.Name}, {Name: "instance", Value: s.Instance}, {Name: "job", Value: s.Job}} {
		if l.Value != "" {
			labels = append(labels, l)
		}
	}
	for _, l := range labels {
		msg = appendMessage(msg, 1, appendMessage(appendMessage(nil, 1, []byte(l.Name)), 2, []byte(l.Value)))
	}
	for _, sample := range s.Samples {
		value := protowire.AppendTag(nil, 1, protowire.Fixed64Type)
		value = protowire.AppendFixed64(value, math.Float64bits(sample.Value))
		msg = appendMessage(msg, 2, appendNumber(value, 2, uint64(sample.At)))
	}
	for _, at := range s.Histograms {
		msg = appendMessage(msg, 4, appendNumber(nil, 15, uint64(at)))
	}
	return msg
}

func appendMessage(msg []byte, field protowire.Number, value []byte) []byte {
	return protowire.AppendBytes(protowire.AppendTag(msg, field, protowire.BytesType), value)
}

func appendNumber(msg []byte, field protowire.Number, value uint64) []byte {
	return protowire.AppendVarint(protowire.AppendTag(msg, field, protowire.VarintType), value)
}
