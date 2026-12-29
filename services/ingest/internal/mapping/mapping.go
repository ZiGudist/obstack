// Package mapping turns decoded OTLP payloads into the ClickHouse rows of D7.
// It is the service's interop surface: everything the product can show about a
// span is decided here, from foreign OTel SDKs as much as from obstack's own, so
// the attribute names below are a contract rather than an implementation detail.
//
// # GenAI extraction contract (D8)
//
// LLM spans are recognised and unpacked from these span attributes (other
// producers' names for the same facts are in the next section):
//
//	gen_ai.system                 -> gen_ai_system
//	gen_ai.request.model          -> gen_ai_request_model
//	gen_ai.response.model         -> gen_ai_response_model
//	gen_ai.usage.input_tokens     -> input_tokens
//	gen_ai.usage.output_tokens    -> output_tokens
//	gen_ai.prompt                 -> prompt
//	gen_ai.completion             -> completion
//	gen_ai.response.finish_reason -> finish_reason  (or …finish_reasons[0])
//
// prompt and completion live only in those dedicated ZSTD columns: they are
// deliberately left out of the attributes Map, so readers — the web adapter
// today, the M2 SDK docs tomorrow — take them from the columns and never from
// attributes['gen_ai.prompt'] (D8 amendment).
//
// cost_usd is written here, at ingest (D9): what a gateway says it charged when
// one says so (see "Gateways" below), and otherwise an estimate from the token
// counts and the price list, the workspace's own prices first.
//
// # Other producers' names (span attributes)
//
// Five more conventions describe the same model call. Each was read from its
// source and captured from a real library, the first one through the two that
// have adopted it: the trimmed captures are testdata/conventions.
//
//	OTel GenAI semconv        semantic-conventions-genai v0.1.0
//	OpenInference             openinference-semantic-conventions 0.1.48
//	OpenLLMetry (Traceloop)   traceloop-sdk 0.64.2, and 0.49.8 for its older,
//	                          indexed prompt and completion attributes
//	Vercel AI SDK             ai 6.0.352 (ai.* names); ai 7.1.19 with
//	                          @ai-sdk/otel 1.0.210 (semconv names)
//	Claude Code               2.1.352 (semconv names, plus two of its own)
//
// PRECEDENCE is per column, first non-empty value wins, in the order below. It
// is always the same: the D8 names above, then current semconv, then older
// gen_ai.* names, then OpenInference, then ai.*, then Claude Code. A span that
// carries the D8 names therefore maps as if the others were not there.
//
//	gen_ai_system          gen_ai.system, gen_ai.provider.name,
//	                       llm.provider, llm.system, ai.model.provider
//	gen_ai_request_model   gen_ai.request.model, llm.request.model_name,
//	                       llm.model_name, embedding.model_name, ai.model.id
//	gen_ai_response_model  gen_ai.response.model, llm.response.model_name,
//	                       ai.response.model
//	input_tokens           gen_ai.usage.input_tokens, …prompt_tokens,
//	                       llm.token_count.prompt, ai.usage.inputTokens,
//	                       …promptTokens, …tokens (embeddings)
//	output_tokens          gen_ai.usage.output_tokens, …completion_tokens,
//	                       llm.token_count.completion, ai.usage.outputTokens,
//	                       …completionTokens
//	finish_reason          gen_ai.response.finish_reason, …finish_reasons[0],
//	                       gen_ai.completion.0.finish_reason,
//	                       llm.finish_reason, ai.response.finishReason
//	prompt                 gen_ai.prompt, gen_ai.input.messages,
//	                       gen_ai.prompt.N.*, llm.input_messages.N.*,
//	                       ai.prompt.messages, ai.values,
//	                       new_context (Claude Code), input.value
//	completion             gen_ai.completion, gen_ai.output.messages,
//	                       gen_ai.completion.N.*, llm.output_messages.N.*,
//	                       ai.response.text, …object, …toolCalls,
//	                       response.model_output (Claude Code), output.value
//
// Token counts take the first attribute PRESENT, not the first non-zero one: a
// reported 0 is an answer.
//
// Two generic names are read only where their producer is certain: new_context
// needs span.type="llm_request", and output.value is skipped on an
// OpenInference EMBEDDING span, where it is the vectors.
//
// A prompt or completion that arrives as one attribute is stored as it came,
// and left out of the attributes Map, exactly like gen_ai.prompt. One that
// arrives as an attribute per field (the N forms) is assembled: the prompt
// becomes a JSON array of {role, content, name, tool_calls, tool_call_id}, the
// completion becomes the answer's text, or the same array when there are tool
// calls or several choices. The N attributes stay in the Map, because assembly
// keeps only those fields.
//
// Not read, and left in the Map: gen_ai.system_instructions (semconv keeps it
// apart from the messages, and nothing here re-encodes) and any cost a producer
// that is not one of the gateways below computed. Such a number is one more
// estimate, from a price list we cannot see.
//
// # Cached input (span attributes)
//
// A provider charges less for input it reads from its cache, and some charge more
// for input they write to it. The estimate in cost_usd needs both counts. They
// have no column: they stay in the attributes Map, and input_tokens keeps the
// number the span reports.
//
//	read     gen_ai.usage.cache_read.input_tokens,
//	         gen_ai.usage.cache_read_input_tokens,
//	         llm.token_count.prompt_details.cache_read,
//	         ai.usage.inputTokenDetails.cacheReadTokens,
//	         ai.usage.cachedInputTokens
//	written  gen_ai.usage.cache_write.input_tokens,
//	         gen_ai.usage.cache_creation.input_tokens (its earlier name),
//	         gen_ai.usage.cache_creation_input_tokens,
//	         llm.token_count.prompt_details.cache_write,
//	         ai.usage.inputTokenDetails.cacheWriteTokens
//
// They are read from the convention that input_tokens came from. Whether that
// input count HOLDS the cached tokens depends on the producer, and the
// instrumentation scope names the producer. Each was read from its source, and
// most were captured too (testdata/cached-input.json). For OpenInference,
// OpenLLMetry and botocore, every release that reports Claude with cached counts
// was compared; for Claude Code and Anthropic's SDKs the first and the last one;
// for AI SDK 5.0.303, 6.0.0, 6.0.352 and 7.1.19; for LiteLLM 1.115.0:
//
//	holds them   Claude Code (2.1.331 to 2.1.352); Anthropic's
//	             SDKs (Python 1.14.0 to 2.25.0, TypeScript 0.134.0 to 1.25.0);
//	             OpenInference for Anthropic, Bedrock (0.1.60), Google GenAI,
//	             LangChain (0.1.55), LiteLLM (0.1.35), LlamaIndex, OpenAI and
//	             OpenAI Agents (Python), and for Anthropic, Bedrock (0.5.14) and
//	             OpenAI (JavaScript); OpenLLMetry (Python); AI SDK 5, 6 and 7;
//	             LiteLLM. A version in brackets is the first that does: before
//	             it the count left them out
//	leaves them  OpenTelemetry's botocore 0.66b0 to 0.67b2 (Bedrock Converse);
//	out          OpenLLMetry's JavaScript Anthropic instrumentation 0.23.0 to
//	             0.27.0
//	passes on    OpenLLMetry for LlamaIndex: out for Claude, in for the rest,
//	             as the providers' own APIs count
//
// Whatever the producer, cached tokens that outnumber the input count are not in
// it. In every other case that the scope does not settle, the whole input count
// is priced as ordinary input, as if nothing had been cached:
//
//	an older or unnamed version of a library with a version in brackets
//	any other scope                   obstack's own SDKs, which send no cached
//	                                  counts, and OpenTelemetry's
//	                                  opentelemetry.util.genai.handler, which
//	                                  several libraries share
//	Claude, AI SDK 5 or early 6       both send ai.usage.cachedInputTokens alone,
//	                                  next to counts that mean different things
//	Claude on Bedrock, AI SDK 5 or 6  their versions disagree
//	Claude on Bedrock, LangChain      likewise
//
// Anthropic keeps a write for five minutes, or for an hour at a higher price. The
// part kept for an hour is read from:
//
//	Anthropic's SDKs,  anthropic.usage.cache_creation.ephemeral_1h_input_tokens
//	obstack's SDKs
//	AI SDK 6           the same count in ai.response.providerMetadata, which is
//	                   JSON. AI SDK 7 sends that only when asked to
//	Claude Code        cache_ttl, one label for the whole request. It says 1h
//	                   when nothing was written for five minutes, or when an
//	                   hour was asked for and the answer does not say. A request
//	                   that wrote both kinds says 5m, and is priced as if all of
//	                   it was. The api_request log event has both counts, but
//	                   costs come from spans
//
// OpenInference, OpenLLMetry, OpenTelemetry's botocore and LiteLLM do not send it,
// and semconv has no name for it. Without it a write is priced as the default one,
// and so is a write that OpenAI keeps for 12 hours.
//
// # Long prompts (span attributes)
//
// Some models cost more when the prompt of a request is long. Its length is the
// input count, and the cached tokens too when that count leaves them out. Where
// nothing settles whether it does, the input count alone decides, so a prompt that
// is long only with its cached tokens pays the lower price.
//
// The limit is for one request, and an llm span is one request, but for OpenAI
// Codex: it reports a turn, with the tokens of all its requests added up
// (codex.turn.token_usage.total_tokens). A turn always pays the lower price.
//
// # Gateways (span attributes)
//
// A gateway bills the call, so its figure beats our estimate, and beats a price
// the workspace set itself: that price is still a way to estimate. It is read
// from llm spans only, from exactly these attributes. OpenRouter's and Vercel's
// come from their documentation, LiteLLM's from captures of 1.115.0 and, for its
// newer tracing (LITELLM_OTEL_V2), of 1.115.1; all of them
// are in testdata/gateways.
//
//	OpenRouter         gen_ai.usage.total_cost, on service.name=openrouter
//	LiteLLM            gen_ai.cost.total_cost, or litellm.cost.total from its
//	                   newer tracing
//	Vercel AI Gateway  vercel.ai_gateway.cost.total, in US dollars
//
// An amount that is negative, not finite, not a number or over 10,000 dollars is
// ignored, and the estimate stands. A reported 0 means:
//
//	OpenRouter         a free call when is_byok (below) is false. Otherwise it
//	                   may be a call on the customer's own key, so: the estimate.
//	LiteLLM            a free call when litellm.cache_hit is true. Otherwise
//	                   LiteLLM had no price for the model, so: the estimate.
//	Vercel AI Gateway  a free call when vercel.ai_gateway.credential.type is
//	                   system, else the estimate.
//
// On the customer's OWN PROVIDER KEY a gateway charges a fee at most, and the
// provider bills the tokens. The cost is then both:
//
//	OpenRouter         total_cost plus gen_ai.usage.input_cost and …output_cost,
//	                   which stay the price of the tokens. The key is the
//	                   customer's when span.metadata.openrouter_generation.is_byok
//	                   or …openrouter_cost_allocation.is_byok says so. Each needs
//	                   a switch in OpenRouter's settings; without them, a total
//	                   under half of input plus output is ignored, since a free
//	                   model reports the same: the estimate.
//	Vercel AI Gateway  vercel.ai_gateway.cost.market, the provider's list price,
//	                   when credential.type is byok and it is the larger.
//
// MODEL NAMES that a gateway or a cloud wraps around a listed one are read in
// internal/pricing/names.go. Three producers need the rest of the span to be read:
//
//	LiteLLM  The proxy reports the alias from its own config as the response
//	         model. A response model equal to litellm.model_group is that alias
//	         and is left out: of the price, and of gen_ai_response_model.
//	         The newer tracing reports the alias as the request model too. When
//	         litellm.provider.model names another model, the row has that one,
//	         without the provider in front, and a response model equal to the
//	         alias is left out as well.
//	Azure    The request model is the customer's name for a deployment, which can
//	         be another model's name, so the response model alone decides the
//	         price. The deployment's name is used only without one. A span is
//	         Azure's when any provider attribute starts with azure or az.ai., or
//	         server.address ends in .azure.com (.us, .cn).
//	Bedrock  The region in a model id (us., global.) is part of the price. A
//	         claude-… name on a span of provider aws or bedrock has lost it, and
//	         so has every id from OpenLLMetry's Bedrock instrumentation. Those
//	         stay unpriced instead of taking Anthropic's own, lower price.
//
// # GenAI log-record extraction (D38 FINAL / D42, carry-forward 3)
//
// A log record is the second, independent wire form GenAI content arrives in:
// upstream's Events API, as opposed to the obstack-SDK's span-attribute form
// above. Unlike spans, log records get no layer gate — any log record carrying
// either attribute below is unpacked, unconditionally, into obstack.logs'
// prompt/completion columns (span_id already identifies which span it belongs
// to; that column has existed since M1):
//
//	gen_ai.input.messages  -> prompt
//	gen_ai.output.messages -> completion
//
// The fill is pcommon's AsString, which is one of two cases depending on what
// the producer sent: a plain string value is stored verbatim; a structured
// value (semconv types the attribute `any`, and upstream's Events API sends
// one) has no producer JSON bytes to preserve — a protobuf AnyValue, not text
// — so AsString renders it through pcommon's canonical JSON serialization
// (deterministic, alphabetically-sorted keys), test-pinned in the fixtures
// below rather than merely described. Either way nothing is re-encoded or
// truncated after that. As above, both keys are excluded from the row's
// attributes Map regardless of whether either was present (D8 amendment
// extended to logs): a reader takes prompt/completion from the dedicated
// columns, never from attributes['gen_ai.input.messages'].
//
// Span-EVENT extraction (gen_ai.* attributes on a span's own Events()) is NOT
// implemented: no known producer emits that wire form, and D38 FINAL rules it
// speculative until one does.
//
// # Recorded errors
//
// An SDK records an error as a span event called "exception". The type, the message and
// the stack trace of the last one go into the span's attributes under their own names
// (exception.type, exception.message, exception.stacktrace), unless the span carries them
// itself. A failed span without a status message gets its message from there. No other
// span event is kept.
//
// # Precedence when both forms describe one span (D42(d); read-time, T6's to implement)
//
// Per field (prompt, completion) independently: a non-empty span column always
// wins; only when it is empty does an event-derived (log-record) value fill it.
// When more than one log row matches (workspace_id, trace_id, span_id), the
// field is taken from the earliest-timestamp row whose *that* field is
// non-empty — resolved per field, so a prompt-only row and a later
// completion-only row each fill their own. Deterministic, because the read is
// already timestamp-ordered. At equal timestamps, ties resolve by the total
// order (timestamp, span_id, prompt, completion) — deterministic across parts
// and merges. Content never enters cost or token computation, which
// stays span-attribute-sourced (D9): no double-count by construction. T2 lands
// the rows below; T6 implements the read that applies this precedence.
//
// Fixtures in mapping_test.go and write/integration_test.go encode the
// gen_ai.input.messages / gen_ai.output.messages message-array shape from OTel
// semantic conventions gen-ai-events, rev v1.37.0 (2025-09) —
// https://opentelemetry.io/docs/specs/semconv/gen-ai/gen-ai-events/.
//
// # Layer classification (D8)
//
// Every row carries a layer, decided in this order — first match wins:
//
//	the span says it is a model call        -> llm
//	any other gen_ai.* attribute, unless the
//	  span says what else it is             -> llm
//	obstack.agent.step                      -> agent
//	obstack.tool.name                       -> tool
//	the span says what else it is           -> agent, tool or other
//	gen_ai.tool.name or gen_ai.tool.call.id -> tool
//	http.request.method or http.route       -> api
//	otherwise                               -> other
//
// "The span says" means one of five attributes, asked in this order; a value
// that is not listed says nothing and the next one is asked:
//
//	gen_ai.operation.name    llm    chat, text_completion, generate_content,
//	                                embeddings, realtime_inference
//	                         agent  invoke_*, create_agent, plan, agent_step,
//	                                execute_task
//	                         tool   execute_tool, retrieval, rerank, and the
//	                                memory operations
//	                         other  fetch_response, user_speech
//	mastra.span.type         agent  model_generation, workflow_*
//	                         tool   *tool_call
//	                         other  every other kind
//	openinference.span.kind  llm    LLM, EMBEDDING
//	                         agent  AGENT, CHAIN
//	                         tool   TOOL, RETRIEVER, RERANKER
//	traceloop.span.kind      agent  workflow, task, agent
//	                         tool   tool
//	ai.operationId           llm    *.doGenerate, *.doStream, *.doEmbed
//	                         agent  ai.generateText, ai.streamText,
//	                                ai.generateObject, ai.streamObject
//	                         tool   ai.toolCall
//
// This is what keeps a trace from being counted twice. An agent span in these
// conventions carries the run's TOTAL tokens (invoke_agent, ai.generateText)
// beside the calls that spent them; as a non-llm row its GenAI columns stay
// empty, so only the calls are counted and priced. fetch_response reads an
// earlier answer back and runs no model, so it is not a call either. The price
// of the rule: an agent that runs somewhere else and reports only its total has
// no call span to count, so its tokens stay in the attributes Map.
//
// Some gen_ai.* attributes are context that a producer stamps on every span of
// a run, database queries included, and so say nothing about the one they are
// on. They never make a span llm: gen_ai.agent.*, gen_ai.conversation.id,
// gen_ai.provider.name and gen_ai.tool.*, except gen_ai.tool.definitions,
// which only a request carries.
//
// The mapping sees one span at a time, so it cannot tell that two llm spans
// describe one call. Three known producers do that: LlamaIndex under
// OpenInference and an embedding in @ai-sdk/otel (the outer span has no tokens,
// so only the call count is doubled), and the Anthropic SDK's own spans beside
// another instrumentation of it (tokens too). An application that traces its own
// calls and sends them through a gateway that exports too is a fourth: nothing
// on either span says that the other exists, so the guides say to pick one.
//
// Two spans that say LLM run no model, and are other like fetch_response. Their
// scope and name tell: in OpenInference's LlamaIndex spans a name that ends in
// ._prepare_chat_with_tools, which puts a request together before each call of an
// agent, and in its OpenAI spans InputTokenCountResponse, which asks how many tokens
// a text has, as CrewAI does after a tool.
//
// Inside one gateway's export the attempts are told apart. A span for one try of
// a call names a model like a call does, and a retry or a fallback would count
// again, so these are other instead of llm: OpenRouter's, by service.name and a
// name starting "provider attempt ", and Vercel's, by any
// vercel.ai_gateway.attempt.* or …model_attempt.* attribute.
//
// 'infra' is reserved for the M2 collector spans and is never assigned here.
// The layer is always set explicitly, on every row (D22): the column's zero
// value is 'other', so an unset layer would be indistinguishable from a span
// that genuinely matched nothing.
//
// # What a span calls
//
// peer_system and peer_name name the database, queue, outside API or model provider
// that a span calls. Their rules are at the top of peers.go.
//
// # Where a span ran
//
// environment is the resource's deployment.environment.name, or the older
// deployment.environment when the first is missing or empty. It is kept as it was sent,
// without the spaces around it and up to 200 characters. What a name means (is "live"
// production?) is for the reader to say: apps/web, lib/environments.ts. Only spans have
// the column. Logs and metrics keep the attributes themselves.
package mapping

