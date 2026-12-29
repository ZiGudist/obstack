// Package lokipush reads what an agent sends to Grafana Loki's push API: Alloy,
// Promtail and Docker's Loki driver as protobuf in a snappy block (logproto.PushRequest),
// Fluent Bit as JSON, and Vector as either, whichever its compression asks for.
package lokipush

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/ZiGudist/obstack/services/ingest/internal/shape"
	"github.com/ZiGudist/obstack/services/ingest/internal/snappyproto"
)

// Request is one push. A stream or a line that cannot be read is not in it, and costs no
// other: Unread counts those.
type Request struct {
	Streams []Stream
	Unread  Unread
}

// Stream is some lines that have the same labels.
type Stream struct {
	Labels  []Label
	Entries []Entry
}

// Label is one name and value, of a stream or of a line's structured metadata.
type Label struct{ Name, Value string }

// Entry is one line. At is in nanoseconds since 1970, or 0 where the sender gave no time.
type Entry struct {
	At       int64
	Line     string
	Metadata []Label
}

// Unread is how many lines could not be read, and what is wrong with the first.
type Unread struct {
	Lines int
	Why   string
}

func (u *Unread) add(lines int, why string) {
	if u.Lines == 0 {
		u.Why = why
	}
	u.Lines += lines
}

const (
	badLabels = `the labels of a stream have to read like {app="shop", env="live"}`
	badValues = "a stream has to be an object with stream, its labels, and values, its lines"
	badEntry  = "a line has to be an array of its time in nanoseconds, as a string, and its text"
	badCount  = "a stream and a line can have at most 128 labels each"
)

// maxLabels is how many entries of structured metadata Loki itself takes with a line. Of a
// stream's labels it takes fewer.
const maxLabels = 128

// add takes a stream, less the lines that have too many labels of their own.
func (r *Request) add(s Stream) {
	lines := len(s.Entries)
	s.Entries = slices.DeleteFunc(s.Entries, func(e Entry) bool {
		return len(s.Labels) > maxLabels || len(e.Metadata) > maxLabels
	})
	if refused := lines - len(s.Entries); refused > 0 {
		r.Unread.add(refused, badCount)
	}
	if len(s.Entries) > 0 {
		r.Streams = append(r.Streams, s)
	}
}

// The fields that are read, from pkg/push/push.proto of Loki.
const (
	requestStream = 1<<3 | snappyproto.Bytes

	streamLabels = 1<<3 | snappyproto.Bytes
	streamEntry  = 2<<3 | snappyproto.Bytes

	entryTime     = 1<<3 | snappyproto.Bytes
	entryLine     = 2<<3 | snappyproto.Bytes
	entryMetadata = 3<<3 | snappyproto.Bytes

	timeSeconds = 1<<3 | snappyproto.Varint
	timeNanos   = 2<<3 | snappyproto.Varint

	labelName  = 1<<3 | snappyproto.Bytes
	labelValue = 2<<3 | snappyproto.Bytes
)

// Decode reads a protobuf body. limit is the most bytes it may have once decompressed.
func Decode(body []byte, limit int) (req Request, err error) {
	msg, err := snappyproto.Unpack(body, limit)
	if err == nil {
		err = shape.Proto(shape.LokiPush, msg)
	}
	if err != nil {
		return req, err
	}
	err = snappyproto.EachField(msg, func(tag, _ uint64, value []byte) error {
		if tag != requestStream {
			return nil
		}
		var labels string
		var stream Stream
		if err := snappyproto.EachField(value, func(tag, _ uint64, value []byte) error {
			switch tag {
			case streamLabels:
				labels = string(value)
			case streamEntry:
				entry, err := decodeEntry(value)
				stream.Entries = append(stream.Entries, entry)
				return err
			}
			return nil
		}); err != nil {
			return err
		}
		if len(stream.Entries) == 0 {
			return nil
		}
		var ok bool
		if stream.Labels, ok = parseLabels(labels); !ok {
			req.Unread.add(len(stream.Entries), badLabels)
			return nil
		}
		req.add(stream)
		return nil
	})
	return req, err
}

func decodeEntry(msg []byte) (e Entry, err error) {
	err = snappyproto.EachField(msg, func(tag, _ uint64, value []byte) error {
		switch tag {
		case entryTime:
			var seconds, nanos int64
			err := snappyproto.EachField(value, func(tag, number uint64, _ []byte) error {
				switch tag {
				case timeSeconds:
					seconds = int64(number)
				case timeNanos:
					nanos = int64(int32(number))
				}
				return nil
			})
			e.At = unixNano(seconds, nanos)
			return err
		case entryLine:
			e.Line = string(value)
		case entryMetadata:
			var l Label
			err := snappyproto.EachField(value, func(tag, _ uint64, value []byte) error {
				switch tag {
				case labelName:
					l.Name = string(value)
				case labelValue:
					l.Value = string(value)
				}
				return nil
			})
			e.Metadata = append(e.Metadata, l)
			return err
		}
		return nil
	})
	return e, err
}

