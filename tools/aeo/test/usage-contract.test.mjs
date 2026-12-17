// AEO-05b - usage contract. The first real development request was answered with a usage object
// that carried two fields the price check did not know (`output_tokens_details.thinking_tokens`
// and `speed`). It was not priced, the whole reservation was booked and the budget locked.
// U1 holds the usage of that request exactly as the provider sent it. U1, U2, U5 and U6 fail on
// the code before this change.
import { test } from "node:test";
import assert from "node:assert/strict";
import { callAnthropic } from "../adapters/anthropic.mjs";
import { callOpenAI } from "../adapters/openai.mjs";
import { costMicro, costProblem, countSurchargeMicro, maxRequestMicro, MAX_INPUT_TOKENS, PRICES, PRICE_SOURCES } from "../pricing.mjs";
import { MODEL, MAX_MICRO, MAX_OUTPUT_TOKENS } from "../agent.mjs";
import { reply, transport, A_OK, O_OK } from "./stubs.mjs";

const SONNET = "claude-sonnet-5-5", SOL = "gpt-6.1-sol";
/** Usage of the first real development request (run 50026243855, reservation ...:a1:develop:0), unchanged. */
const REAL_USAGE = { input_tokens: 762, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 }, output_tokens: 676, output_tokens_details: { thinking_tokens: 377 }, service_tier: "standard", inference_geo: "global", speed: "standard" };
const REAL_COUNTED = 762;
const a = (over = {}) => ({ apiKey: "test-key", model: SONNET, system: "S", user: "U".repeat(6000), maxOutputTokens: 8000, reservedMicro: 4_000_000, timeoutMs: 1000, ...over });
const o = (over = {}) => ({ ...a(), model: SOL, maxOutputTokens: 2000, reservedMicro: 1_500_000, ...over });
const A_CNT = () => reply(200, { input_tokens: 1200 }), O_CNT = () => reply(200, { object: "response.input_tokens", input_tokens: 900 });
const oUsage = (input, details = {}, output = 10) => ({ input_tokens: input, input_tokens_details: { cached_tokens: 0, ...details }, output_tokens: output, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: input + output });
const caught = async (p) => { try { await p; } catch (e) { return e; } assert.fail("should have been refused"); };
const up = (n) => Math.ceil((n * 11) / 10 - 1e-9);

test("U1 the usage of the first real request is priced at the standard rates", () => {
  // 762 input at USD 2 and 676 output at USD 10 per million, plus the regional uplift, every part rounded up.
  assert.equal(costMicro(SONNET, REAL_USAGE), up(762 * 2 + 676 * 10));
  assert.equal(costMicro(SONNET, REAL_USAGE), 9113);
  assert.equal(costProblem(SONNET, REAL_USAGE), null);
  assert.equal(costMicro(SONNET, REAL_USAGE) + countSurchargeMicro(SONNET, REAL_COUNTED), 12_466, "what the ledger books for this request, the token count included");
  assert.ok(12_466 < MAX_MICRO.develop / 300, "far below the reservation that was booked instead");
});

test("U2 thinking tokens are a part of the output tokens and are never charged twice", () => {
  const without = { ...REAL_USAGE }; delete without.output_tokens_details;
  const base = costMicro(SONNET, without);
  for (const thinking of [0, 1, 377, 675, 676]) {
    assert.equal(costMicro(SONNET, { ...REAL_USAGE, output_tokens_details: { thinking_tokens: thinking } }), base, `thinking ${thinking}`);
  }
  // The amount depends on output_tokens alone: the same thinking with more output costs exactly the extra output.
  const more = costMicro(SONNET, { ...REAL_USAGE, output_tokens: 1676 }) - base;
  assert.ok(more >= 11_000 && more <= 11_001, "1000 output tokens at USD 10 per million plus the uplift (each amount rounded up once)");
  // A breakdown that claims more thinking than output contradicts the provider's own definition.
  for (const thinking of [677, 8001, -1, 1.5, "377", null, NaN, 2 ** 53]) {
    const usage = { ...REAL_USAGE, output_tokens_details: { thinking_tokens: thinking } };
    if (thinking === null) { assert.equal(costMicro(SONNET, usage), base, "a missing figure is no figure"); continue; }
    assert.equal(costMicro(SONNET, usage), null, String(thinking));
  }
  for (const details of [{ thinking_tokens: 1, reasoning_tokens: 1 }, { thinking_tokens: 1, priced_tokens: 5 }, [], "377", 377]) {
    assert.equal(costMicro(SONNET, { ...REAL_USAGE, output_tokens_details: details }), null, JSON.stringify(details));
  }
  assert.equal(costMicro(SONNET, { ...REAL_USAGE, output_tokens_details: {} }), base);
});

