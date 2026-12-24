import { fmtCost, fmtTokens } from "./format";
import type { LlmDetail, Trace } from "./types";

const NOT_REPORTED = "not reported";

export const tokenCount = (n: number | undefined): string => (n === undefined ? NOT_REPORTED : fmtTokens(n));

/** Both counts of a call in one line: `900→300 tok`. */
export function tokensInOut({ inputTokens, outputTokens }: LlmDetail): string {
  if (inputTokens === undefined && outputTokens === undefined) return `tokens ${NOT_REPORTED}`;
  if (inputTokens === undefined) return `${outputTokens} tok out, input ${NOT_REPORTED}`;
  if (outputTokens === undefined) return `${inputTokens} tok in, output ${NOT_REPORTED}`;
  return `${inputTokens}→${outputTokens} tok`;
}

/** Tokens moved and the price of them is 0. */
const isFree = (llm: LlmDetail) => llm.costUsd === 0 && (llm.inputTokens ?? 0) + (llm.outputTokens ?? 0) > 0;

export function callCost(llm: LlmDetail): string {
  if (llm.costAtLeastUsd !== undefined) return `at least ${fmtCost(llm.costAtLeastUsd)}`;
  return isFree(llm) ? "$0.00" : fmtCost(llm.costUsd ?? 0);
}

/** The totals of a trace, with the calls that they leave out. */
export function traceTokens({ totalTokens, callsWithoutTokens: missing }: Trace): string {
  if (!missing) return fmtTokens(totalTokens);
  return totalTokens === 0 ? NOT_REPORTED : `${fmtTokens(totalTokens)} + ${missing} ${missing === 1 ? "call" : "calls"} ${NOT_REPORTED}`;
}

export function traceCost({ costUsd, callsWithoutCost: missing, spans }: Trace): string {
  if (missing) return costUsd === 0 ? "—" : `${fmtCost(costUsd)} + ${missing} ${missing === 1 ? "call" : "calls"} unknown`;
  return costUsd === 0 && spans.some((s) => s.llm && isFree(s.llm)) ? "$0.00" : fmtCost(costUsd);
}
