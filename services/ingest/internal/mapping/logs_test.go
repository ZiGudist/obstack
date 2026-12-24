package mapping_test

import (
	"fmt"
	"maps"
	"strings"
	"testing"

	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/plog"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
)

// mapLog maps one record. A nil body leaves the record's body unset.
func mapLog(t *testing.T, eventName string, body any, attrs map[string]any) mapping.LogRow {
	t.Helper()
	ld := plog.NewLogs()
	rl := ld.ResourceLogs().AppendEmpty()
	rl.Resource().Attributes().PutStr("service.name", "postgres.logs")
	rl.Resource().Attributes().PutStr("service.namespace", "abcdefghijklmnopqrst")
	record := rl.ScopeLogs().AppendEmpty().LogRecords().AppendEmpty()
	record.SetTimestamp(pcommon.NewTimestampFromTime(start))
	record.SetSeverityNumber(plog.SeverityNumberError)
	record.SetTraceID(traceID)
	record.SetSpanID(spanID)
	record.SetEventName(eventName)
	if err := record.Body().FromRaw(body); err != nil {
		t.Fatal(err)
	}
	if err := record.Attributes().FromRaw(attrs); err != nil {
		t.Fatal(err)
	}
	rows, _ := mapping.LogRows(workspaceID, ld)
	if len(rows) != 1 {
		t.Fatalf("got %d rows, want 1", len(rows))
	}
	return rows[0]
}

func wantLog(t *testing.T, row mapping.LogRow, body string, attrs map[string]string) {
	t.Helper()
	if row.Body != body {
		t.Errorf("body = %q\nwant   %q", row.Body, body)
	}
	if !maps.Equal(row.Attributes, attrs) {
		t.Errorf("attributes = %v\nwant         %v", row.Attributes, attrs)
	}
}

// The shape Supabase's log drain sends: Logflare 1.57.4 with its default
// settings, as seen from the running exporter.
func TestLogEventNameWithMapBodyIsTheMessage(t *testing.T) {
	row := mapLog(t, `ERROR:  relation "missing_table" does not exist`, map[string]any{
		"id":      "644ada9e-7f7a-4cf9-a4f1-e4faf3c3a3b0",
		"project": "default",
		"metadata": map[string]any{
			"host":     "db-default",
			"parsed":   map[string]any{"error_severity": "ERROR", "session_line_num": int64(3)},
			"context":  []any{map[string]any{"pid": int64(7)}},
			"response": map[string]any{},
		},
	}, nil)

	wantLog(t, row, `ERROR:  relation "missing_table" does not exist`, map[string]string{
		"id":                               "644ada9e-7f7a-4cf9-a4f1-e4faf3c3a3b0",
		"project":                          "default",
		"metadata.host":                    "db-default",
		"metadata.parsed.error_severity":   "ERROR",
		"metadata.parsed.session_line_num": "3",
		"metadata.context":                 `[{"pid":7}]`,
		"metadata.response":                "{}",
	})
}

// Only the body and the attributes may differ from the same record without an
// event name, even when the body names the other columns.
func TestLogEventNameChangesNoOtherColumn(t *testing.T) {
	body := map[string]any{
		"service.name":    "other",
		"trace_id":        "ffffffffffffffffffffffffffffffff",
		"span_id":         "ffffffffffffffff",
		"severity_number": int64(1),
		"severity_text":   "TRACE",
		"timestamp":       int64(1),
		"k8s.pod.name":    "other",
	}
	with, without := mapLog(t, "message", body, nil), mapLog(t, "", body, nil)

	if with.Body != "message" || with.Attributes["service.name"] != "other" {
		t.Fatalf("the body was not read: %+v", with)
	}
	with.Body, with.Attributes = without.Body, without.Attributes
	if got, want := fmt.Sprintf("%+v", with), fmt.Sprintf("%+v", without); got != want {
		t.Errorf("row = %s\nwant  %s", got, want)
	}
	if with.Service != "postgres.logs" || with.SeverityNumber != 17 || !with.Timestamp.Equal(start) ||
		with.TraceID != "4bf92f3577b34da6a3ce929d0e0e4736" || with.SpanID != "00f067aa0ba902b7" {
		t.Errorf("row = %+v", with)
	}
}

// The attribute wins, and the value that lost stays readable in the body.
func TestLogAttributeWinsOverBodyField(t *testing.T) {
	wantLog(t, mapLog(t, "message", map[string]any{
		"metadata": map[string]any{"level": "info", "host": "db"},
	}, map[string]any{"metadata.level": "error"}),
		"message\n"+`{"metadata":{"host":"db","level":"info"}}`,
		map[string]string{"metadata.level": "error", "metadata.host": "db"})

	// Equal values lose nothing.
	wantLog(t, mapLog(t, "message", map[string]any{"level": "info"}, map[string]any{"level": "info"}),
		"message", map[string]string{"level": "info"})
}