import (
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"go.opentelemetry.io/collector/pdata/pcommon"
)

// Layer values, matching the Enum8 in 0001_spans.sql.
const (
	LayerOther = "other"
	LayerAPI   = "api"
	LayerAgent = "agent"
	LayerTool  = "tool"
	LayerLLM   = "llm"
)

// The attributes the classifier and the extractor read. Named constants because
// each one is a promise to instrumentation authors, not a local string.
const (
	genAIPrefix = "gen_ai."

	attrGenAISystem        = "gen_ai.system"
	attrGenAIRequestModel  = "gen_ai.request.model"
	attrGenAIResponseModel = "gen_ai.response.model"
	attrGenAIInputTokens   = "gen_ai.usage.input_tokens"
	attrGenAIOutputTokens  = "gen_ai.usage.output_tokens"
	attrGenAICacheRead     = "gen_ai.usage.cache_read.input_tokens"
	attrGenAICacheCreation = "gen_ai.usage.cache_creation.input_tokens"
	attrGenAIPrompt        = "gen_ai.prompt"
	attrGenAICompletion    = "gen_ai.completion"
	attrGenAIFinishReason  = "gen_ai.response.finish_reason"
	attrGenAIFinishReasons = "gen_ai.response.finish_reasons"

	// Seconds until a streamed answer began. No column holds it: it stays in the
	// attributes Map, where the trace page shows it.
	attrGenAITimeToFirstChunk = "gen_ai.response.time_to_first_chunk"

	// Anthropic's own name for a count that semconv has no name for.
	attrAnthropicCacheWrite1h = "anthropic.usage.cache_creation.ephemeral_1h_input_tokens"

	attrAgentStep = "obstack.agent.step"
	attrToolName  = "obstack.tool.name"
	// attrCostFree is ours to write, never the sender's: "true" on a call whose
	// price is known and is 0. The cost page reads it (costs.ts), since cost_usd is
	// also 0 where the price is not known.
	attrCostFree   = "obstack.cost.free"
	attrHTTPMethod = "http.request.method"
	attrHTTPRoute  = "http.route"
)

