package mapping_test

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"go.opentelemetry.io/collector/pdata/ptrace"
	"go.opentelemetry.io/collector/pdata/ptrace/ptraceotlp"

	"github.com/ZiGudist/obstack/services/ingest/internal/mapping"
	"github.com/ZiGudist/obstack/services/ingest/internal/pricing"
)

// testdata/conventions holds what each tool really exported: the library ran
// against a stub model server, and its OTLP was kept and trimmed (request
// plumbing, machine details and long values are gone; names, ids, nesting,
// models, token counts and messages are as sent). The stub answered the first
// call of a conversation with 100 input and 20 output tokens, the call after a
// tool result with 150 and 30, and an embedding with 8. Claude Code's calls also
// had 3000 cached input tokens each, which its own attribute includes.

// wantCall is one call as its row must show it. Empty text means "do not care",
// except for the completion, where it means there is none.
type wantCall struct {
	span, system, requestModel, responseModel string
	in, out                                   uint32
	finish, prompt, completion                string // prompt and completion: a substring
}

const (
	question = "Weather in Cairo?"
	answer   = "It is 21 degrees and sunny in Cairo."
	mini     = "gpt-4o-mini"
	miniFull = "gpt-4o-mini-2024-07-18"
	embedder = "text-embedding-3-small"

	// The assembled forms, whole.
	asked      = `[{"role":"system","content":"Be brief."},{"role":"user","content":"Weather in Cairo?"}]`
	askedAgain = `{"role":"tool","content":"21 degrees, sunny","tool_call_id":"call_1"}]`
	calledTool = `[{"role":"assistant","tool_calls":[{"id":"call_1","name":"get_weather","arguments":"{\"city\":\"Cairo\"}"}]}]`
)