test("U3 only standard rates are priced: fast mode, another tier or region, and every unknown field are not", () => {
  for (const [over, why] of [[{ speed: "fast" }, /speed/], [{ speed: "turbo" }, /speed/], [{ speed: "" }, /speed/], [{ speed: 1 }, /speed/],
    [{ service_tier: "priority" }, /tier/], [{ service_tier: "batch" }, /tier/], [{ inference_geo: "us" }, /region/],
    [{ server_tool_use: { web_search_requests: 1, web_fetch_requests: 0 } }, /server tool/],
    [{ iterations: [] }, /unknown field 'iterations'/], [{ output_tokens_detail: {} }, /unknown field/], [{ surcharge_micro: 5 }, /unknown field 'surcharge_micro'/]]) {
    const usage = { ...REAL_USAGE, ...over };
    assert.equal(costMicro(SONNET, usage), null, JSON.stringify(over));
    assert.match(costProblem(SONNET, usage), why, JSON.stringify(over));
  }
  for (const ok of [{ speed: null }, { speed: undefined }, { server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 } }]) assert.equal(costMicro(SONNET, { ...REAL_USAGE, ...ok }), 9113, JSON.stringify(ok));
  // The name of an unknown field comes from the provider: it reaches the log shortened and without control characters.
  const odd = costProblem(SONNET, { ...REAL_USAGE, ["x\n::error::" + "y".repeat(200)]: 1 });
  assert.ok(odd.length < 70 && !/[\n:]/.test(odd.replace("unknown field ", "")), odd);
  for (const u of [null, undefined, [], "usage", 5]) { assert.equal(costMicro(SONNET, u), null); assert.equal(typeof costProblem(SONNET, u), "string"); }
  assert.equal(costProblem("claude-unknown", REAL_USAGE), "no price for this model");
});

test("U4 anthropic adapter: the real answer shape (thinking block, real usage) is accepted and priced; fast speed breaks the contract", async () => {
  const answer = { ...A_OK, content: [{ type: "thinking", thinking: "", signature: "s" }, { type: "text", text: "PATCH" }], usage: { ...REAL_USAGE, input_tokens: 1200 } };
  const f = transport(A_CNT(), reply(200, answer));
  const r = await callAnthropic(a({ fetchImpl: f }));
  assert.deepEqual([r.text, r.counted, r.usage], ["PATCH", 1200, answer.usage]);
  assert.equal(costMicro(SONNET, r.usage), up(1200 * 2 + 676 * 10));
  const body = JSON.parse(f.seen[1].init.body);
  assert.deepEqual(Object.keys(body).sort(), ["max_tokens", "messages", "model", "service_tier", "system"], "neither a speed nor a thinking parameter is ever sent");
  for (const speed of ["fast", "priority", ""]) {
    const e = await caught(callAnthropic(a({ fetchImpl: transport(A_CNT(), reply(200, { ...answer, usage: { ...answer.usage, speed } })) })));
    assert.match(e.message, /unexpected speed/);
    assert.deepEqual([e.requestSent, e.counted, costMicro(SONNET, e.usage), Object.keys(e.usage)], [true, 1200, null, ["untrusted"]], speed);
  }
  // Thinking counts toward the output limit: usage above it still breaks the contract, whatever the breakdown says.
  const e = await caught(callAnthropic(a({ fetchImpl: transport(A_CNT(), reply(200, { ...answer, usage: { ...answer.usage, output_tokens: 8001, output_tokens_details: { thinking_tokens: 8000 } } })) })));
  assert.match(e.message, /output usage above the limit/);
});