// The error that an SDK recorded on a span: an event of the span, and what it carries.
const (
	exceptionEvent          = "exception"
	attrExceptionType       = "exception.type"
	attrExceptionMessage    = "exception.message"
	attrExceptionStacktrace = "exception.stacktrace"

	// In characters. A stack trace of a web framework is 3,000 to 10,000 of them.
	maxException           = 16_000
	maxStatusFromException = 1_000
)

// The log-record GenAI content attributes (D38 FINAL / D42) — see the package
// doc's "GenAI log-record extraction" section for the contract.
const (
	attrGenAIInputMessages  = "gen_ai.input.messages"
	attrGenAIOutputMessages = "gen_ai.output.messages"
)

// Attributes that say what kind of work a span is — see "Layer classification".
const (
	attrGenAIOperation    = "gen_ai.operation.name"
	attrOpenInferenceKind = "openinference.span.kind"
	attrMastraSpanType    = "mastra.span.type"
	attrTraceloopKind     = "traceloop.span.kind"
	attrAIOperation       = "ai.operationId"

	attrGenAIProvider        = "gen_ai.provider.name"
	attrGenAIConversation    = "gen_ai.conversation.id"
	attrGenAIToolName        = "gen_ai.tool.name"
	attrGenAIToolCallID      = "gen_ai.tool.call.id"
	attrGenAIToolDefinitions = "gen_ai.tool.definitions"
)