var conventionCases = []struct {
	file string
	// requests is how many calls the stub model server really answered. calls
	// may be longer: see the two cases that say why.
	requests int
	calls    []wantCall
	// layers is every other span's layer, by name.
	layers map[string]string
}{
	{
		file: "vercel-ai-7", requests: 4, // semconv v0.1.0 names
		calls: []wantCall{
			{"chat gpt-4o-mini", "openai", mini, miniFull, 100, 20, "tool-calls", question, `"name":"get_weather"`},
			{"chat gpt-4o-mini", "openai", mini, miniFull, 150, 30, "stop", "21 degrees, sunny", answer},
			{"chat gpt-4o-mini", "openai", mini, miniFull, 100, 20, "stop", question, answer},
			{"embeddings text-embedding-3-small", "openai", embedder, "", 8, 0, "", "", ""},
			// The SDK opens an outer embeddings span around the call. It has no
			// tokens, so only the number of calls is one too high.
			{"embeddings text-embedding-3-small", "openai", embedder, "", 0, 0, "", "", ""},
		},
		layers: map[string]string{
			"invoke_agent gpt-4o-mini": mapping.LayerAgent,
			"step 1":                   mapping.LayerAgent,
			"step 2":                   mapping.LayerAgent,
			"execute_tool get_weather": mapping.LayerTool,
		},
	},
	{
		file: "vercel-ai-6", requests: 4, // ai.* names
		calls: []wantCall{
			{"ai.generateText.doGenerate", "openai.chat", mini, miniFull, 100, 20, "tool-calls", question, `"toolName":"get_weather"`},
			{"ai.generateText.doGenerate", "openai.chat", mini, miniFull, 150, 30, "stop", "21 degrees, sunny", answer},
			{"ai.streamText.doStream", "openai.chat", mini, miniFull, 100, 20, "stop", question, answer},
			{"ai.embed.doEmbed", "openai.embedding", embedder, "", 8, 0, "", question, ""},
		},
		layers: map[string]string{
			"ai.generateText": mapping.LayerAgent,
			"ai.streamText":   mapping.LayerAgent,
			"ai.toolCall":     mapping.LayerTool,
			"ai.embed":        mapping.LayerOther,
		},
	},
	{
		file: "openinference-openai", requests: 3,
		calls: []wantCall{
			{"ChatCompletion", "openai", miniFull, "", 100, 20, "stop", asked, answer},
			{"CreateEmbeddings", "openai", embedder, "", 8, 0, "", question, ""},
			{"Response", "openai", miniFull, "", 100, 20, "stop", asked, answer},
		},
	},
	{
		file: "openinference-langchain", requests: 2,
		calls: []wantCall{
			{"ChatOpenAI", "openai", miniFull, "", 100, 20, "tool_calls", asked, `"name":"get_weather"`},
			{"ChatOpenAI", "openai", miniFull, "", 150, 30, "stop", `{"role":"tool","content":"21 degrees, sunny","name":"get_weather","tool_call_id":"call_1"}]`, answer},
		},
		layers: map[string]string{
			"weather_agent": mapping.LayerAgent,
			"model":         mapping.LayerAgent,
			"tools":         mapping.LayerAgent,
			"get_weather":   mapping.LayerTool,
		},
	},
	{
		file: "openinference-openai-agents", requests: 2,
		calls: []wantCall{
			{"response", "openai", miniFull, "", 100, 20, "stop", asked, calledTool},
			{"response", "openai", miniFull, "", 150, 30, "stop", askedAgain, answer},
		},
		layers: map[string]string{
			"Agent workflow": mapping.LayerAgent,
			"weather_agent":  mapping.LayerAgent,
			"turn":           mapping.LayerAgent,
			"get_weather":    mapping.LayerTool,
		},
	},
	{
		// LlamaIndex wraps a call in a span of the same kind (OpenAI.predict
		// around OpenAI.chat, get_query_embedding around _get_query_embedding).
		// One span at a time, nothing tells the wrapper from the call. Only the
		// real chat call has tokens, so tokens and cost are right and the number
		// of calls is two too high; it reports no tokens for embeddings at all.
		file: "openinference-llamaindex", requests: 3,
		calls: []wantCall{
			{"OpenAIEmbedding.get_text_embedding_batch", "", embedder, "", 0, 0, "", "Cairo is 21 degrees and sunny.", ""},
			{"OpenAIEmbedding.get_query_embedding", "", embedder, "", 0, 0, "", question, ""},
			{"OpenAIEmbedding._get_query_embedding", "", embedder, "", 0, 0, "", question, ""},
			{"OpenAI.predict", "openai", mini, "", 0, 0, "", "", answer},
			{"OpenAI.chat", "openai", mini, "", 100, 20, "stop", question, answer},
		},
		layers: map[string]string{
			"SentenceSplitter.__call__":                  mapping.LayerAgent,
			"SentenceSplitter._parse_nodes":              mapping.LayerAgent,
			"SentenceSplitter.split_text_metadata_aware": mapping.LayerAgent,
			"RetrieverQueryEngine.query":                 mapping.LayerAgent,
			"RetrieverQueryEngine._query":                mapping.LayerAgent,
			"CompactAndRefine.synthesize":                mapping.LayerAgent,
			"CompactAndRefine.get_response":              mapping.LayerAgent,
			"TokenTextSplitter.split_text":               mapping.LayerAgent,
			"DefaultRefineProgram.__call__":              mapping.LayerAgent,
			"VectorIndexRetriever.retrieve":              mapping.LayerTool,
			"VectorIndexRetriever._retrieve":             mapping.LayerTool,
		},
	},
	{
		// A workflow whose first step runs an agent. Only "chat" is a model call. A
		// later prompt names the tools it used; their results are on the tools' spans.
		file: "mastra", requests: 2,
		calls: []wantCall{
			{"chat gpt-4o-mini", "openai", mini, miniFull, 100, 20, "tool-calls", question, `"name":"get_weather"`},
			{"chat gpt-4o-mini", "openai", mini, miniFull, 150, 30, "stop", "[tool-result: get_weather]", answer},
		},
		layers: map[string]string{
			"invoke_workflow weather":                mapping.LayerAgent,
			"workflow_step ask":                      mapping.LayerAgent,
			"parallel 2 branches":                    mapping.LayerAgent,
			"workflow_step upper":                    mapping.LayerAgent,
			"workflow_step lower":                    mapping.LayerAgent,
			"invoke_agent weather_agent":             mapping.LayerAgent,
			"model_generation gpt-4o-mini":           mapping.LayerAgent,
			"agent_step weather_agent":               mapping.LayerAgent,
			"execute_tool get_weather":               mapping.LayerTool,
			"generic weather_agent":                  mapping.LayerOther,
			"model_chunk weather_agent":              mapping.LayerOther,
			"processor_run Provider History Compat":  mapping.LayerOther,
			"processor_run Unsupported File Handler": mapping.LayerOther,
		},
	},
	{
		file: "openllmetry", requests: 4,
		calls: []wantCall{
			{"openai.embeddings", "openai", embedder, embedder, 8, 0, "", question, ""},
			{"openai.chat", "openai", mini, miniFull, 100, 20, "tool_call", question, `"name": "get_weather"`},
			{"openai.chat", "openai", mini, miniFull, 150, 30, "stop", "21 degrees, sunny", answer},
			{"openai.response", "openai", mini, miniFull, 100, 20, "stop", question, answer},
		},
		layers: map[string]string{
			"weather.workflow":    mapping.LayerAgent,
			"weather_agent.agent": mapping.LayerAgent,
			"get_weather.tool":    mapping.LayerTool,
			// A database span that Traceloop stamped with gen_ai.agent.name.
			"SELECT orders": mapping.LayerOther,
		},
	},
	{
		file: "openllmetry-langchain", requests: 2,
		calls: []wantCall{
			{"ChatOpenAI.chat", "openai", mini, miniFull, 100, 20, "tool_call", question, `"name": "get_weather"`},
			{"ChatOpenAI.chat", "openai", mini, miniFull, 150, 30, "stop", "21 degrees, sunny", answer},
		},
		layers: map[string]string{
			"create_agent weather_agent": mapping.LayerAgent,
			"invoke_agent weather_agent": mapping.LayerAgent,
			"weather_agent.workflow":     mapping.LayerAgent,
			"execute_task model":         mapping.LayerAgent,
			"execute_task tools":         mapping.LayerAgent,
			"execute_tool get_weather":   mapping.LayerTool,
		},
	},
	{
		// One request, two complete llm spans: the Anthropic SDK (2.25) traces
		// itself as soon as a tracer provider exists, and OpenLLMetry traces the
		// same call. Nothing on either span says the other is there, so the
		// tokens are counted twice. The docs page tells people to use one.
		file: "openllmetry-anthropic", requests: 1,
		calls: []wantCall{
			{"anthropic.messages.create", "anthropic", "claude-haiku-4-5", "claude-haiku-4-5", 100, 20, "", "", ""},
			{"anthropic.chat", "anthropic", "claude-haiku-4-5", "claude-haiku-4-5", 100, 20, "stop", question, answer},
		},
	},
	{
		file: "openllmetry-0.49-indexed", requests: 4,
		calls: []wantCall{
			{"openai.embeddings", "openai", embedder, embedder, 8, 0, "", `[{"content":"Weather in Cairo?"}]`, ""},
			{"openai.chat", "openai", mini, miniFull, 100, 20, "tool_calls", asked, calledTool},
			{"openai.chat", "openai", mini, miniFull, 150, 30, "stop", askedAgain, answer},
			{"openai.response", "openai", mini, miniFull, 100, 20, "", asked, answer},
		},
		layers: map[string]string{
			"weather.workflow":    mapping.LayerAgent,
			"weather_agent.agent": mapping.LayerAgent,
			"get_weather.tool":    mapping.LayerTool,
			"SELECT orders":       mapping.LayerOther,
		},
	},
	{
		file: "openllmetry-0.49-indexed-langchain", requests: 2,
		calls: []wantCall{
			{"ChatOpenAI.chat", "openai", mini, miniFull, 100, 20, "tool_calls", asked, `"name":"get_weather"`},
			{"ChatOpenAI.chat", "openai", mini, miniFull, 150, 30, "stop", askedAgain, answer},
		},
		layers: map[string]string{
			"weather_agent.workflow": mapping.LayerAgent,
			"model.task":             mapping.LayerAgent,
			"tools.task":             mapping.LayerAgent,
			"get_weather.tool":       mapping.LayerTool,
		},
	},
	{
		file: "openllmetry-0.49-indexed-anthropic", requests: 1,
		calls: []wantCall{
			{"anthropic.chat", "Anthropic", "claude-haiku-4-5", "claude-haiku-4-5", 100, 20, "end_turn", asked, answer},
		},
	},
	{
		file: "claude-code", requests: 2,
		calls: []wantCall{
			{"claude_code.llm_request", "anthropic", "claude-haiku-4-5", "claude-haiku-4-5", 3100, 20, "tool_use", "", ""},
			{"claude_code.llm_request", "anthropic", "claude-haiku-4-5", "claude-haiku-4-5", 3150, 30, "end_turn", "", ""},
		},
		layers: map[string]string{
			"claude_code.interaction":          mapping.LayerAgent,
			"claude_code.tool":                 mapping.LayerTool,
			"claude_code.tool.execution":       mapping.LayerTool,
			"claude_code.tool.blocked_on_user": mapping.LayerTool,
		},
	},
	{
		file: "claude-code-detailed", requests: 2,
		calls: []wantCall{
			{"claude_code.llm_request", "anthropic", "claude-haiku-4-5", "claude-haiku-4-5", 3100, 20, "tool_use", question, ""},
			{"claude_code.llm_request", "anthropic", "claude-haiku-4-5", "claude-haiku-4-5", 3150, 30, "end_turn", "[TOOL RESULT", answer},
		},
		layers: map[string]string{
			"claude_code.interaction":          mapping.LayerAgent,
			"claude_code.tool":                 mapping.LayerTool,
			"claude_code.tool.execution":       mapping.LayerTool,
			"claude_code.tool.blocked_on_user": mapping.LayerTool,
		},
	},
}

