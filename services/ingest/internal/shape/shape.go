// Package shape looks at what a request would become before anything decodes it.
//
// The limit on a body counts its bytes. What comes of them has no limit of its own: an
// empty record is two bytes in a body and hundreds in memory, a list inside a list is one
// more function call inside the last, and what a resource says is stored with every record
// under it. Memory and stack that run out are no panic, so nothing recovers from it, and
// the process ends for every workspace.
package shape

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"

	"google.golang.org/protobuf/encoding/protowire"
)

// Whoever sends in earnest stays below these, also with a body of 16 MiB: each record in it
// would have less than 68 bytes, and each attribute with its name and value less than 12.
const (
	// MaxRecords is how many spans, log records or data points a request may hold. Each
	// quantile of a summary is one, for it is stored as one.
	MaxRecords = 250_000
	// MaxParts counts them and everything inside them that is a message of its own:
	// events, links, the entries of a list, and an attribute twice, for its value is one.
	// In JSON it is a limit on commas and lists too, those in a text included.
	MaxParts = 3_000_000
	// maxNesting is how many parts may be inside one another.
	maxNesting = 1_000
	// maxShared is how many bytes the records may have in common, counted once for each of
	// them: its resource, its scope, the name of its metric.
	maxShared = 512 << 20
)

var (
	// ErrTooMany is a request that would take too much memory. A smaller batch does not.
	ErrTooMany = fmt.Errorf("payload is over the limit of %d records or %d names and values, or its resource is too large for so many records; send smaller batches", MaxRecords, MaxParts)
	// ErrTooDeep is a value that is nested too deeply.
	ErrTooDeep = errors.New("a value is nested too deeply")

	errGroup  = errors.New("it has a field of the type group, which no message here has")
	errNoName = errors.New("a field has no name")
)

// Message is a protobuf message, as far as its fields are messages themselves.
type Message struct {
	fields map[protowire.Number]*Message
	record bool
	holder bool // records are somewhere inside
	ours   bool // a request that our own code decodes, with protowire
}

// The requests that ingest takes.
var (
	Traces, Logs, Metrics = otlp()

	// RemoteWrite is prometheus.WriteRequest, LokiPush logproto.PushRequest.
	RemoteWrite = &Message{ours: true, fields: fields{
		1: {holder: true, fields: fields{1: leaf, 2: record, 4: record}},
		3: leaf,
	}}
	LokiPush = &Message{ours: true, fields: fields{
		1: {holder: true, fields: fields{2: {record: true, fields: fields{3: leaf}}}},
	}}
)

type fields = map[protowire.Number]*Message

var leaf, record = &Message{}, &Message{record: true}

func otlp() (traces, logs, metrics *Message) {
	value, attribute := &Message{}, &Message{}
	value.fields = fields{5: {fields: fields{1: value}}, 6: {fields: fields{1: attribute}}}
	attribute.fields = fields{2: value}
	exemplar := &Message{fields: fields{7: attribute}}

	points := func(f fields) *Message {
		return &Message{holder: true, fields: fields{1: {record: true, fields: f}}}
	}
	request := func(ofScope *Message) *Message {
		scope := &Message{holder: true, fields: fields{1: {fields: fields{3: attribute}}, 2: ofScope}}
		resource := &Message{fields: fields{1: attribute, 3: leaf}}
		// 1000 is where scopes were before OTLP 0.15. The decoder still looks there.
		return &Message{fields: fields{1: {holder: true, fields: fields{1: resource, 2: scope, 1000: scope}}}}
	}
	numbers := points(fields{5: exemplar, 7: attribute})
	return request(&Message{record: true, fields: fields{
			9: attribute, 11: {fields: fields{3: attribute}}, 13: {fields: fields{4: attribute}}, 15: leaf,
		}}),
		request(&Message{record: true, fields: fields{5: value, 6: attribute}}),
		request(&Message{holder: true, fields: fields{
			5: numbers, 7: numbers,
			9:  points(fields{8: exemplar, 9: attribute}),
			10: points(fields{1: attribute, 8: leaf, 9: leaf, 11: exemplar}),
			11: points(fields{6: record, 7: attribute}),
			12: attribute,
		}})
}

type count struct {
	records, parts, shared int
	groups                 bool // may be there
}