// Other producers' names for the GenAI columns — see "Other producers' names".
// Read on llm spans only, in the order that section gives.
const (
	// Older gen_ai.* names. The two prompt/completion names are also prefixes:
	// OpenLLMetry before 0.53 wrote gen_ai.prompt.0.content and so on.
	attrGenAIPromptTokens     = "gen_ai.usage.prompt_tokens"
	attrGenAICompletionTokens = "gen_ai.usage.completion_tokens"
	attrGenAICompletionFinish = "gen_ai.completion.0.finish_reason"

	attrOpenInferenceProvider         = "llm.provider"
	attrOpenInferenceSystem           = "llm.system"
	attrOpenInferenceModel            = "llm.model_name"
	attrOpenInferenceRequestModel     = "llm.request.model_name"
	attrOpenInferenceResponseModel    = "llm.response.model_name"
	attrOpenInferenceEmbeddingModel   = "embedding.model_name"
	attrOpenInferencePromptTokens     = "llm.token_count.prompt"
	attrOpenInferenceCompletionTokens = "llm.token_count.completion"
	attrOpenInferenceFinishReason     = "llm.finish_reason"
	attrOpenInferenceInputMessages    = "llm.input_messages"
	attrOpenInferenceOutputMessages   = "llm.output_messages"
	attrOpenInferenceInput            = "input.value"
	attrOpenInferenceOutput           = "output.value"

	attrAIProvider         = "ai.model.provider"
	attrAIModel            = "ai.model.id"
	attrAIResponseModel    = "ai.response.model"
	attrAIInputTokens      = "ai.usage.inputTokens"
	attrAIPromptTokens     = "ai.usage.promptTokens"
	attrAIEmbeddingTokens  = "ai.usage.tokens"
	attrAIOutputTokens     = "ai.usage.outputTokens"
	attrAICompletionTokens = "ai.usage.completionTokens"
	attrAIFinishReason     = "ai.response.finishReason"
	attrAIPromptMessages   = "ai.prompt.messages"
	attrAIValues           = "ai.values"
	attrAIText             = "ai.response.text"
	attrAIObject           = "ai.response.object"
	attrAIToolCalls        = "ai.response.toolCalls"

	attrClaudeCodeSpanType = "span.type"
	attrClaudeCodeInput    = "new_context"
	attrClaudeCodeOutput   = "response.model_output"
)

