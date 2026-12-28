package mapping

import (
	"bytes"
	"encoding/json"
	"maps"
	"slices"
	"strconv"
	"strings"

	"go.opentelemetry.io/collector/pdata/pcommon"
)

// This file reads the conventions of the package doc's "Other producers' names"
// and "Layer classification". Both sections are the contract; this is the code.

// What a span can say it is, per attribute that says so. A value that is missing
// here says nothing.
var (
	genAIOperationLayers = map[string]string{
		"chat":               LayerLLM,
		"text_completion":    LayerLLM,
		"generate_content":   LayerLLM,
		"embeddings":         LayerLLM,
		"realtime_inference": LayerLLM,

		// invoke_* is matched as a prefix: semconv lets a framework name its own
		// entry point in it (invoke_agent, invoke_workflow, invoke_<entrypoint>).
		"create_agent": LayerAgent,
		"plan":         LayerAgent,
		"agent_step":   LayerAgent, // @ai-sdk/otel
		"execute_task": LayerAgent, // OpenLLMetry, a LangGraph node

		"execute_tool":        LayerTool,
		"retrieval":           LayerTool,
		"rerank":              LayerTool, // @ai-sdk/otel
		"create_memory":       LayerTool,
		"search_memory":       LayerTool,
		"update_memory":       LayerTool,
		"upsert_memory":       LayerTool,
		"delete_memory":       LayerTool,
		"create_memory_store": LayerTool,
		"delete_memory_store": LayerTool,

		"fetch_response": LayerOther,
		"user_speech":    LayerOther,
	}

	openInferenceLayers = map[string]string{
		"LLM":       LayerLLM,
		"EMBEDDING": LayerLLM,
		"AGENT":     LayerAgent,
		"CHAIN":     LayerAgent,
		"TOOL":      LayerTool,
		"RETRIEVER": LayerTool,
		"RERANKER":  LayerTool,
	}

	traceloopLayers = map[string]string{
		"workflow": LayerAgent,
		"task":     LayerAgent,
		"agent":    LayerAgent,
		"tool":     LayerTool,
	}

	aiOperationLayers = map[string]string{
		"ai.generateText":   LayerAgent,
		"ai.streamText":     LayerAgent,
		"ai.generateObject": LayerAgent,
		"ai.streamObject":   LayerAgent,
		"ai.toolCall":       LayerTool,
	}
)

// statedLayer is what the span itself says it is, or "" when it does not say.
func statedLayer(attrs pcommon.Map) string {
	op := attrText(attrs, attrGenAIOperation)
	if layer, ok := genAIOperationLayers[op]; ok {
		return layer
	}
	if strings.HasPrefix(op, "invoke_") {
		return LayerAgent
	}
	if kind := attrText(attrs, attrMastraSpanType); kind != "" {
		return mastraLayer(kind)
	}
	if layer, ok := openInferenceLayers[attrText(attrs, attrOpenInferenceKind)]; ok {
		return layer
	}
	if layer, ok := traceloopLayers[attrText(attrs, attrTraceloopKind)]; ok {
		return layer
	}
	op = attrText(attrs, attrAIOperation)
	if layer, ok := aiOperationLayers[op]; ok {
		return layer
	}
	if strings.HasPrefix(op, "ai.") {
		for _, call := range []string{".doGenerate", ".doStream", ".doEmbed"} {
			if strings.HasSuffix(op, call) {
				return LayerLLM
			}
		}
	}
	return ""
}

// runsNoModel reports a span that its library marks as an LLM span although no
// model ran. OpenInference marks whatever a LlamaIndex LLM object does, so the step
// that only puts the request together too, and every request of the OpenAI client,
// so CrewAI's question how many tokens a tool's answer has.
func runsNoModel(library pcommon.InstrumentationScope, name string) bool {
	switch library.Name() {
	case "openinference.instrumentation.llama_index":
		return strings.HasSuffix(name, "._prepare_chat_with_tools")
	case "openinference.instrumentation.openai":
		return name == "InputTokenCountResponse"
	}
	return false
}