// The dollars per million tokens the captured models cost, input and output.
var capturedPrices = map[string][2]float64{
	mini: {0.15, 0.60}, miniFull: {0.15, 0.60}, embedder: {0.02, 0}, "claude-haiku-4-5": {1, 5},
}

// loadConvention decodes a capture the way the receiver decodes an OTLP/JSON
// request.
func loadConvention(t *testing.T, name string) ptrace.Traces {
	t.Helper()
	body, err := os.ReadFile(filepath.Join("testdata", "conventions", name+".json"))
	if err != nil {
		t.Fatal(err)
	}
	req := ptraceotlp.NewExportRequest()
	if err := req.UnmarshalJSON(body); err != nil {
		t.Fatalf("decode %s: %v", name, err)
	}
	return req.Traces()
}

func TestConventionCaptures(t *testing.T) {
	for _, tc := range conventionCases {
		t.Run(tc.file, func(t *testing.T) {
			rows, _ := mapping.SpanRows(workspaceID, loadConvention(t, tc.file), pricing.Default)
			slices.SortStableFunc(rows, func(a, b mapping.SpanRow) int { return a.StartTime.Compare(b.StartTime) })

			calls := slices.Clone(tc.calls)
			seen := map[string]bool{}
			for _, row := range rows {
				if row.Layer != mapping.LayerLLM {
					want, ok := tc.layers[row.Name]
					if !ok || row.Layer != want {
						t.Errorf("%s: layer = %q, want %q", row.Name, row.Layer, want)
					}
					seen[row.Name] = true
					// Totals on a step belong to its calls.
					if row.InputTokens != 0 || row.OutputTokens != 0 || row.CostUSD != 0 || row.GenAIRequestModel != "" {
						t.Errorf("%s: a %s row has tokens %d/%d, cost %v, model %q", row.Name, row.Layer,
							row.InputTokens, row.OutputTokens, row.CostUSD, row.GenAIRequestModel)
					}
					continue
				}
				i := slices.IndexFunc(calls, func(c wantCall) bool {
					return c.span == row.Name && c.in == row.InputTokens && c.out == row.OutputTokens
				})
				if i < 0 {
					t.Errorf("unexpected llm row %s with tokens %d/%d", row.Name, row.InputTokens, row.OutputTokens)
					continue
				}
				checkCall(t, row, calls[i])
				calls = slices.Delete(calls, i, i+1)
			}
			for _, missing := range calls {
				t.Errorf("no llm row for %+v", missing)
			}
			for name := range tc.layers {
				if !seen[name] {
					t.Errorf("no row called %s: the capture and this table no longer match", name)
				}
			}
		})
	}
}