// Resource attributes promoted to their own columns (D7).
const (
	attrServiceName  = "service.name"
	attrK8sNamespace = "k8s.namespace.name"
	attrK8sPod       = "k8s.pod.name"
	attrK8sContainer = "k8s.container.name"
	attrK8sNode      = "k8s.node.name"

	attrEnvironment    = "deployment.environment.name"
	attrOldEnvironment = "deployment.environment"
)

// maxEnvironment is the longest name that an owner can say the meaning of
// (environment_groups in pgmigrations/0028_fixes.sql).
const maxEnvironment = 200

// SpanRow is one row of obstack.spans. Field order is the writer's business;
// this struct is addressed by name.
type SpanRow struct {
	WorkspaceID   string
	TraceID       string
	SpanID        string
	ParentSpanID  string
	Name          string
	Kind          string
	Service       string
	Environment   string // "" when the sender does not say
	StartTime     time.Time
	DurationNS    uint64
	StatusCode    string
	StatusMessage string

	Layer string

	GenAISystem        string
	GenAIRequestModel  string
	GenAIResponseModel string
	InputTokens        uint32
	OutputTokens       uint32
	CostUSD            float64
	FinishReason       string
	Prompt             string
	Completion         string

	K8sNamespace string
	K8sPod       string
	K8sContainer string
	K8sNode      string

	// What the span calls outside its service, both empty when it calls nothing.
	PeerSystem string
	PeerName   string

	Attributes         map[string]string
	ResourceAttributes map[string]string
}

