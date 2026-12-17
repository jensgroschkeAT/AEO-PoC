// Trusted price table and cost calculation in integer micro-USD.
// Cost is computed from the usage object of the provider's API response as
// read by the trusted adapter. Nothing a model writes is used. Every component
// is rounded up, the dearest applicable rate is used where a field could be
// billed at several rates, and anything unexpected yields null (the ledger
// then books the reserved maximum and locks the budget).
//
// What these numbers are: conservative amounts for the project's own ledger.
// What they are not: the provider's invoice, and not a cap the provider
// enforces. The ledger is built to be at or above the invoice; only the
// provider's billing page says what was actually charged.

export const MICRO = 1_000_000;

/**
 * Where the rates and contracts were read (primary sources, as retrieved on the dates given;
 * the fetched copies were dated 2026-12-09 to 2026-12-17). Re-check before every real run.
 */
export const PRICE_SOURCES = {
  checked: "2026-12-17",
  "claude-sonnet-5-5": ["https://platform.claude.com/docs/en/models/sonnet-5-5/overview", "https://platform.claude.com/docs/en/about-claude/pricing", "https://platform.claude.com/docs/en/build-with-claude/token-counting", "https://platform.claude.com/docs/en/api/service-tiers"],
  "gpt-6.1-sol": ["https://developers.openai.com/api/docs/models/gpt-6.1-sol", "https://developers.openai.com/api/docs/pricing", "https://developers.openai.com/api/docs/guides/token-counting", "https://developers.openai.com/api/docs/guides/priority-processing"],
};

/**
 * micro-USD per million tokens, standard tier, short context.
 * `cacheWrite` is the dearest cache-write rate (Anthropic: 1 hour). Cache reads are cheaper than
 * input at both providers and are booked at the full input rate.
 * `longContextAbove`: input size above which the provider bills the whole request at higher rates
 * (OpenAI: 2x input, 1.5x output above 272,000 input tokens). Such a request is never sent (see
 * MAX_INPUT_TOKENS); usage reporting one is not priced here but treated as unexpected.
 */
export const PRICES = {
  "claude-sonnet-5-5": { provider: "anthropic", input: 2_000_000, output: 10_000_000, cacheWrite: 4_000_000 },
  "claude-opus-5-5": { provider: "anthropic", input: 4_000_000, output: 20_000_000, cacheWrite: 8_000_000 },
  "gpt-6.1-sol": { provider: "openai", input: 2_000_000, output: 10_000_000, cacheWrite: 2_500_000, longContextAbove: 272_000 },
  "gpt-6.1-terra": { provider: "openai", input: 1_000_000, output: 5_000_000, cacheWrite: 1_250_000, longContextAbove: 272_000 },
};

/** Largest input, by the provider's own count, that is ever sent. Far below every long-context threshold. */
export const MAX_INPUT_TOKENS = 64_000;
/** Largest request body. Checked before anything is sent, also before the count. A token is at least one byte. */
export const MAX_REQUEST_BYTES = 256_000;
/** Token counts above this are not plausible for these requests and are not priced. */
export const MAX_PLAUSIBLE_TOKENS = 2_000_000;
/**
 * Regional processing or data residency costs 10 % more at both providers. It is never requested,
 * but the response does not always say whether it was applied (a project or workspace setting could
 * do it), so every bound and every booked cost includes it.
 */
const UPLIFT_NUM = 11n, UPLIFT_DEN = 10n;

const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
const plausible = (n) => isCount(n) && n <= MAX_PLAUSIBLE_TOKENS;
/** ceil(tokens * rate / 1e6) in exact integer arithmetic; null when an operand or the result is not a safe integer. */
function part(tokens, rate) {
  if (!isCount(tokens) || !isCount(rate)) return null;
  const v = (BigInt(tokens) * BigInt(rate) + BigInt(MICRO - 1)) / BigInt(MICRO);
  return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : null;
}
/** Sum of parts plus the regional uplift, rounded up; null as soon as one part is null. */
function total(...parts) {
  if (parts.some((x) => x === null)) return null;
  const sum = parts.reduce((a, b) => a + BigInt(b), 0n);
  const v = (sum * UPLIFT_NUM + UPLIFT_DEN - 1n) / UPLIFT_DEN;
  return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : null;
}
const onlyKeys = (obj, allowed) => obj && typeof obj === "object" && !Array.isArray(obj) && Object.keys(obj).every((k) => allowed.includes(k));

/** Anthropic Messages API usage. Cache reads are charged at the full input rate, cache writes at the 1-hour rate. */
function anthropic(p, u) {
  if (!onlyKeys(u, ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "cache_creation", "server_tool_use", "service_tier", "inference_geo"])) return null;
  if (!plausible(u.input_tokens) || !plausible(u.output_tokens)) return null;
  const write = u.cache_creation_input_tokens ?? 0, read = u.cache_read_input_tokens ?? 0;
  if (!plausible(write) || !plausible(read)) return null;
  if (u.cache_creation != null) {
    if (!onlyKeys(u.cache_creation, ["ephemeral_5m_input_tokens", "ephemeral_1h_input_tokens"])) return null;
    const a = u.cache_creation.ephemeral_5m_input_tokens ?? 0, b = u.cache_creation.ephemeral_1h_input_tokens ?? 0;
    if (!isCount(a) || !isCount(b) || a + b !== write) return null;
  }
  // No server tools, no priority tier, no regional surcharge are ever requested; anything else is unexpected.
  if (u.server_tool_use != null && !(onlyKeys(u.server_tool_use, Object.keys(u.server_tool_use)) && Object.values(u.server_tool_use).every((v) => v === 0))) return null;
  if (u.service_tier != null && u.service_tier !== "standard") return null;
  if (u.inference_geo != null && !["global", "not_available"].includes(u.inference_geo)) return null;
  return total(part(u.input_tokens + read, p.input), part(write, p.cacheWrite), part(u.output_tokens, p.output));
}