func checkCall(t *testing.T, row mapping.SpanRow, want wantCall) {
	t.Helper()
	if row.GenAISystem != want.system || row.GenAIRequestModel != want.requestModel || row.GenAIResponseModel != want.responseModel {
		t.Errorf("%s: system/models = %q/%q/%q, want %q/%q/%q", row.Name,
			row.GenAISystem, row.GenAIRequestModel, row.GenAIResponseModel, want.system, want.requestModel, want.responseModel)
	}
	if want.finish != "" && row.FinishReason != want.finish {
		t.Errorf("%s: finish_reason = %q, want %q", row.Name, row.FinishReason, want.finish)
	}
	if !strings.Contains(row.Prompt, want.prompt) {
		t.Errorf("%s: prompt = %q, want it to contain %q", row.Name, row.Prompt, want.prompt)
	}
	if !strings.Contains(row.Completion, want.completion) || (want.completion == "" && row.Completion != "") {
		t.Errorf("%s: completion = %q, want %q", row.Name, row.Completion, want.completion)
	}
	price := capturedPrices[want.requestModel]
	cost := (float64(want.in)*price[0] + float64(want.out)*price[1]) / 1e6
	if own := row.Attributes["cost_usd"]; own != "" {
		// Claude Code says what it was charged, with the cached input at its price.
		cost, _ = strconv.ParseFloat(own, 64)
	}
	if math.Abs(row.CostUSD-cost) > 1e-12 {
		t.Errorf("%s: cost_usd = %v, want %v", row.Name, row.CostUSD, cost)
	}
}

// What a trace's page and the costs page add up: the tokens of every row. They
// must be what the model server handed out, not that plus an agent's total.
func TestConventionTracesAreNotCountedTwice(t *testing.T) {
	// Rows beyond the requests, for the reasons given at the captures.
	extraRows := map[string]int{"vercel-ai-7": 1, "openinference-llamaindex": 2, "openllmetry-anthropic": 1}
	served := map[string][2]uint32{
		"vercel-ai-7": {358, 70}, "vercel-ai-6": {358, 70},
		"openinference-openai": {208, 40}, "openinference-langchain": {250, 50}, "openinference-openai-agents": {250, 50},
		"openinference-llamaindex": {100, 20}, // and 16 for embeddings, which it does not report
		"mastra":                   {250, 50},
		"openllmetry":              {358, 70}, "openllmetry-langchain": {250, 50},
		"openllmetry-anthropic":    {200, 40}, // served 100/20: the known double, see the capture
		"openllmetry-0.49-indexed": {358, 70}, "openllmetry-0.49-indexed-langchain": {250, 50}, "openllmetry-0.49-indexed-anthropic": {100, 20},
		"claude-code": {6250, 50}, "claude-code-detailed": {6250, 50},
	}
	for _, tc := range conventionCases {
		var in, out uint32
		llm := 0
		rows, _ := mapping.SpanRows(workspaceID, loadConvention(t, tc.file), pricing.Default)
		for _, row := range rows {
			in, out = in+row.InputTokens, out+row.OutputTokens
			if row.Layer == mapping.LayerLLM {
				llm++
			}
		}
		if want := served[tc.file]; in != want[0] || out != want[1] {
			t.Errorf("%s: tokens = %d/%d, want %d/%d", tc.file, in, out, want[0], want[1])
		}
		if want := tc.requests + extraRows[tc.file]; llm != want {
			t.Errorf("%s: %d llm rows, want %d", tc.file, llm, want)
		}
	}
}