// LogRow is one row of obstack.logs.
type LogRow struct {
	WorkspaceID    string
	Timestamp      time.Time
	TraceID        string
	SpanID         string
	SeverityNumber uint8
	SeverityText   string
	Body           string
	Service        string

	// Prompt and Completion carry the log-record GenAI wire form (D38 FINAL /
	// D42): empty unless the record carried gen_ai.input.messages /
	// gen_ai.output.messages. Unlike SpanRow's Prompt/Completion, filling these
	// is unconditional — logs get no layer gate.
	Prompt     string
	Completion string

	K8sNamespace string
	K8sPod       string
	K8sContainer string

	Attributes         map[string]string
	ResourceAttributes map[string]string
}

// resource holds the columns lifted out of a ResourceSpans/ResourceLogs, mapped
// once per resource rather than once per record.
type resource struct {
	service      string
	environment  string
	k8sNamespace string
	k8sPod       string
	k8sContainer string
	k8sNode      string
	attributes   map[string]string
	series       *seriesOf // of metrics
}

func mapResource(attrs pcommon.Map) resource {
	return resource{
		service:      clipListed(attrStr(attrs, attrServiceName)),
		environment:  environmentOf(attrs),
		k8sNamespace: clipName(attrStr(attrs, attrK8sNamespace)),
		k8sPod:       clipName(attrStr(attrs, attrK8sPod)),
		k8sContainer: clipName(attrStr(attrs, attrK8sContainer)),
		k8sNode:      clipName(attrStr(attrs, attrK8sNode)),
		attributes:   flattenAttributes(attrs),
	}
}