// attrText reads an attribute that is only meaningful as a string. Rendering any
// other type as text first would be work spent on a value that cannot match.
func attrText(attrs pcommon.Map, key string) string {
	if v, ok := attrs.Get(key); ok && v.Type() == pcommon.ValueTypeStr {
		return v.Str()
	}
	return ""
}

// mastraLayer reads Mastra's own kind of span. It is asked after the operation, which
// already names Mastra's agents, tools and model calls: what is left are the steps
// around them. Mastra writes the kind into gen_ai.operation.name too, so without this
// a processor or a workflow step would count as a model call.
func mastraLayer(kind string) string {
	switch {
	case kind == "model_generation", strings.HasPrefix(kind, "workflow_"):
		return LayerAgent
	case strings.HasSuffix(kind, "tool_call"):
		return LayerTool
	}
	return LayerOther
}

// isRunContext reports a gen_ai.* attribute that describes the run a span is in
// rather than the span, and so must not make a database query an LLM call.
func isRunContext(key string) bool {
	switch key {
	case attrGenAIConversation, attrGenAIProvider:
		return true
	case attrGenAIToolDefinitions:
		return false
	}
	return strings.HasPrefix(key, "gen_ai.agent.") || strings.HasPrefix(key, "gen_ai.tool.")
}

// modelCall is what the GenAI columns hold, cost apart.
type modelCall struct {
	system, requestModel, responseModel string
	inputTokens, outputTokens           uint32
	finishReason                        string
	prompt, completion                  string
}

// readModelCall fills the GenAI columns of an llm span, in the precedence the
// package doc gives. moved names the attributes whose whole value now lives in
// a column, which the row leaves out of its attributes Map.
func readModelCall(attrs pcommon.Map) (call modelCall, moved []string) {
	call.system, _ = firstStr(attrs, attrGenAISystem, attrGenAIProvider,
		attrOpenInferenceProvider, attrOpenInferenceSystem, attrAIProvider)
	call.requestModel, _ = firstStr(attrs, attrGenAIRequestModel,
		attrOpenInferenceRequestModel, attrOpenInferenceModel, attrOpenInferenceEmbeddingModel, attrAIModel)
	call.responseModel, _ = firstStr(attrs, attrGenAIResponseModel,
		attrOpenInferenceResponseModel, attrAIResponseModel)
	call.requestModel, call.responseModel = withoutLiteLLMAlias(attrs, call.requestModel, call.responseModel)
	call.inputTokens = attrUint32(attrs, attrGenAIInputTokens, attrGenAIPromptTokens,
		attrOpenInferencePromptTokens, attrAIInputTokens, attrAIPromptTokens, attrAIEmbeddingTokens)
	call.outputTokens = attrUint32(attrs, attrGenAIOutputTokens, attrGenAICompletionTokens,
		attrOpenInferenceCompletionTokens, attrAIOutputTokens, attrAICompletionTokens)
	call.finishReason = finishReason(attrs)

	// Both D8 content names are left out even when they were empty.
	moved = []string{attrGenAIPrompt, attrGenAICompletion}
	var from string
	if call.prompt, from = readPrompt(attrs); from != "" {
		moved = append(moved, from)
	}
	if call.completion, from = readCompletion(attrs); from != "" {
		moved = append(moved, from)
	}
	return call, moved
}

