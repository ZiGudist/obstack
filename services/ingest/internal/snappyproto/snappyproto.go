// Package snappyproto reads a protobuf message that came as one snappy block, which is
// how Prometheus and the agents of Grafana Loki send. It reads the few fields that are
// asked for, without the generated code and the dependencies of either project.
package snappyproto

import (
	"errors"
	"fmt"

	"github.com/klauspost/compress/snappy"
	"google.golang.org/protobuf/encoding/protowire"
)

// ErrTooLarge is a message that is over the limit once decompressed.
var ErrTooLarge = errors.New("the request is too large once decompressed")

// The wire types that are read. A field's tag is its number, shifted, with one of them:
// 1<<3 | Bytes is field 1, as a message or a string. A field with another wire type than
// the one it is known by is not that field.
const (
	Varint  = uint64(protowire.VarintType)
	Fixed64 = uint64(protowire.Fixed64Type)
	Bytes   = uint64(protowire.BytesType)
)

// Unpack is the message in body. limit is the most bytes it may have once decompressed:
// the block begins with that size, which is checked before memory is set aside for it.
func Unpack(body []byte, limit int) ([]byte, error) {
	size, err := snappy.DecodedLen(body)
	if err == nil && size > limit {
		return nil, ErrTooLarge
	}
	var msg []byte
	if err == nil {
		msg, err = snappy.Decode(nil, body)
	}
	if err != nil {
		return nil, fmt.Errorf("not a snappy block: %w", err)
	}
	return msg, nil
}

// EachField calls read with each field of a message: its tag, and its value as a number
// or as bytes, whichever it is. Fields of groups are left out.
func EachField(msg []byte, read func(tag, number uint64, value []byte) error) error {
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