// maxName is how many bytes a name may have that the product lists, groups by or writes into
// a message: of a service, a span, a model or a metric, a unit, a label and what it says. A
// list of them is in memory whole, so one that is longer is cut.
const maxName = 4096

// maxListed is the same for a service, a model and the method of a request. A page of the
// traces has 200 of them, each with up to 200 services and as many models.
const maxListed = 500

func clipName(s string) string { return clipBytes(s, maxName) }

func clipListed(s string) string { return clipBytes(s, maxListed) }

func clipBytes(s string, most int) string {
	if len(s) <= most {
		return s
	}
	return strings.ToValidUTF8(s[:most], "") + "…"
}

// clipNames is clipName for every key and value of a map.
func clipNames(m map[string]string) map[string]string {
	for k, v := range m {
		if len(k) > maxName || len(v) > maxName {
			clipped := make(map[string]string, len(m))
			for k, v := range m {
				clipped[clipName(k)] = clipName(v)
			}
			return clipped
		}
	}
	return m
}

func environmentOf(attrs pcommon.Map) string {
	for _, key := range []string{attrEnvironment, attrOldEnvironment} {
		if name := clipTo(attrStr(attrs, key), maxEnvironment); name != "" {
			return name
		}
	}
	return ""
}

// flattenAttributes renders an attribute map as the Map(String, String) column.
// Nested maps and slices become JSON, which is what pcommon's own AsString does
// and what every OTLP JSON exporter would have sent anyway. Keys in skip are
// left out — the writer stores them in dedicated columns and a second copy in an
// uncompressed Map would be pure waste.
func flattenAttributes(attrs pcommon.Map, skip ...string) map[string]string {
	out := make(map[string]string, attrs.Len())
	for k, v := range attrs.All() {
		if slices.Contains(skip, k) {
			continue
		}
		out[k] = v.AsString()
	}
	return out
}