// What a span says it is, and what still decides when it says nothing.
func TestLayerFromWhatTheSpanSays(t *testing.T) {
	type attrs = map[string]string
	cases := []struct {
		name  string
		attrs attrs
		want  string
	}{
		{"semconv chat", attrs{"gen_ai.operation.name": "chat"}, mapping.LayerLLM},
		{"semconv embeddings", attrs{"gen_ai.operation.name": "embeddings"}, mapping.LayerLLM},
		{"semconv agent with a model and totals", attrs{"gen_ai.operation.name": "invoke_agent", "gen_ai.request.model": mini, "gen_ai.usage.input_tokens": "250"}, mapping.LayerAgent},
		{"semconv workflow", attrs{"gen_ai.operation.name": "invoke_workflow"}, mapping.LayerAgent},
		{"semconv framework entry point", attrs{"gen_ai.operation.name": "invoke_crew"}, mapping.LayerAgent},
		{"semconv plan", attrs{"gen_ai.operation.name": "plan"}, mapping.LayerAgent},
		{"semconv tool", attrs{"gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "search"}, mapping.LayerTool},
		{"semconv retrieval", attrs{"gen_ai.operation.name": "retrieval", "gen_ai.request.model": embedder}, mapping.LayerTool},
		{"semconv memory", attrs{"gen_ai.operation.name": "search_memory"}, mapping.LayerTool},
		{"semconv fetch_response runs no model", attrs{"gen_ai.operation.name": "fetch_response", "gen_ai.usage.input_tokens": "9"}, mapping.LayerOther},
		{"an operation nobody listed, as before", attrs{"gen_ai.operation.name": "transmogrify"}, mapping.LayerLLM},

		{"openinference llm", attrs{"openinference.span.kind": "LLM"}, mapping.LayerLLM},
		{"openinference reranker", attrs{"openinference.span.kind": "RERANKER"}, mapping.LayerTool},
		{"openinference guardrail", attrs{"openinference.span.kind": "GUARDRAIL"}, mapping.LayerOther},
		{"traceloop task", attrs{"traceloop.span.kind": "task"}, mapping.LayerAgent},
		{"ai sdk object call", attrs{"ai.operationId": "ai.generateObject.doGenerate"}, mapping.LayerLLM},
		{"ai sdk embedMany call", attrs{"ai.operationId": "ai.embedMany.doEmbed"}, mapping.LayerLLM},

		// Precedence between them.
		{"semconv before openinference", attrs{"gen_ai.operation.name": "execute_tool", "openinference.span.kind": "LLM"}, mapping.LayerTool},
		{"openinference before traceloop", attrs{"openinference.span.kind": "TOOL", "traceloop.span.kind": "agent"}, mapping.LayerTool},
		{"unknown semconv asks the next", attrs{"gen_ai.operation.name": "x", "openinference.span.kind": "TOOL"}, mapping.LayerTool},
		{"a model call before obstack's names", attrs{"gen_ai.operation.name": "chat", "obstack.agent.step": "plan"}, mapping.LayerLLM},
		{"obstack's names before another kind", attrs{"gen_ai.operation.name": "execute_tool", "obstack.agent.step": "plan"}, mapping.LayerAgent},
		{"a kind before http", attrs{"openinference.span.kind": "TOOL", "http.request.method": "GET"}, mapping.LayerTool},
		{"a model call before http", attrs{"gen_ai.operation.name": "chat", "http.request.method": "POST"}, mapping.LayerLLM},

		// Run context is not a call.
		{"database query in an agent", attrs{"db.system.name": "postgresql", "gen_ai.agent.name": "a", "gen_ai.conversation.id": "c"}, mapping.LayerOther},
		{"http request in an agent", attrs{"http.request.method": "GET", "gen_ai.agent.name": "a"}, mapping.LayerAPI},
		{"obstack tool in an agent", attrs{"obstack.tool.name": "search", "gen_ai.agent.name": "a"}, mapping.LayerTool},
		{"only a tool's identity", attrs{"gen_ai.provider.name": "anthropic", "gen_ai.tool.call.id": "toolu_1"}, mapping.LayerTool},
		{"a request that lists tools", attrs{"gen_ai.tool.definitions": "[]"}, mapping.LayerLLM},
		{"a model named beside context", attrs{"gen_ai.agent.name": "a", "gen_ai.request.model": mini}, mapping.LayerLLM},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			td, span := newSpan(t)
			for k, v := range tc.attrs {
				span.Attributes().PutStr(k, v)
			}
			if got := onlyRow(t, td).Layer; got != tc.want {
				t.Errorf("layer = %q, want %q", got, tc.want)
			}
		})
	}
}

