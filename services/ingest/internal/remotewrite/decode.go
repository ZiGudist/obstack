// Package remotewrite reads what a Prometheus server sends with `remote_write`: the
// protocol's version 1.0 (prometheus.WriteRequest, as snappy). It turns a request
// into OTLP metrics, so that the series cap, the time limits, the running totals and
// the usage counts are the ones every other export has.
//
// Version 1.0 does not say with a sample what type its metric has. Types come in
// requests of their own, once a minute, and Types keeps them.
package remotewrite

import (
	"errors"
	"fmt"
	"math"
	"slices"

	"github.com/klauspost/compress/snappy"
	"google.golang.org/protobuf/encoding/protowire"
)

// Request is one write request. Prometheus sends samples or types, never both in
// one; another sender may.
type Request struct {
	Series []Series
	// Types has the type of each metric family that the request names one for.
	Types map[string]string
}

// Series is one time series with its new samples.
type Series struct {
	Name          string // the label __name__
	Job, Instance string
	Labels        []Label // the others
	Samples       []Sample
	// Histograms holds the times of the native histograms, which are not stored.
	Histograms []int64
}

// Label is one name and value.
type Label struct{ Name, Value string }

// Sample is one value. At is in milliseconds since 1970.
type Sample struct {
	At    int64
	Value float64
}

// Samples is how many samples the request has, native histograms not among them.
func (r Request) Samples() (n int) {
	for i := range r.Series {
		n += len(r.Series[i].Samples)
	}
	return n
}

// Names is every metric whose kind Metrics has to know, once.
func (r Request) Names() []string {
	names := make([]string, 0, len(r.Series))
	for i := range r.Series {
		if !r.Series[i].isBucket() {
			names = append(names, r.Series[i].Name)
		}
	}
	slices.Sort(names)
	return slices.Compact(names)
}

// ErrTooLarge is a request that is over the limit once decompressed.
var ErrTooLarge = errors.New("the request is too large once decompressed")

// What the family types are called in the protocol and in exporters' own pages, by
// their number in it. "unknown" is what an exporter calls untyped.
var typeNames = []string{"unknown", "counter", "gauge", "histogram", "gaugehistogram", "summary", "info", "stateset"}

const (
	typeUnknown   = "unknown"
	typeCounter   = "counter"
	typeHistogram = "histogram"
	typeSummary   = "summary"
)

// The fields that are read, from prompb/remote.proto and prompb/types.proto: a
// field's number and wire type, as they are on the wire. One with another wire type
// is not that field.
const (
	asVarint  = uint64(protowire.VarintType)
	asFixed64 = uint64(protowire.Fixed64Type)
	asBytes   = uint64(protowire.BytesType)

	requestSeries   = 1<<3 | asBytes
	requestMetadata = 3<<3 | asBytes

	seriesLabel     = 1<<3 | asBytes
	seriesSample    = 2<<3 | asBytes
	seriesHistogram = 4<<3 | asBytes

	labelName  = 1<<3 | asBytes
	labelValue = 2<<3 | asBytes

	sampleValue = 1<<3 | asFixed64
	sampleTime  = 2<<3 | asVarint

	histogramTime = 15<<3 | asVarint

	metadataType   = 1<<3 | asVarint
	metadataFamily = 2<<3 | asBytes
)

// Decode reads a request's body. limit is the most bytes it may have once
// decompressed: the body begins with that size, which is checked before memory is
// set aside for it.
func Decode(body []byte, limit int) (Request, error) {
	req := Request{Types: map[string]string{}}
	size, err := snappy.DecodedLen(body)
	if err != nil {
		return req, fmt.Errorf("not a snappy block: %w", err)
	}
	if size > limit {
		return req, ErrTooLarge
	}
	raw, err := snappy.Decode(nil, body)
	if err != nil {
		return req, fmt.Errorf("not a snappy block: %w", err)
	}
	return req, eachField(raw, func(tag, _ uint64, value []byte) error {
		switch tag {
		case requestSeries:
			series, err := decodeSeries(value)
			if err != nil {
				return err
			}
			req.Series = append(req.Series, series)
		case requestMetadata:
			return req.decodeType(value)
		}
		return nil
	})
}

func decodeSeries(msg []byte) (s Series, err error) {
	err = eachField(msg, func(tag, _ uint64, value []byte) error {
		switch tag {
		case seriesLabel:
			return s.decodeLabel(value)
		case seriesSample:
			var sample Sample
			s.Samples = append(s.Samples, sample)
			return eachField(value, s.Samples[len(s.Samples)-1].field)
		case seriesHistogram:
			var at int64
			err := eachField(value, func(tag, number uint64, _ []byte) error {
				if tag == histogramTime {
					at = int64(number)
				}
				return nil
			})
			s.Histograms = append(s.Histograms, at)
			return err
		}
		return nil
	})
	if err == nil && s.Name == "" {
		err = errors.New("a series has no __name__")
	}
	return s, err
}

func (s *Series) decodeLabel(msg []byte) error {
	var l Label
	err := eachField(msg, func(tag, _ uint64, value []byte) error {
		switch tag {
		case labelName:
			l.Name = string(value)
		case labelValue:
			l.Value = string(value)
		}
		return nil
	})
	switch l.Name {
	case "__name__":
		s.Name = l.Value
	case "job":
		s.Job = l.Value
	case "instance":
		s.Instance = l.Value
	default:
		s.Labels = append(s.Labels, l)
	}
	return err
}

func (s *Sample) field(tag, number uint64, _ []byte) error {
	switch tag {
	case sampleValue:
		s.Value = math.Float64frombits(number)
	case sampleTime:
		s.At = int64(number)
	}
	return nil
}

// decodeType notes the type of one family. Two exporters can disagree about one, and
// the order in which Prometheus names them is another each time: the type that comes
// first in typeNames is taken, and "unknown" only if it is the only one.
func (r *Request) decodeType(msg []byte) error {
	number, family := 0, ""
	err := eachField(msg, func(tag, n uint64, value []byte) error {
		switch tag {
		case metadataType:
			if n < uint64(len(typeNames)) {
				number = int(n)
			}
		case metadataFamily:
			family = string(value)
		}
		return nil
	})
	if err != nil || family == "" {
		return err
	}
	if have := slices.Index(typeNames, r.Types[family]); have > 0 && (number == 0 || have < number) {
		return nil
	}
	r.Types[family] = typeNames[number]
	return nil
}

// eachField calls read with each field of a protobuf message: its tag, and its
// value as a number or as bytes, whichever it is. Fields of groups are left out.
func eachField(msg []byte, read func(tag, number uint64, value []byte) error) error {
	for len(msg) > 0 {
		tag, n := protowire.ConsumeVarint(msg)
		if n < 0 {
			return protowire.ParseError(n)
		}
		msg = msg[n:]
		field, wire := protowire.DecodeTag(tag)
		if field < protowire.MinValidNumber {
			return errors.New("invalid field number")
		}
		var number uint64
		var value []byte
		switch wire {
		case protowire.VarintType:
			number, n = protowire.ConsumeVarint(msg)
		case protowire.Fixed64Type:
			number, n = protowire.ConsumeFixed64(msg)
		case protowire.BytesType:
			value, n = protowire.ConsumeBytes(msg)
		default:
			n = protowire.ConsumeFieldValue(field, wire, msg)
		}
		if n < 0 {
			return protowire.ParseError(n)
		}
		msg = msg[n:]
		if err := read(tag, number, value); err != nil {
			return err
		}
	}
	return nil
}
