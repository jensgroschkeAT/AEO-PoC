// Trusted price table and cost calculation in integer micro-USD.
// Cost is computed from the usage object of the provider's API response as
// read by the trusted adapter. Nothing a model writes is used. Every component
// is rounded up, the dearest applicable rate is used where a field could be
// billed at several rates, and anything unexpected yields null (the ledger
// then books the reserved maximum and locks the budget).

export const MICRO = 1_000_000;

/** micro-USD per million tokens. Checked against the providers' pricing pages on 2026-12-16. */
export const PRICES = {
  "claude-sonnet-5-5": { provider: "anthropic", input: 2_000_000, output: 10_000_000, cacheWrite: 4_000_000 },
  "claude-opus-5-5": { provider: "anthropic", input: 4_000_000, output: 20_000_000, cacheWrite: 8_000_000 },
  "gpt-6.1-sol": { provider: "openai", input: 2_000_000, output: 10_000_000, cacheWrite: 2_500_000 },
  "gpt-6.1-terra": { provider: "openai", input: 1_000_000, output: 5_000_000, cacheWrite: 1_250_000 },
};

const isCount = (n) => Number.isSafeInteger(n) && n >= 0;
const part = (tokens, rate) => Math.ceil((tokens * rate) / MICRO);
const onlyKeys = (obj, allowed) => obj && typeof obj === "object" && !Array.isArray(obj) && Object.keys(obj).every((k) => allowed.includes(k));

/** Anthropic Messages API usage. Cache reads are charged at the full input rate, cache writes at the 1-hour rate. */
function anthropic(p, u) {
  if (!onlyKeys(u, ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "cache_creation", "server_tool_use", "service_tier", "inference_geo"])) return null;
  if (!isCount(u.input_tokens) || !isCount(u.output_tokens)) return null;
  const write = u.cache_creation_input_tokens ?? 0, read = u.cache_read_input_tokens ?? 0;
  if (!isCount(write) || !isCount(read)) return null;
  if (u.cache_creation != null) {
    if (!onlyKeys(u.cache_creation, ["ephemeral_5m_input_tokens", "ephemeral_1h_input_tokens"])) return null;
    const a = u.cache_creation.ephemeral_5m_input_tokens ?? 0, b = u.cache_creation.ephemeral_1h_input_tokens ?? 0;
    if (!isCount(a) || !isCount(b) || a + b !== write) return null;
  }
  // No server tools, no priority tier, no regional surcharge are ever requested; anything else is unexpected.
  if (u.server_tool_use != null && !(onlyKeys(u.server_tool_use, Object.keys(u.server_tool_use)) && Object.values(u.server_tool_use).every((v) => v === 0))) return null;
  if (u.service_tier != null && u.service_tier !== "standard") return null;
  if (u.inference_geo != null && !["global", "not_available"].includes(u.inference_geo)) return null;
  return part(u.input_tokens + read, p.input) + part(write, p.cacheWrite) + part(u.output_tokens, p.output);
}

/** OpenAI Responses API usage. All input is charged at the full input rate; reasoning tokens are part of output. */
function openai(p, u) {
  if (!onlyKeys(u, ["input_tokens", "input_tokens_details", "output_tokens", "output_tokens_details", "total_tokens"])) return null;
  if (!isCount(u.input_tokens) || !isCount(u.output_tokens) || !isCount(u.total_tokens)) return null;
  if (u.total_tokens !== u.input_tokens + u.output_tokens) return null;
  if (!onlyKeys(u.input_tokens_details, ["cached_tokens", "cache_write_tokens"]) || !isCount(u.input_tokens_details.cached_tokens)) return null;
  if (!onlyKeys(u.output_tokens_details, ["reasoning_tokens"]) || !isCount(u.output_tokens_details.reasoning_tokens)) return null;
  const write = u.input_tokens_details.cache_write_tokens ?? 0;
  if (!isCount(write) || write > u.input_tokens || u.input_tokens_details.cached_tokens > u.input_tokens) return null;
  if (u.output_tokens_details.reasoning_tokens > u.output_tokens) return null;
  return part(u.input_tokens - write, p.input) + part(write, Math.max(p.input, p.cacheWrite)) + part(u.output_tokens, p.output);
}

/** @returns {number|null} micro-USD, or null when the usage cannot be trusted. */
export function costMicro(model, usage, prices = PRICES) {
  const p = prices[model];
  if (!p) return null;
  return p.provider === "anthropic" ? anthropic(p, usage) : p.provider === "openai" ? openai(p, usage) : null;
}

/**
 * Binding upper bound for one model request, computed before it is sent.
 * `inputTokens` is the count returned by the provider's own token counting
 * endpoint for exactly this request. The count request itself is assumed to be
 * billed like input (it is documented as a cost-control aid; that it is free
 * is not relied on), hence the factor two. Output is the full output limit,
 * which includes thinking or reasoning tokens. `requests` is 1: a retry is a
 * new request with a new reservation.
 */
export function maxRequestMicro(model, { inputTokens, maxOutputTokens, requests = 1 }, prices = PRICES) {
  const p = prices[model];
  if (!p || !isCount(inputTokens) || inputTokens === 0 || !isCount(maxOutputTokens) || maxOutputTokens === 0 || requests !== 1) return null;
  return 2 * part(inputTokens, Math.max(p.input, p.cacheWrite)) + part(maxOutputTokens, p.output);
}

/** Conservative booking for the count request: as if it were billed as input. */
export function countSurchargeMicro(model, counted, prices = PRICES) {
  const p = prices[model];
  if (!p || !isCount(counted)) return null;
  return part(counted, Math.max(p.input, p.cacheWrite));
}

/** Runner minutes: every job at its full timeout. 0 when minutes are free (public repository or within the quota is not assumed). */
export const RUNNER_MICRO_PER_MINUTE = 6_000; // USD 0.006, Linux standard runner
export function runnerBoundMicro({ jobs, timeoutMinutes, billed }) {
  if (!isCount(jobs) || !isCount(timeoutMinutes)) return null;
  return billed ? jobs * timeoutMinutes * RUNNER_MICRO_PER_MINUTE : 0;
}