// readPrompt returns the prompt and, when it is one attribute's value as it
// came, that attribute's name.
func readPrompt(attrs pcommon.Map) (prompt, from string) {
	if prompt, from = firstStr(attrs, attrGenAIPrompt, attrGenAIInputMessages); prompt != "" {
		return prompt, from
	}
	if prompt = encodeMessages(indexedMessages(attrs, attrGenAIPrompt, "")); prompt != "" {
		return prompt, ""
	}
	if prompt = encodeMessages(indexedMessages(attrs, attrOpenInferenceInputMessages, "message.")); prompt != "" {
		return prompt, ""
	}
	if prompt, from = firstStr(attrs, attrAIPromptMessages, attrAIValues); prompt != "" {
		return prompt, from
	}
	if isClaudeCodeRequest(attrs) {
		if prompt, from = firstStr(attrs, attrClaudeCodeInput); prompt != "" {
			return prompt, from
		}
	}
	return firstStr(attrs, attrOpenInferenceInput)
}

// readCompletion is readPrompt for the answer.
func readCompletion(attrs pcommon.Map) (completion, from string) {
	if completion, from = firstStr(attrs, attrGenAICompletion, attrGenAIOutputMessages); completion != "" {
		return completion, from
	}
	if completion = answerText(indexedMessages(attrs, attrGenAICompletion, "")); completion != "" {
		return completion, ""
	}
	if completion = answerText(indexedMessages(attrs, attrOpenInferenceOutputMessages, "message.")); completion != "" {
		return completion, ""
	}
	if completion, from = firstStr(attrs, attrAIText, attrAIObject, attrAIToolCalls); completion != "" {
		return completion, from
	}
	if isClaudeCodeRequest(attrs) {
		if completion, from = firstStr(attrs, attrClaudeCodeOutput); completion != "" {
			return completion, from
		}
	}
	if attrText(attrs, attrOpenInferenceKind) == "EMBEDDING" {
		return "", ""
	}
	return firstStr(attrs, attrOpenInferenceOutput)
}

func isClaudeCodeRequest(attrs pcommon.Map) bool {
	return attrText(attrs, attrClaudeCodeSpanType) == "llm_request"
}

// finishReason reads the single finish reason the column holds. Semconv turned
// the attribute into an array (a response may hold several choices); the row has
// one value, so the first choice wins — it is the one every UI shows.
func finishReason(attrs pcommon.Map) string {
	if v, ok := attrs.Get(attrGenAIFinishReason); ok {
		return v.AsString()
	}
	if v, ok := attrs.Get(attrGenAIFinishReasons); ok {
		if v.Type() != pcommon.ValueTypeSlice {
			return v.AsString()
		}
		if s := v.Slice(); s.Len() > 0 {
			return s.At(0).AsString()
		}
	}
	reason, _ := firstStr(attrs, attrGenAICompletionFinish, attrOpenInferenceFinishReason, attrAIFinishReason)
	return reason
}

// message is one entry of a prompt or an answer that arrived as an attribute per
// field. The JSON names are the prompt column's.
type message struct {
	Role       string     `json:"role,omitempty"`
	Content    string     `json:"content,omitempty"`
	Name       string     `json:"name,omitempty"`
	ToolCalls  []toolCall `json:"tool_calls,omitempty"`
	ToolCallID string     `json:"tool_call_id,omitempty"`

	parts map[int]string
	calls map[int]*toolCall
}

type toolCall struct {
	ID        string `json:"id,omitempty"`
	Name      string `json:"name,omitempty"`
	Arguments string `json:"arguments,omitempty"`
}