test("U5 openai: cache writes and their split by retention are priced at their own rates, never below", () => {
  const p = PRICES[SOL];
  assert.deepEqual([p.cacheWrite, p.cacheWriteLong], [p.input * 1.25, p.input * 2.5], "30 minutes at 1.25x input, 12 hours at 2.5x");
  // The documented shape with nothing written: priced as plain input.
  assert.equal(costMicro(SOL, oUsage(100_000, { cache_write_tokens: 0 }, 0)), 220_000);
  assert.equal(costMicro(SOL, oUsage(100_000, { cache_write_tokens: 0, cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: 0 } }, 0)), 220_000);
  // 40,000 written with the default retention.
  assert.equal(costMicro(SOL, oUsage(100_000, { cache_write_tokens: 40_000, cache_write_tokens_details: { ttl_30m_tokens: 40_000, ttl_12h_tokens: 0 } }, 0)), up(60_000 * 2 + 40_000 * 2.5));
  // The same amount with the long retention costs twice the write rate.
  assert.equal(costMicro(SOL, oUsage(100_000, { cache_write_tokens: 40_000, cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: 40_000 } }, 0)), up(60_000 * 2 + 40_000 * 5));
  // What the split leaves unexplained, and a write without any split, is booked at the long rate.
  assert.equal(costMicro(SOL, oUsage(100_000, { cache_write_tokens: 40_000, cache_write_tokens_details: { ttl_30m_tokens: 10_000, ttl_12h_tokens: 0 } }, 0)), up(60_000 * 2 + 10_000 * 2.5 + 30_000 * 5));
  assert.equal(costMicro(SOL, oUsage(100_000, { cache_write_tokens: 40_000 }, 0)), up(60_000 * 2 + 40_000 * 5));
  assert.equal(costMicro(SOL, oUsage(100_000, { cache_write_tokens: 40_000, cache_write_tokens_details: null }, 0)), up(60_000 * 2 + 40_000 * 5));
  // A split larger than the write, an unknown retention or an odd shape is not priced.
  for (const [details, why] of [[{ ttl_30m_tokens: 40_001, ttl_12h_tokens: 0 }, /does not add up/], [{ ttl_30m_tokens: 30_000, ttl_12h_tokens: 10_001 }, /does not add up/], [{ ttl_30m_tokens: -1, ttl_12h_tokens: 0 }, /does not add up/],
    [{ ttl_30m_tokens: 1.5 }, /does not add up/], [{ ttl_30m_tokens: 0, ttl_24h_tokens: 0 }, /unexpected shape/], [[], /unexpected shape/], [7, /unexpected shape/]]) {
    const usage = oUsage(100_000, { cache_write_tokens: 40_000, cache_write_tokens_details: details }, 0);
    assert.equal(costMicro(SOL, usage), null, JSON.stringify(details));
    assert.match(costProblem(SOL, usage), why, JSON.stringify(details));
  }
  for (const over of [{ input_tokens_details: { cached_tokens: 0, discounted_tokens: 0 } }, { output_tokens_details: { reasoning_tokens: 0, audio_tokens: 0 } }, { tool_tokens: 0 }]) {
    assert.equal(costMicro(SOL, { ...oUsage(1000), ...over }), null, JSON.stringify(over));
  }
  // Reasoning tokens are part of the output tokens and are not added.
  assert.equal(costMicro(SOL, { ...oUsage(1000, {}, 500), output_tokens_details: { reasoning_tokens: 400 } }), costMicro(SOL, oUsage(1000, {}, 500)));
  assert.equal(costMicro(SOL, { ...oUsage(1000, {}, 500), output_tokens_details: { reasoning_tokens: 501 } }), null);
});

test("U6 openai adapter: the documented answer with a cache split is accepted; reported hosted tool usage breaks the contract", async () => {
  const usage = { input_tokens: 900, input_tokens_details: { cache_write_tokens: 0, cached_tokens: 0, cache_write_tokens_details: { ttl_12h_tokens: 0, ttl_30m_tokens: 0 } }, output_tokens: 120, output_tokens_details: { reasoning_tokens: 64 }, total_tokens: 1020 };
  const zeroTools = { image_gen: { input_tokens: 0, input_tokens_details: { image_tokens: 0, text_tokens: 0 }, output_tokens: 0, total_tokens: 0 }, web_search: { num_requests: 0 } };
  for (const extra of [{}, { tool_usage: zeroTools }, { tool_usage: null }]) {
    const r = await callOpenAI(o({ fetchImpl: transport(O_CNT(), reply(200, { ...O_OK, usage, ...extra })) }));
    assert.equal(costMicro(SOL, r.usage), up(900 * 2 + 120 * 10), JSON.stringify(Object.keys(extra)));
  }
  for (const tool_usage of [{ ...zeroTools, web_search: { num_requests: 1 } }, { ...zeroTools, image_gen: { ...zeroTools.image_gen, total_tokens: 12 } }, { code_interpreter: { sessions: 1 } }]) {
    const e = await caught(callOpenAI(o({ fetchImpl: transport(O_CNT(), reply(200, { ...O_OK, usage, tool_usage })) })));
    assert.match(e.message, /hosted tool usage/);
    assert.deepEqual([e.requestSent, e.counted, costMicro(SOL, e.usage)], [true, 900, null], JSON.stringify(tool_usage));
  }
});

test("U7 the bound of both models covers every accepted way the input can be billed", () => {
  for (const kind of ["develop", "review"]) {
    const model = MODEL[kind], out = MAX_OUTPUT_TOKENS[kind];
    const bound = maxRequestMicro(model, { inputTokens: MAX_INPUT_TOKENS, maxOutputTokens: out });
    assert.ok(bound !== null && bound <= MAX_MICRO[kind], `${kind}: ${bound}`);
    const worst = kind === "develop"
      ? { input_tokens: 0, cache_creation_input_tokens: 80_000, cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 80_000 }, output_tokens: out, output_tokens_details: { thinking_tokens: out }, speed: "standard" }
      : oUsage(80_000, { cache_write_tokens: 80_000, cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: 80_000 } }, out);
    const cost = costMicro(model, worst);
    assert.ok(cost !== null && bound >= cost + countSurchargeMicro(model, MAX_INPUT_TOKENS), `${kind}: bound ${bound}, worst accepted usage ${cost}`);
  }
  assert.equal(maxRequestMicro(SOL, { inputTokens: MAX_INPUT_TOKENS, maxOutputTokens: 2000 }), 814_000);
  assert.equal(maxRequestMicro(SONNET, { inputTokens: MAX_INPUT_TOKENS, maxOutputTokens: 8000 }), 721_600);
  for (const provider of ["anthropic", "openai"]) assert.ok(PRICE_SOURCES.usage[provider].every((u) => u.startsWith("https://")), provider);
});