func attrStr(attrs pcommon.Map, key string) string {
	v, ok := attrs.Get(key)
	if !ok {
		return ""
	}
	return v.AsString()
}

// firstStr reads the first of keys that has a non-empty value, and says which
// one it was.
func firstStr(attrs pcommon.Map, keys ...string) (value, key string) {
	for _, k := range keys {
		if s := attrStr(attrs, k); s != "" {
			return s, k
		}
	}
	return "", ""
}

// firstAttr reads the first of keys that is present, whatever its value.
func firstAttr(attrs pcommon.Map, keys ...string) (value pcommon.Value, key string, ok bool) {
	for _, k := range keys {
		if v, ok := attrs.Get(k); ok {
			return v, k, true
		}
	}
	return pcommon.Value{}, "", false
}

// attrUint32 reads a token count. SDKs disagree on the wire type — the OTel spec
// says int, but JSON exporters and a few instrumentations send a double or a
// string — and a token count that arrives as "1024" is still a token count.
//
// keys are one fact's names in precedence order; the first one present answers.
func attrUint32(attrs pcommon.Map, keys ...string) uint32 {
	v, _, ok := firstAttr(attrs, keys...)
	if !ok {
		return 0
	}
	var n int64
	switch v.Type() {
	case pcommon.ValueTypeInt:
		n = v.Int()
	case pcommon.ValueTypeDouble:
		n = int64(v.Double())
	case pcommon.ValueTypeStr:
		n, _ = strconv.ParseInt(strings.TrimSpace(v.Str()), 10, 64)
	}
	if n < 0 {
		return 0
	}
	if n > math.MaxUint32 {
		return math.MaxUint32
	}
	return uint32(n)
}