// indexedMessages collects <list>.<n>.<field> attributes into messages ordered
// by n. OpenInference puts "message." before every field; OpenLLMetry puts
// nothing.
//
// The producer picks the indexes, so nothing here is ever sized by one: an
// index is a map key, and the work is bounded by the attributes that arrived.
// Anything that is not a number in that place (semconv has gen_ai.prompt.name)
// is some other attribute and is skipped.
func indexedMessages(attrs pcommon.Map, list, fieldPrefix string) []*message {
	byIndex := map[int]*message{}
	for key, value := range attrs.All() {
		rest, ok := strings.CutPrefix(key, list+".")
		if !ok {
			continue
		}
		n, field, ok := cutIndex(rest)
		if !ok {
			continue
		}
		if field, ok = strings.CutPrefix(field, fieldPrefix); !ok {
			continue
		}
		m := byIndex[n]
		if m == nil {
			m = &message{}
		}
		if m.set(field, value) {
			byIndex[n] = m
		}
	}

	messages := make([]*message, 0, len(byIndex))
	for _, n := range slices.Sorted(maps.Keys(byIndex)) {
		m := byIndex[n]
		if m.Content == "" && len(m.parts) > 0 {
			texts := make([]string, 0, len(m.parts))
			for _, i := range slices.Sorted(maps.Keys(m.parts)) {
				texts = append(texts, m.parts[i])
			}
			m.Content = strings.Join(texts, "\n")
		}
		for _, i := range slices.Sorted(maps.Keys(m.calls)) {
			m.ToolCalls = append(m.ToolCalls, *m.calls[i])
		}
		messages = append(messages, m)
	}
	return messages
}

// set stores one field and reports whether it was one a message has.
func (m *message) set(field string, value pcommon.Value) bool {
	switch field {
	case "role":
		m.Role = value.AsString()
		return true
	case "content":
		m.Content = value.AsString()
		return true
	case "name":
		m.Name = value.AsString()
		return true
	case "tool_call_id":
		m.ToolCallID = value.AsString()
		return true
	}

	if rest, ok := strings.CutPrefix(field, "contents."); ok {
		i, part, ok := cutIndex(rest)
		if !ok || part != "message_content.text" {
			return false
		}
		if m.parts == nil {
			m.parts = map[int]string{}
		}
		m.parts[i] = value.AsString()
		return true
	}

	rest, ok := strings.CutPrefix(field, "tool_calls.")
	if !ok {
		return false
	}
	i, part, ok := cutIndex(rest)
	if !ok {
		return false
	}
	var target func(*toolCall) *string
	switch part {
	case "id", "tool_call.id":
		target = func(c *toolCall) *string { return &c.ID }
	case "name", "tool_call.function.name":
		target = func(c *toolCall) *string { return &c.Name }
	case "arguments", "tool_call.function.arguments":
		target = func(c *toolCall) *string { return &c.Arguments }
	default:
		return false
	}
	if m.calls == nil {
		m.calls = map[int]*toolCall{}
	}
	if m.calls[i] == nil {
		m.calls[i] = &toolCall{}
	}
	*target(m.calls[i]) = value.AsString()
	return true
}

// cutIndex splits "12.role" into 12 and "role". Nine digits fit an int
// everywhere and are more messages than a request can hold.
func cutIndex(s string) (index int, rest string, ok bool) {
	digits, rest, ok := strings.Cut(s, ".")
	if !ok || digits == "" || len(digits) > 9 {
		return 0, "", false
	}
	for _, c := range []byte(digits) {
		if c < '0' || c > '9' {
			return 0, "", false
		}
	}
	index, err := strconv.Atoi(digits)
	return index, rest, err == nil
}

// encodeMessages renders messages as the JSON array the prompt column holds, or
// "" when none of them says anything.
func encodeMessages(messages []*message) string {
	if !slices.ContainsFunc(messages, func(m *message) bool {
		return m.Content != "" || len(m.ToolCalls) > 0
	}) {
		return ""
	}
	var out bytes.Buffer
	enc := json.NewEncoder(&out)
	enc.SetEscapeHTML(false) // a prompt full of < and > has to stay readable
	if err := enc.Encode(messages); err != nil {
		return ""
	}
	return strings.TrimSuffix(out.String(), "\n")
}

// answerText is the completion column's form of an answer: its text when that is
// all there is, the messages when a tool call or a second choice would be lost.
func answerText(messages []*message) string {
	if len(messages) == 1 && len(messages[0].ToolCalls) == 0 {
		return messages[0].Content
	}
	return encodeMessages(messages)
}