// GenAI content has its own columns and never reaches the attributes, however
// the body spells the key. It stays in the body text, where it was before.
func TestLogBodyNeverPutsGenAIContentInAttributes(t *testing.T) {
	const secret = "my private question"
	messages := []any{map[string]any{"role": "user", "content": secret}}
	for name, body := range map[string]map[string]any{
		"top level":            {"gen_ai.input.messages": secret},
		"output":               {"gen_ai.output.messages": messages},
		"a map of its own":     {"gen_ai.input.messages": map[string]any{"content": secret}},
		"older names":          {"gen_ai.prompt": secret, "gen_ai.completion": secret},
		"one per field":        {"gen_ai.prompt.0.content": secret},
		"nested key":           {"a": map[string]any{"b": map[string]any{"gen_ai.input.messages": messages}}},
		"key made by nesting":  {"gen_ai": map[string]any{"input": map[string]any{"messages": messages}}},
		"made by nesting, low": {"a": map[string]any{"gen_ai.output": map[string]any{"messages": secret}}},
		"inside a list":        {"events": []any{map[string]any{"gen_ai.input.messages": secret}}},
		"list in a list":       {"events": []any{[]any{map[string]any{"gen_ai": map[string]any{"input.messages": secret}}}}},
	} {
		t.Run(name, func(t *testing.T) {
			body["level"] = "info"
			row := mapLog(t, "app.answer", body, nil)
			if !maps.Equal(row.Attributes, map[string]string{"level": "info"}) {
				t.Errorf("attributes = %v, want the level alone", row.Attributes)
			}
			if !strings.HasPrefix(row.Body, "app.answer\n{") || !strings.Contains(row.Body, secret) {
				t.Errorf("body = %q, want the message and the original text", row.Body)
			}
			if row.Prompt != "" || row.Completion != "" {
				t.Errorf("prompt/completion = %q/%q, want both empty", row.Prompt, row.Completion)
			}
		})
	}
}

// OpenTelemetry's own GenAI events use the event name as a type, not a message.
func TestGenAIEventWithABodyIsStoredAsItCame(t *testing.T) {
	attrs := map[string]any{"gen_ai.system": "openai", "gen_ai.input.messages": inputMessagesFixture}
	row := mapLog(t, "gen_ai.user.message", map[string]any{"content": "hello", "role": "user"}, attrs)
	wantLog(t, row, `{"content":"hello","role":"user"}`, map[string]string{"gen_ai.system": "openai"})
	if row.Prompt != inputMessagesFixture {
		t.Errorf("prompt = %q, want %q", row.Prompt, inputMessagesFixture)
	}
}

// Without an event name, or with a body that is not a map, nothing is lifted.
func TestLogWithoutEventNameOrMapBodyIsStoredAsItCame(t *testing.T) {
	attrs, kept := map[string]any{"k": "v"}, map[string]string{"k": "v"}
	wantLog(t, mapLog(t, "", map[string]any{"a": map[string]any{"b": "c"}}, attrs), `{"a":{"b":"c"}}`, kept)
	wantLog(t, mapLog(t, "", map[string]any{"a": "b"}, map[string]any{"event.name": "x"}),
		`{"a":"b"}`, map[string]string{"event.name": "x"})
	wantLog(t, mapLog(t, "user.login", "a plain line", attrs), "a plain line", kept)
	wantLog(t, mapLog(t, "user.login", []any{"x"}, attrs), `["x"]`, kept)
}

// Past a bound no field is lifted, and the body keeps all of them.
func TestLogBodyPastTheBoundsStaysText(t *testing.T) {
	fields := func(n int) map[string]any {
		m := make(map[string]any, n)
		for i := range n {
			m[fmt.Sprintf("f%03d", i)] = "v"
		}
		return m
	}
	attrs, kept := map[string]any{"k": "v"}, map[string]string{"k": "v"}

	if row := mapLog(t, "message", fields(127), attrs); row.Body != "message" || len(row.Attributes) != 128 {
		t.Errorf("at the bound: body %q, %d attributes, want the message and 128", row.Body, len(row.Attributes))
	}

	deep := map[string]any{"end": "of the line"}
	for range 200 {
		deep = map[string]any{"d": deep}
	}
	for name, body := range map[string]map[string]any{
		"too many":     fields(128),
		"key too long": {"a": "b", strings.Repeat("k", 257): "v"},
		"too deep":     deep,
		"deep in list": {"a": []any{deep}},
	} {
		t.Run(name, func(t *testing.T) {
			wantLog(t, mapLog(t, "message", body, attrs), "message\n"+mapLog(t, "", body, attrs).Body, kept)
		})
	}
}

// Claude Code and others send the name alone. Without this the line is blank.
func TestLogWithEmptyBodyShowsItsEventName(t *testing.T) {
	old := map[string]any{"event.name": "claude_code.tool_result", "tool_name": "Bash"}
	kept := map[string]string{"event.name": "claude_code.tool_result", "tool_name": "Bash"}
	wantLog(t, mapLog(t, "", nil, old), "claude_code.tool_result", kept)
	wantLog(t, mapLog(t, "", "", old), "claude_code.tool_result", kept)
	wantLog(t, mapLog(t, "tool_result", nil, old), "tool_result", kept)
	wantLog(t, mapLog(t, "tool_result", nil, nil), "tool_result", nil)
	wantLog(t, mapLog(t, "gen_ai.evaluation.result", nil, map[string]any{"gen_ai.system": "openai"}),
		"gen_ai.evaluation.result", map[string]string{"gen_ai.system": "openai"})
	wantLog(t, mapLog(t, "", nil, map[string]any{"k": "v"}), "", map[string]string{"k": "v"})
}

// The Logs screen and the trace view tell a row that only carries a prompt or an
// answer from a log line by its empty body, so its name must not fill it.
func TestGenAIContentCarrierKeepsItsEmptyBody(t *testing.T) {
	for _, key := range []string{"gen_ai.input.messages", "gen_ai.output.messages"} {
		row := mapLog(t, "gen_ai.client.inference.operation.details", nil,
			map[string]any{key: inputMessagesFixture, "event.name": "gen_ai.client.inference.operation.details"})
		wantLog(t, row, "", map[string]string{"event.name": "gen_ai.client.inference.operation.details"})
		if row.Prompt+row.Completion != inputMessagesFixture {
			t.Errorf("%s: prompt/completion = %q/%q", key, row.Prompt, row.Completion)
		}
	}
}