// Both were captured from an agent run: OpenInference 4.7.15 for LlamaIndex, and
// 0.1.81 for the OpenAI client under CrewAI 1.15.55. The model server answered
// neither with a completion.
func TestASpanThatRunsNoModelIsNotACall(t *testing.T) {
	const llamaIndex, openAI = "openinference.instrumentation.llama_index", "openinference.instrumentation.openai"
	cases := []struct{ scope, name, want string }{
		{llamaIndex, "OpenAI._prepare_chat_with_tools", mapping.LayerOther},
		{llamaIndex, "OpenAIResponses._prepare_chat_with_tools", mapping.LayerOther},
		{llamaIndex, "OpenAI.astream_chat", mapping.LayerLLM},
		{openAI, "InputTokenCountResponse", mapping.LayerOther},
		{openAI, "ChatCompletion", mapping.LayerLLM},
		// Another library may mean a call by the same name.
		{"my-app", "OpenAI._prepare_chat_with_tools", mapping.LayerLLM},
		{"my-app", "InputTokenCountResponse", mapping.LayerLLM},
	}
	for _, tc := range cases {
		td, span := newSpan(t)
		td.ResourceSpans().At(0).ScopeSpans().At(0).Scope().SetName(tc.scope)
		span.SetName(tc.name)
		span.Attributes().PutStr("openinference.span.kind", "LLM")
		span.Attributes().PutStr("input.value", question)
		row := onlyRow(t, td)
		if row.Layer != tc.want {
			t.Errorf("%s from %s: layer = %q, want %q", tc.name, tc.scope, row.Layer, tc.want)
		}
		if row.Layer == mapping.LayerOther && row.Attributes["input.value"] != question {
			t.Errorf("%s: input.value = %q: what it sent has to stay in its attributes", tc.name, row.Attributes["input.value"])
		}
	}
}

// Every GenAI column, with every convention on one span: each name must lose to
// all of those before it. Removing the winners one by one walks the documented
// order.
func TestColumnPrecedence(t *testing.T) {
	str := func(row mapping.SpanRow, column string) string {
		switch column {
		case "system":
			return row.GenAISystem
		case "request model":
			return row.GenAIRequestModel
		case "response model":
			return row.GenAIResponseModel
		case "input tokens":
			return fmt.Sprint(row.InputTokens)
		case "output tokens":
			return fmt.Sprint(row.OutputTokens)
		case "finish reason":
			return row.FinishReason
		case "prompt":
			return row.Prompt
		default:
			return row.Completion
		}
	}
	for column, names := range map[string][]string{
		"system":         {"gen_ai.system", "gen_ai.provider.name", "llm.provider", "llm.system", "ai.model.provider"},
		"request model":  {"gen_ai.request.model", "llm.request.model_name", "llm.model_name", "embedding.model_name", "ai.model.id"},
		"response model": {"gen_ai.response.model", "llm.response.model_name", "ai.response.model"},
		"input tokens": {"gen_ai.usage.input_tokens", "gen_ai.usage.prompt_tokens", "llm.token_count.prompt",
			"ai.usage.inputTokens", "ai.usage.promptTokens", "ai.usage.tokens"},
		"output tokens": {"gen_ai.usage.output_tokens", "gen_ai.usage.completion_tokens", "llm.token_count.completion",
			"ai.usage.outputTokens", "ai.usage.completionTokens"},
		"finish reason": {"gen_ai.response.finish_reason", "gen_ai.response.finish_reasons", "gen_ai.completion.0.finish_reason",
			"llm.finish_reason", "ai.response.finishReason"},
		"prompt": {"gen_ai.prompt", "gen_ai.input.messages", "gen_ai.prompt.0.content", "llm.input_messages.0.message.content",
			"ai.prompt.messages", "ai.values", "new_context", "input.value"},
		"completion": {"gen_ai.completion", "gen_ai.output.messages", "gen_ai.completion.0.content", "llm.output_messages.0.message.content",
			"ai.response.text", "ai.response.object", "ai.response.toolCalls", "response.model_output", "output.value"},
	} {
		t.Run(column, func(t *testing.T) {
			for first := range names {
				td, span := newSpan(t)
				span.Attributes().PutStr("gen_ai.operation.name", "chat")
				span.Attributes().PutStr("span.type", "llm_request")
				// Backwards, so that arrival order cannot be what decides.
				for i := len(names) - 1; i >= first; i-- {
					span.Attributes().PutStr(names[i], fmt.Sprint(100+i))
				}
				want := fmt.Sprint(100 + first)
				if column == "prompt" && (first == 2 || first == 3) {
					want = `[{"content":"` + want + `"}]`
				}
				if got := str(onlyRow(t, td), column); got != want {
					t.Errorf("%s first: %s = %q, want %q", names[first], column, got, want)
				}
			}
		})
	}
}