/** OpenAI Responses API usage. All input is charged at the full input rate; reasoning tokens are part of output. */
function openai(p, u) {
  if (!onlyKeys(u, ["input_tokens", "input_tokens_details", "output_tokens", "output_tokens_details", "total_tokens"])) return null;
  if (!plausible(u.input_tokens) || !plausible(u.output_tokens) || !isCount(u.total_tokens)) return null;
  // Long-context billing changes the rate of the whole request. It can only happen if far more was sent than allowed.
  if (p.longContextAbove != null && u.input_tokens > p.longContextAbove) return null;
  if (u.total_tokens !== u.input_tokens + u.output_tokens) return null;
  if (!onlyKeys(u.input_tokens_details, ["cached_tokens", "cache_write_tokens"]) || !isCount(u.input_tokens_details.cached_tokens)) return null;
  if (!onlyKeys(u.output_tokens_details, ["reasoning_tokens"]) || !isCount(u.output_tokens_details.reasoning_tokens)) return null;
  const write = u.input_tokens_details.cache_write_tokens ?? 0;
  if (!isCount(write) || write > u.input_tokens || u.input_tokens_details.cached_tokens > u.input_tokens) return null;
  if (u.output_tokens_details.reasoning_tokens > u.output_tokens) return null;
  return total(part(u.input_tokens - write, p.input), part(write, Math.max(p.input, p.cacheWrite)), part(u.output_tokens, p.output));
}

/** @returns {number|null} micro-USD, or null when the usage cannot be trusted. */
export function costMicro(model, usage, prices = PRICES) {
  const p = prices[model];
  if (!p) return null;
  return p.provider === "anthropic" ? anthropic(p, usage) : p.provider === "openai" ? openai(p, usage) : null;
}

/** Input tokens the provider reported for the model request, whatever they were billed as. */
export function usedInputTokens(model, usage, prices = PRICES) {
  const p = prices[model];
  if (!p || !usage || typeof usage !== "object") return null;
  const n = p.provider === "anthropic"
    ? (usage.input_tokens ?? NaN) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0)
    : usage.input_tokens;
  return plausible(n) ? n : null;
}

/**
 * Input the model request may use, given the provider's count for the same content. The count is
 * the best available figure, not a contract: Anthropic documents it as an estimate, and the model
 * request can carry a few tokens the count did not include. A quarter on top, at least 1024.
 */
export function allowedInputTokens(counted) {
  if (!isCount(counted) || counted === 0 || counted > MAX_INPUT_TOKENS) return null;
  return counted + Math.max(1024, Math.ceil(counted / 4));
}

/**
 * Upper bound, in the ledger's conservative terms, for one counted model request, computed before
 * the model request is sent. It is what the ledger will book at most if the provider's usage stays
 * within the allowed input and the output limit - not a limit the provider enforces.
 *   count request    booked as input (OpenAI does not document it as free; Anthropic does, booked anyway)
 *   model input      the allowed input at the dearest input rate (cache write)
 *   output           the full output limit, which includes thinking or reasoning tokens
 *   regional uplift  on everything
 * `requests` is 1: a retry is a new request with a new reservation.
 */
export function maxRequestMicro(model, { inputTokens, maxOutputTokens, requests = 1 }, prices = PRICES) {
  const p = prices[model];
  const allowed = allowedInputTokens(inputTokens);
  if (!p || allowed === null || !plausible(maxOutputTokens) || maxOutputTokens === 0 || requests !== 1) return null;
  const dear = Math.max(p.input, p.cacheWrite);
  return total(part(inputTokens, dear), part(allowed, dear), part(maxOutputTokens, p.output));
}

/**
 * Conservative booking for a count request: as if it were billed as input. `counted` is the
 * provider's count, or - when the count failed after it may have been sent - the size of the
 * request in bytes, which no token count can exceed by more than the provider's own framing.
 */
export function countSurchargeMicro(model, counted, prices = PRICES) {
  const p = prices[model];
  if (!p || !plausible(counted)) return null;
  return total(part(counted, Math.max(p.input, p.cacheWrite)));
}

/** Runner minutes: every job at its full timeout. 0 when minutes are free (public repository or within the quota is not assumed). */
export const RUNNER_MICRO_PER_MINUTE = 6_000; // USD 0.006, Linux standard runner
export function runnerBoundMicro({ jobs, timeoutMinutes, billed }) {
  if (!isCount(jobs) || !isCount(timeoutMinutes)) return null;
  return billed ? jobs * timeoutMinutes * RUNNER_MICRO_PER_MINUTE : 0;
}