// unixNano is the first or the last time there is for one that is out of range, for the
// time limits to refuse, where the overflow would be some other time.
func unixNano(seconds, nanos int64) int64 {
	switch most := int64(math.MaxInt64/time.Second) - 1; {
	case seconds > most:
		return math.MaxInt64
	case seconds < -most:
		return math.MinInt64
	}
	return seconds*int64(time.Second) + nanos
}

// parseLabels reads the labels of a stream the way Loki writes them:
// {app="shop", env="live"}, with the values quoted like a Go string.
func parseLabels(s string) (labels []Label, ok bool) {
	s, ok = strings.CutPrefix(strings.TrimSpace(s), "{")
	if !ok {
		return nil, false
	}
	for {
		s = strings.TrimLeft(s, ", \t\n")
		if s == "}" {
			return labels, true
		}
		var l Label
		if quoted, err := strconv.QuotedPrefix(s); err == nil { // a name with a dot in it
			l.Name, _ = strconv.Unquote(quoted)
			s = s[len(quoted):]
			if s, ok = strings.CutPrefix(strings.TrimSpace(s), "="); !ok {
				return nil, false
			}
		} else {
			if l.Name, s, ok = strings.Cut(s, "="); !ok {
				return nil, false
			}
			l.Name = strings.TrimSpace(l.Name)
		}
		s = strings.TrimSpace(s)
		quoted, err := strconv.QuotedPrefix(s)
		if err != nil || l.Name == "" {
			return nil, false
		}
		l.Value, _ = strconv.Unquote(quoted)
		labels, s = append(labels, l), s[len(quoted):]
	}
}

// DecodeJSON reads a JSON body: {"streams":[{"stream":{…},"values":[["<ns>","<line>",{…}]]}]}.
func DecodeJSON(body []byte) (req Request, err error) {
	var push struct {
		Streams *[]json.RawMessage `json:"streams"`
	}
	if err := json.Unmarshal(body, &push); err != nil {
		return req, err
	}
	if push.Streams == nil {
		return req, errors.New(`there is no "streams" in it`)
	}
	lines := 0
	for _, raw := range *push.Streams {
		var stream struct {
			Stream map[string]text   `json:"stream"`
			Values []json.RawMessage `json:"values"`
		}
		if err := json.Unmarshal(raw, &stream); err != nil {
			req.Unread.add(max(1, len(stream.Values)), badValues)
			continue
		}
		if lines += len(stream.Values); lines > shape.MaxRecords {
			return Request{}, shape.ErrTooMany
		}
		entries := make([]Entry, 0, len(stream.Values))
		for _, raw := range stream.Values {
			if entry, ok := readEntry(raw); ok {
				entries = append(entries, entry)
			} else {
				req.Unread.add(1, badEntry)
			}
		}
		req.add(Stream{asLabels(stream.Stream), entries})
	}
	return req, nil
}

func readEntry(raw json.RawMessage) (e Entry, ok bool) {
	var parts []json.RawMessage
	if err := json.Unmarshal(raw, &parts); err != nil || len(parts) < 2 {
		return e, false
	}
	var at, line text
	if json.Unmarshal(parts[0], &at) != nil || json.Unmarshal(parts[1], &line) != nil {
		return e, false
	}
	e.Line = string(line)
	var err error
	if e.At, err = strconv.ParseInt(string(at), 10, 64); err != nil {
		return e, false
	}
	if len(parts) > 2 {
		var metadata map[string]text
		if json.Unmarshal(parts[2], &metadata) != nil {
			return e, false
		}
		e.Metadata = asLabels(metadata)
	}
	return e, true
}

func asLabels(m map[string]text) []Label {
	labels := make([]Label, 0, len(m))
	for name, value := range m {
		labels = append(labels, Label{name, string(value)})
	}
	return labels
}

// text is a JSON string, or any other value as it is written. Loki takes strings only,
// but a number is no reason to lose the line it stands beside.
type text string

func (t *text) UnmarshalJSON(raw []byte) error {
	switch raw[0] {
	case 'n': // null
		return nil
	case '"':
	default:
		*t = text(raw)
		return nil
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return fmt.Errorf("unreadable text: %w", err)
	}
	*t = text(s)
	return nil
}