// The promise to everyone who already sends obstack data: a span with the D8
// names maps the same whatever else is on it, apart from the Map holding the
// extra attributes.
func TestD8NamesAreNotDisturbed(t *testing.T) {
	d8 := func(extra map[string]string) mapping.SpanRow {
		td, span := newSpan(t)
		a := span.Attributes()
		a.PutStr("gen_ai.system", "openai")
		a.PutStr("gen_ai.request.model", mini)
		a.PutStr("gen_ai.response.model", miniFull)
		a.PutInt("gen_ai.usage.input_tokens", 1000)
		a.PutInt("gen_ai.usage.output_tokens", 0)
		a.PutStr("gen_ai.prompt", "q")
		a.PutStr("gen_ai.completion", "a")
		a.PutEmptySlice("gen_ai.response.finish_reasons").AppendEmpty().SetStr("stop")
		for k, v := range extra {
			a.PutStr(k, v)
		}
		return onlyRow(t, td)
	}
	plain := d8(nil)
	extra := map[string]string{
		"obstack.agent.step": "plan", "gen_ai.provider.name": "azure", "gen_ai.input.messages": "[]", "gen_ai.output.messages": "[]",
		"llm.model_name": "gpt-4o", "llm.token_count.prompt": "7", "llm.token_count.completion": "7", "input.value": "x", "output.value": "x",
		"openinference.span.kind": "LLM", "ai.operationId": "ai.generateText.doGenerate", "ai.usage.outputTokens": "7", "ai.response.text": "x",
	}
	got := d8(extra)
	for k, v := range extra {
		if got.Attributes[k] != v {
			t.Errorf("attributes[%q] = %q, want %q: only the attribute a column was filled from may leave the Map", k, got.Attributes[k], v)
		}
		delete(got.Attributes, k)
	}
	plainJSON, _ := json.Marshal(plain)
	gotJSON, _ := json.Marshal(got)
	if string(plainJSON) != string(gotJSON) {
		t.Errorf("row changed:\n got %s\nwant %s", gotJSON, plainJSON)
	}
}

// Content is never lost and never kept twice: what a column took whole leaves
// the Map, and what no column took stays in it.
func TestContentLeavesTheMapOnlyForAColumn(t *testing.T) {
	td, span := newSpan(t)
	span.Attributes().PutStr("gen_ai.operation.name", "chat")
	span.Attributes().PutStr("gen_ai.input.messages", "in")
	span.Attributes().PutStr("gen_ai.output.messages", "out")
	span.Attributes().PutStr("gen_ai.system_instructions", "sys")
	row := onlyRow(t, td)
	if row.Prompt != "in" || row.Completion != "out" {
		t.Errorf("prompt/completion = %q/%q", row.Prompt, row.Completion)
	}
	for _, k := range []string{"gen_ai.input.messages", "gen_ai.output.messages"} {
		if _, ok := row.Attributes[k]; ok {
			t.Errorf("%s is in its column and in the Map", k)
		}
	}
	if row.Attributes["gen_ai.system_instructions"] != "sys" {
		t.Error("the system instructions are in no column and were dropped from the Map")
	}

	// An agent step has no prompt column to move them to.
	td, span = newSpan(t)
	span.Attributes().PutStr("gen_ai.operation.name", "invoke_agent")
	span.Attributes().PutStr("gen_ai.prompt", "in")
	span.Attributes().PutStr("gen_ai.input.messages", "in")
	row = onlyRow(t, td)
	if row.Prompt != "" || row.Attributes["gen_ai.prompt"] != "in" || row.Attributes["gen_ai.input.messages"] != "in" {
		t.Errorf("agent row: prompt %q, attributes %v", row.Prompt, row.Attributes)
	}
}

// Indexed attributes come from the outside: order, gaps, types and junk are the
// producer's.
func TestIndexedMessages(t *testing.T) {
	td, span := newSpan(t)
	a := span.Attributes()
	a.PutStr("gen_ai.system", "openai")
	a.PutStr("gen_ai.prompt.10.content", "third")
	a.PutStr("gen_ai.prompt.2.content", "second")
	a.PutStr("gen_ai.prompt.999999999.content", "last")
	a.PutInt("gen_ai.prompt.0.content", 1)
	// None of these is a message.
	a.PutStr("gen_ai.prompt.name", "weather-prompt")
	a.PutStr("gen_ai.prompt.version", "3")
	a.PutStr("gen_ai.prompt.-1.content", "no")
	a.PutStr("gen_ai.prompt.99999999999999999999999.content", "no")
	a.PutStr("gen_ai.prompt.1e3.content", "no")
	a.PutStr("gen_ai.prompt..content", "no")
	a.PutStr("gen_ai.prompt.5", "no")
	a.PutStr("gen_ai.prompt.6.unknown", "no")
	a.PutStr("gen_ai.prompt.7.tool_calls.x.name", "no")
	a.PutStr("gen_ai.prompt.8.tool_calls.0", "no")
	// Two choices: the column must not pick one.
	a.PutStr("gen_ai.completion.0.content", "<a>")
	a.PutStr("gen_ai.completion.1.content", "b")

	row := onlyRow(t, td)
	if want := `[{"content":"1"},{"content":"second"},{"content":"third"},{"content":"last"}]`; row.Prompt != want {
		t.Errorf("prompt = %s, want %s", row.Prompt, want)
	}
	if want := `[{"content":"<a>"},{"content":"b"}]`; row.Completion != want {
		t.Errorf("completion = %s, want %s", row.Completion, want)
	}
	if row.Attributes["gen_ai.prompt.name"] != "weather-prompt" || row.Attributes["gen_ai.prompt.2.content"] != "second" {
		t.Error("the indexed attributes left the Map")
	}

	// A name and a version alone are a prompt template, not a prompt.
	td, span = newSpan(t)
	span.Attributes().PutStr("gen_ai.system", "openai")
	span.Attributes().PutStr("gen_ai.prompt.name", "weather-prompt")
	if got := onlyRow(t, td).Prompt; got != "" {
		t.Errorf("prompt = %q, want empty", got)
	}
}

