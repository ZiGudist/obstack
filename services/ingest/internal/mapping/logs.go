package mapping

import (
	"maps"
	"strings"

	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog"
)

// LogRows maps a decoded log payload to obstack.logs rows. Trace context is kept
// as-is: a record without it gets empty ids, which is a first-class case (not
// every log line happens inside a span) and sorts to the head of the ordering
// key rather than polluting a trace's range read. rejected holds the records whose
// time is too long ago or too far ahead, for the sender to be told.
func LogRows(workspaceID string, ld plog.Logs) (rows []LogRow, rejected Rejected) {
	arrived := pcommon.NewTimestampFromTime(Now())
	rows = make([]LogRow, 0, ld.LogRecordCount())
	for _, rl := range ld.ResourceLogs().All() {
		res := mapResource(rl.Resource().Attributes())
		for _, sl := range rl.ScopeLogs().All() {
			for _, record := range sl.LogRecords().All() {
				at := logTime(record, arrived)
				if rejected.LogTimes.refuses(res.service, at) {
					continue
				}
				rows = append(rows, mapLogRecord(workspaceID, res, record, at))
			}
		}
	}
	return rows, rejected
}

func logTime(record plog.LogRecord, arrived pcommon.Timestamp) pcommon.Timestamp {
	// Emitters that cannot read the wall clock (browser exporters, some log
	// bridges) leave Timestamp unset and only fill ObservedTimestamp — the time
	// the pipeline saw the record, which is the better answer than no time at
	// all. With neither, the time it arrived here is the first anyone saw of it;
	// zero would partition the row into 1970, where it would never be found.
	ts := record.Timestamp()
	if ts == 0 {
		ts = record.ObservedTimestamp()
	}
	if ts == 0 {
		ts = arrived
	}
	return ts
}

func mapLogRecord(workspaceID string, res resource, record plog.LogRecord, at pcommon.Timestamp) LogRow {
	// The column is a UInt8 and the spec's range is 0..24; anything outside it
	// is a broken emitter, and clamping keeps the row rather than losing the
	// message it carries.
	severity := record.SeverityNumber()
	if severity < 0 {
		severity = 0
	}
	if severity > 255 {
		severity = 255
	}

	attrs := record.Attributes()

	row := LogRow{
		WorkspaceID:    workspaceID,
		Timestamp:      at.AsTime(),
		TraceID:        record.TraceID().String(),
		SpanID:         record.SpanID().String(),
		SeverityNumber: uint8(severity),
		SeverityText:   clipName(record.SeverityText()),
		Body:           record.Body().AsString(),
		Service:        res.service,

		// Log-record GenAI content (D38 FINAL / D42): attrStr returns "" when
		// the attribute is absent, which is the honest fill for a log record
		// that carries neither — this is not gated on any layer classification,
		// unlike the span-attribute form.
		Prompt:     attrStr(attrs, attrGenAIInputMessages),
		Completion: attrStr(attrs, attrGenAIOutputMessages),

		K8sNamespace: res.k8sNamespace,
		K8sPod:       res.k8sPod,
		K8sContainer: res.k8sContainer,

		// The two content keys are excluded here unconditionally, same as the
		// span form (D8 amendment extended to logs): a second copy in the
		// uncompressed Map would be pure waste whether or not this record
		// actually carried them.
		Attributes:         flattenAttributes(attrs, attrGenAIInputMessages, attrGenAIOutputMessages),
		ResourceAttributes: res.attributes,
	}
	readEventName(&row, record)
	return row
}

// OTLP has an event_name beside the body, and two kinds of sender put their
// message there. Logflare, which sends Supabase's log drains, puts the text in
// event_name and the fields in a map body. Claude Code and others send no body at
// all, some with the name in the older event.name attribute.
const attrEventName = "event.name"

// Bounds for the fields lifted out of one map body. Log attributes had no limit
// to follow: 128 is OpenTelemetry's own default for a log record, and the key
// bound keeps deep nesting from repeating long prefixes.
const (
	maxLiftedAttrs = 128
	maxLiftedKey   = 256
)

// readEventName makes the event name the row's message where the body has none.
// It changes the body and the attributes, and no other column.
func readEventName(row *LogRow, record plog.LogRecord) {
	name := record.EventName()

	if row.Body == "" {
		// Readers tell a row that only carries GenAI content from a log line by
		// its empty body, so that one stays empty.
		if row.Prompt == "" && row.Completion == "" {
			if name == "" {
				name = attrStr(record.Attributes(), attrEventName)
			}
			row.Body = name
		}
		return
	}

	// OpenTelemetry's GenAI events use the name as a type, not as a message.
	if name == "" || record.Body().Type() != pcommon.ValueTypeMap || strings.HasPrefix(name, "gen_ai.") {
		return
	}
	lifted, all := liftFields(record.Body().Map(), row.Attributes)
	maps.Copy(row.Attributes, lifted)
	if all {
		row.Body = name
	} else {
		// Something in the body is not in the attributes, so its text stays.
		row.Body = name + "\n" + row.Body
	}
}

// liftFields renders a map body as attributes, one dotted key per field. all is
// false when a field was left out: GenAI content, or a key that attrs already
// holds with another value. Past a bound it lifts nothing.
func liftFields(body pcommon.Map, attrs map[string]string) (lifted map[string]string, all bool) {
	lifted, all = make(map[string]string, body.Len()), true

	var lift func(prefix string, m pcommon.Map) bool
	lift = func(prefix string, m pcommon.Map) bool {
		for k, v := range m.All() {
			key := prefix + k
			if len(key) > maxLiftedKey {
				return false
			}
			if v.Type() == pcommon.ValueTypeMap && v.Map().Len() > 0 && !isGenAIContent(key) {
				if !lift(key+".", v.Map()) {
					return false
				}
				continue
			}
			if holdsGenAIContent(key, v) {
				all = false
				continue
			}
			text := v.AsString()
			taken, clash := attrs[key]
			if !clash {
				taken, clash = lifted[key]
			}
			if clash {
				all = all && taken == text
				continue
			}
			if len(attrs)+len(lifted) == maxLiftedAttrs {
				return false
			}
			lifted[key] = text
		}
		return true
	}

	if !lift("", body) {
		return nil, false
	}
	return lifted, all
}

// isGenAIContent reports a key that is, or is under, one of the names GenAI
// content travels by, at any depth: a.gen_ai.prompt.0.content is one.
func isGenAIContent(key string) bool {
	key = "." + key + "."
	for _, name := range []string{attrGenAIInputMessages, attrGenAIOutputMessages, attrGenAIPrompt, attrGenAICompletion} {
		if strings.Contains(key, "."+name+".") {
			return true
		}
	}
	return false
}

// holdsGenAIContent looks inside v too, because a list is stored as one JSON
// value. Nesting too deep to read counts as content: it is then left out.
func holdsGenAIContent(key string, v pcommon.Value) bool {
	if len(key) > maxLiftedKey || isGenAIContent(key) {
		return true
	}
	switch v.Type() {
	case pcommon.ValueTypeMap:
		for k, inner := range v.Map().All() {
			if holdsGenAIContent(key+"."+k, inner) {
				return true
			}
		}
	case pcommon.ValueTypeSlice:
		for _, inner := range v.Slice().All() {
			if holdsGenAIContent(key, inner) {
				return true
			}
		}
	}
	return false
}
