import "server-only";

/**
 * Whether the sender of a model call reported its token counts. The columns
 * cannot be empty, so a call without counts is stored with 0 tokens: a stream
 * without usage, or one that the application left early. The attributes still
 * tell: ingest keeps every name it read, so a 0 without a name was not reported.
 *
 * The names are the ones `readModelCall` reads (services/ingest,
 * internal/mapping/conventions.go); `token-counts.test.ts` compares the two.
 */
export const INPUT_NAMES = [
  "gen_ai.usage.input_tokens",
  "gen_ai.usage.prompt_tokens",
  "llm.token_count.prompt",
  "ai.usage.inputTokens",
  "ai.usage.promptTokens",
  "ai.usage.tokens",
];
export const OUTPUT_NAMES = [
  "gen_ai.usage.output_tokens",
  "gen_ai.usage.completion_tokens",
  "llm.token_count.completion",
  "ai.usage.outputTokens",
  "ai.usage.completionTokens",
];

/**
 * An embedding has no output to count. Its span or its model says what it is, and
 * both are columns: the kind of call is also an attribute, but reading the values
 * of those makes the costs page several times slower.
 */
const NAMED_BY = ["name", "gen_ai_request_model", "gen_ai_response_model"] as const;

interface Counted extends Record<(typeof NAMED_BY)[number], string> {
  input_tokens: number;
  output_tokens: number;
  attributes: Record<string, string>;
}

export function reportedTokens(call: Counted): { input: boolean; output: boolean } {
  const has = (names: string[]) => names.some((name) => Object.hasOwn(call.attributes, name));
  return {
    input: call.input_tokens > 0 || has(INPUT_NAMES),
    output:
      call.output_tokens > 0 || has(OUTPUT_NAMES) || NAMED_BY.some((column) => call[column].toLowerCase().includes("embed")),
  };
}

const quoted = (names: string[]) => names.map((name) => `'${name}'`).join(", ");
const EMBEDDING = `(${NAMED_BY.map((column) => `${column} ILIKE '%embed%'`).join(" OR ")})`;

/**
 * The same rule in both stores' SQL: true when a count is missing. The columns
 * come first, so the attributes of a call with both counts are never opened.
 */
export const TOKENS_MISSING = `(
  (input_tokens = 0 AND NOT hasAny(mapKeys(attributes), [${quoted(INPUT_NAMES)}]))
  OR (output_tokens = 0 AND NOT ${EMBEDDING} AND NOT hasAny(mapKeys(attributes), [${quoted(OUTPUT_NAMES)}]))
)`;
export const TOKENS_MISSING_PG = `(
  (input_tokens = 0 AND NOT attributes ?| ARRAY[${quoted(INPUT_NAMES)}])
  OR (output_tokens = 0 AND NOT ${EMBEDDING} AND NOT attributes ?| ARRAY[${quoted(OUTPUT_NAMES)}])
)`;