// Every attribute the mapping reads, holding every type of value there is.
func TestConventionsSurviveAnyValueType(t *testing.T) {
	for _, tc := range conventionCases {
		for _, set := range []string{"empty", "bool", "nan", "bytes", "map", "slice"} {
			td := loadConvention(t, tc.file)
			before := td.SpanCount()
			for _, rs := range td.ResourceSpans().All() {
				for _, ss := range rs.ScopeSpans().All() {
					for _, span := range ss.Spans().All() {
						for k, v := range span.Attributes().All() {
							// Keep what makes it an llm span, so the columns are read.
							if k == "gen_ai.operation.name" || k == "openinference.span.kind" || k == "ai.operationId" || k == "gen_ai.system" {
								continue
							}
							switch set {
							case "empty":
								v.SetStr("")
							case "bool":
								v.SetBool(true)
							case "nan":
								v.SetDouble(math.NaN())
							case "bytes":
								v.SetEmptyBytes().FromRaw([]byte{0xff, 0x00})
							case "map":
								v.SetEmptyMap().PutEmptySlice("a").AppendEmpty()
							case "slice":
								v.SetEmptySlice()
							}
						}
					}
				}
			}
			if rows, _ := mapping.SpanRows(workspaceID, td, pricing.Default); len(rows) != before {
				t.Errorf("%s with %s values: %d rows from %d spans", tc.file, set, len(rows), before)
			}
		}
	}
}

// A request is at most 16 MiB, and one span may be all of it. The bound is far
// above what this takes (tens of milliseconds) and far below what anything
// quadratic would.
func TestHugeSpansStayCheap(t *testing.T) {
	const n = 100_000
	for name, fill := range map[string]func(i int) (string, string){
		"a message each": func(i int) (string, string) { return fmt.Sprintf("gen_ai.prompt.%d.content", n-i), "x" },
		"one message, many calls": func(i int) (string, string) {
			return fmt.Sprintf("llm.output_messages.0.message.tool_calls.%d.tool_call.id", i), "x"
		},
		"one message, many parts": func(i int) (string, string) {
			return fmt.Sprintf("llm.input_messages.0.message.contents.%d.message_content.text", i), "x"
		},
		"nothing the mapping reads": func(i int) (string, string) { return fmt.Sprintf("k%d", i), "x" },
	} {
		t.Run(name, func(t *testing.T) {
			// Built from its wire form: PutStr looks for the key first, so adding
			// this many would itself be quadratic.
			var body strings.Builder
			body.WriteString(`{"resourceSpans":[{"scopeSpans":[{"spans":[{"traceId":"4bf92f3577b34da6a3ce929d0e0e4736","spanId":"00f067aa0ba902b7","startTimeUnixNano":"1798012600000000000","attributes":[{"key":"openinference.span.kind","value":{"stringValue":"LLM"}}`)
			for i := range n {
				k, v := fill(i)
				fmt.Fprintf(&body, `,{"key":%q,"value":{"stringValue":%q}}`, k, v)
			}
			body.WriteString(`]}]}]}]}`)
			req := ptraceotlp.NewExportRequest()
			if err := req.UnmarshalJSON([]byte(body.String())); err != nil {
				t.Fatal(err)
			}
			begin := time.Now()
			row := onlyRow(t, req.Traces())
			if took := time.Since(begin); took > 5*time.Second {
				t.Errorf("mapping took %v", took)
			}
			if len(row.Attributes) != n+1 {
				t.Errorf("%d attributes kept, want %d", len(row.Attributes), n+1)
			}
		})
	}

	// One value of the largest size, in each content column.
	td, span := newSpan(t)
	big := strings.Repeat("\x01<", 8<<20)
	span.Attributes().PutStr("gen_ai.operation.name", "chat")
	span.Attributes().PutStr("gen_ai.prompt.0.content", big)
	span.Attributes().PutStr("gen_ai.output.messages", big)
	begin := time.Now()
	row := onlyRow(t, td)
	if took := time.Since(begin); took > 5*time.Second {
		t.Errorf("mapping a 16 MiB value took %v", took)
	}
	if len(row.Completion) != len(big) || len(row.Prompt) < len(big) {
		t.Errorf("content was cut: %d and %d bytes", len(row.Prompt), len(row.Completion))
	}
}