func (c *count) add(isRecord bool, nesting int) error {
	c.parts++
	if isRecord {
		c.records++
	}
	switch {
	case c.records > MaxRecords, c.parts > MaxParts:
		return ErrTooMany
	case nesting > maxNesting:
		return ErrTooDeep
	}
	return nil
}

// share counts so many bytes that so many records have in common.
func (c *count) share(bytes, records int) error {
	if c.shared += bytes * records; c.shared > maxShared {
		return ErrTooMany
	}
	return nil
}

// Proto checks a request in protobuf. An error that is neither of the two above is that of
// a body that is no protobuf.
func Proto(m *Message, body []byte) error {
	return (&count{groups: m.ours}).proto(m, body, 1)
}

func (c *count) proto(m *Message, body []byte, nesting int) error {
	shared, before := 0, c.records
	for len(body) > 0 {
		number, kind, tag := protowire.ConsumeTag(body)
		if tag < 0 {
			return protowire.ParseError(tag)
		}
		if kind == protowire.StartGroupType && !c.groups {
			return errGroup // OTLP's library and protowire do not agree on where one ends
		}
		size := protowire.ConsumeFieldValue(number, kind, body[tag:])
		if size < 0 {
			return protowire.ParseError(size)
		}
		value := body[tag : tag+size]
		body = body[tag+size:]
		inner := m.fields[number]
		if inner == nil || !inner.record && !inner.holder {
			shared += size
		}
		if inner == nil || kind != protowire.BytesType {
			continue
		}
		if err := c.add(inner.record, nesting); err != nil {
			return err
		}
		value, _ = protowire.ConsumeBytes(value)
		if err := c.proto(inner, value, nesting+1); err != nil {
			return err
		}
	}
	return c.share(shared, c.records-before)
}

// JSON checks a request of OTLP in JSON. An error that is neither of the two above is that
// of a body that is no JSON.
func JSON(body []byte) error {
	return (&count{}).json(body)
}

func (c *count) json(body []byte) error {
	// The decoder does not stop at an error. It goes on with the next sign, which can stand
	// in a text. But it begins an entry of a list only at a bracket or a comma.
	if bytes.Count(body, []byte{','})+bytes.Count(body, []byte{'['}) > MaxParts {
		return ErrTooMany
	}
	if !json.Valid(body) {
		return json.Unmarshal(body, new(any)) // says what is wrong, and where
	}

	type bracket struct {
		at      int
		before  int  // the records before it
		holders int  // the size of the parts in it that hold records
		list    bool // or an object
		records bool // a list of them
	}
	open := []bracket{{}}
	records := false // the last text is the name of a list of them
	noName := false  // the last text is empty
	for i := 0; i < len(body); i++ {
		in := &open[len(open)-1]
		entry := false // the next one of a list begins, whatever it is: null is an empty record
		switch body[i] {
		case '"':
			from := i + 1
			for i = from; body[i] != '"'; i++ {
				if body[i] == '\\' {
					i++
				}
			}
			name := body[from:i]
			noName = len(name) == 0
			switch string(name) {
			case "spans", "logRecords", "log_records", "dataPoints", "data_points", "quantileValues", "quantile_values":
				records = true
			default:
				// A name can be written with escapes. No exporter does.
				records = bytes.IndexByte(name, '\\') >= 0
			}
		case ':':
			if noName {
				return errNoName // the decoder takes it for the end of the object
			}
		case ',':
			entry = in.list
		case '[':
			open = append(open, bracket{at: i, before: c.records, list: true, records: records})
			in = &open[len(open)-1]
			entry = !bytes.HasPrefix(bytes.TrimLeft(body[i+1:], " \t\r\n"), []byte{']'})
		case '{':
			if !in.list {
				if err := c.add(false, 0); err != nil {
					return err
				}
			}
			open = append(open, bracket{at: i, before: c.records})
		case ']', '}':
			last := *in
			open = open[:len(open)-1]
			inside := c.records - last.before
			if inside == 0 {
				continue
			}
			size := i - last.at
			open[len(open)-1].holders += size
			if !last.list {
				if err := c.share(size-last.holders, inside); err != nil {
					return err
				}
			}
		}
		if entry {
			if err := c.add(in.records, 0); err != nil {
				return err
			}
		}
		if len(open) > 2*maxNesting { // an object and a list for each part
			return ErrTooDeep
		}
	}
	return nil
}
