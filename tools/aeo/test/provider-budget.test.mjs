// AEO-04b - provider and budget hardening. Each test names the gap it closes; H1-H9 fail on the
// code before this change.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { callAnthropic, ENDPOINT as A_URL, COUNT_ENDPOINT as A_COUNT } from "../adapters/anthropic.mjs";
import { callOpenAI, ENDPOINT as O_URL, COUNT_ENDPOINT as O_COUNT } from "../adapters/openai.mjs";
import { FRAMING_TOKENS } from "../adapters/contract.mjs";
import { costMicro, maxRequestMicro, countSurchargeMicro, allowedInputTokens, MAX_INPUT_TOKENS, MAX_REQUEST_BYTES, PRICES, PRICE_SOURCES } from "../pricing.mjs";
import { NOSEND, NOTHING_SENT, COUNT_SENT, MODEL, MAX_MICRO, MAX_OUTPUT_TOKENS } from "../agent.mjs";
import { Ledger, MemoryStore, emptyState, RefusedError } from "../ledger.mjs";
import { reply, transport, A_OK, O_OK } from "./stubs.mjs";

const USER = "U".repeat(6000);
const A_CNT = () => reply(200, { input_tokens: 1200 }), O_CNT = () => reply(200, { object: "response.input_tokens", input_tokens: 900 });
const a = (over = {}) => ({ apiKey: "test-key", model: "claude-sonnet-5-5", system: "S", user: USER, maxOutputTokens: 4000, reservedMicro: 4_000_000, timeoutMs: 1000, ...over });
const o = (over = {}) => ({ ...a(), model: "gpt-6.1-sol", reservedMicro: 1_500_000, ...over });
const PROVIDERS = [["anthropic", callAnthropic, a, A_CNT, A_OK, A_URL, A_COUNT], ["openai", callOpenAI, o, O_CNT, O_OK, O_URL, O_COUNT]];
const count = (name, n) => reply(200, name === "anthropic" ? { input_tokens: n } : { object: "response.input_tokens", input_tokens: n });
const oUsage = (input, output = 10) => ({ input_tokens: input, input_tokens_details: { cached_tokens: 0 }, output_tokens: output, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: input + output });
const caught = async (p) => { try { await p; } catch (e) { return e; } assert.fail("should have been refused"); };

test("H1 pricing: long-context usage, implausible sizes and overflow are never priced", () => {
  assert.equal(costMicro("gpt-6.1-sol", oUsage(272_000)), Math.ceil((544_000 + 100) * 1.1), "at the threshold: still the short rate");
  assert.equal(costMicro("gpt-6.1-sol", oUsage(272_001)), null, "above it the whole request is billed at other rates");
  assert.equal(costMicro("gpt-6.1-terra", oUsage(300_000)), null);
  for (const n of [Number.MAX_SAFE_INTEGER, 2_000_001, 2 ** 53, 1e30, Infinity, NaN, -1, 1.5, "1000"]) {
    assert.equal(costMicro("claude-sonnet-5-5", { input_tokens: n, output_tokens: 1 }), null, String(n));
    assert.equal(costMicro("claude-sonnet-5-5", { input_tokens: 1, output_tokens: n }), null, String(n));
    assert.equal(costMicro("claude-sonnet-5-5", { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: n }), null, String(n));
    assert.equal(costMicro("gpt-6.1-sol", oUsage(1, n)), null, String(n));
    assert.equal(countSurchargeMicro("gpt-6.1-sol", n), null, String(n));
  }
  // Two large but individually plausible fields: the sum is checked in exact arithmetic, never in floating point.
  const big = costMicro("claude-sonnet-5-5", { input_tokens: 2_000_000, output_tokens: 2_000_000, cache_creation_input_tokens: 2_000_000 });
  assert.equal(big, Math.ceil((4_000_000 + 8_000_000 + 20_000_000) * 1.1));
  assert.ok(Number.isSafeInteger(big));
});

test("H2 pricing: regional uplift is part of every booked cost and every bound; cache is never booked below input", () => {
  assert.equal(costMicro("claude-sonnet-5-5", { input_tokens: 1_000_000, output_tokens: 0 }), 2_200_000);
  assert.equal(costMicro("gpt-6.1-sol", oUsage(100_000, 0)), 220_000);
  const cached = { input_tokens: 100_000, input_tokens_details: { cached_tokens: 100_000 }, output_tokens: 0, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 100_000 };
  assert.equal(costMicro("gpt-6.1-sol", cached), 220_000, "cached input at the full input rate");
  assert.equal(costMicro("gpt-6.1-sol", { ...cached, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 100_000 } }), 550_000, "cache writes without a split by retention at the dearest write rate");
  assert.equal(costMicro("claude-sonnet-5-5", { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 100_000 }), 220_000);
  assert.equal(costMicro("claude-sonnet-5-5", { input_tokens: 1, output_tokens: 1, service_tier: "priority" }), null);
  assert.equal(costMicro("claude-sonnet-5-5", { input_tokens: 1, output_tokens: 1, service_tier: "batch" }), null);
  assert.equal(costMicro("claude-sonnet-5-5", { input_tokens: 1, output_tokens: 1, inference_geo: "us" }), null);
  assert.equal(costMicro("claude-sonnet-5-5", { untrusted: "served by an unexpected service tier" }), null, "the marker of a broken contract cannot be priced");
  assert.equal(costMicro("gpt-6.1-sol", { untrusted: "x" }), null);
});

test("H3 bound: small input ceiling, and the worst case of both models fits its reservation", () => {
  assert.equal(MAX_INPUT_TOKENS, 64_000);
  assert.equal(maxRequestMicro("gpt-6.1-sol", { inputTokens: 64_001, maxOutputTokens: 2000 }), null, "above the ceiling there is no bound, so nothing is sent");
  assert.equal(maxRequestMicro("claude-sonnet-5-5", { inputTokens: 900_000, maxOutputTokens: 8000 }), null);
  assert.equal(allowedInputTokens(1000), 2024, "a quarter on top, at least 1024");
  assert.equal(allowedInputTokens(64_000), 80_000);
  assert.equal(allowedInputTokens(64_001), null);
  for (const kind of ["develop", "review"]) {
    const worst = maxRequestMicro(MODEL[kind], { inputTokens: MAX_INPUT_TOKENS, maxOutputTokens: MAX_OUTPUT_TOKENS[kind] });
    assert.ok(worst !== null && worst <= MAX_MICRO[kind], `${kind}: ${worst}`);
    // The bound covers what the ledger books when the provider uses everything that is allowed.
    const usage = kind === "develop" ? { input_tokens: 80_000, output_tokens: MAX_OUTPUT_TOKENS[kind] } : oUsage(80_000, MAX_OUTPUT_TOKENS[kind]);
    assert.ok(worst >= costMicro(MODEL[kind], usage) + countSurchargeMicro(MODEL[kind], MAX_INPUT_TOKENS));
  }
  assert.ok(MAX_INPUT_TOKENS < PRICES["gpt-6.1-sol"].longContextAbove / 4, "far below the long-context threshold");
  assert.equal(PRICE_SOURCES.checked, "2026-12-17");
  for (const m of Object.values(MODEL)) assert.ok(PRICE_SOURCES[m].every((u) => u.startsWith("https://")), m);
});

for (const [name, call, base, cnt, ok, URL_, COUNT] of PROVIDERS) {
  test(`H4 ${name}: a request above the byte ceiling sends nothing, not even the count`, async () => {
    const f = transport();
    const e = await caught(call(base({ user: "U".repeat(MAX_REQUEST_BYTES), fetchImpl: f })));
    assert.deepEqual([e.requestSent, e.nosend, e.counted, f.seen.length], [false, "input-limit", null, 0]);
  });
  test(`H4 ${name}: a count above the input ceiling stops before the model request and stays booked`, async () => {
    const f = transport(count(name, 64_001));
    const e = await caught(call(base({ user: "U".repeat(200_000), fetchImpl: f })));
    assert.deepEqual([e.requestSent, e.nosend, e.counted, f.seen.map((s) => s.url)], [false, "input-limit-count", 64_001, [COUNT]]);
  });
  test(`H5 ${name}: a failed, timed-out, malformed or oversized count is never free`, async () => {
    const hang = (url, init) => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted"))));
    const cases = [reply(500, { error: { type: "api_error" } }), reply(429, { error: { type: "rate_limit_error" } }), new Error("socket hang up"), hang,
      count(name, "many"), count(name, 0), count(name, -5), count(name, 12.5), count(name, null), count(name, 9_007_199_254_740_991), count(name, 2 ** 60), reply(200, {}), reply(200, []),
      count(name, 6000 + 400 + FRAMING_TOKENS + 1)];
    for (const [i, bad] of cases.entries()) {
      const seen = [];
      const f = typeof bad === "function" ? (url, init) => { seen.push(url); return bad(url, init); } : Object.assign(transport(bad), {});
      const e = await caught(call(base({ timeoutMs: 40, fetchImpl: f })));
      assert.deepEqual([e.requestSent, e.nosend], [false, "count"], `case ${i}`);
      assert.match(e.message, /token count failed/);
      assert.ok(Number.isSafeInteger(e.counted) && e.counted > 6000 && e.counted < 6000 + 400 + FRAMING_TOKENS + 1, `case ${i}: booked by request size (${e.counted})`);
      assert.ok(countSurchargeMicro(base().model, e.counted) > 0, `case ${i}: a positive amount is booked`);
      assert.equal((f.seen ?? seen).length, 1, `case ${i}: only the count request`);
    }
  });
  test(`H6 ${name}: a stop between count and model request prevents the model request`, async () => {
    for (const [hook, nosend] of [[() => ({ nosend: "stop-after-count", error: "stop signal is set" }), "stop-after-count"], [() => ({ nosend: "ledger-after-count", error: "no held reservation" }), "ledger-after-count"],
      [() => { throw new Error("remote unreachable"); }, "stop-after-count"], [async () => { throw new Error("x"); }, "stop-after-count"], [() => undefined, "stop-after-count"], [() => true, "stop-after-count"], [() => ({ nosend: "bogus" }), "stop-after-count"]]) {
      const f = transport(cnt(), reply(200, ok));
      const e = await caught(call(base({ fetchImpl: f, beforeInference: hook })));
      assert.deepEqual([e.requestSent, e.nosend, e.counted > 0, f.seen.map((s) => s.url)], [false, nosend, true, [COUNT]], String(hook));
    }
    let asked = null;
    const f = transport(cnt(), reply(200, ok));
    const r = await call(base({ fetchImpl: f, beforeInference: (x) => { asked = { ...x, requestsSoFar: f.seen.length }; return null; } }));
    assert.deepEqual([asked.requestsSoFar, asked.counted === r.counted, f.seen.map((s) => s.url)], [1, true, [COUNT, URL_]], "asked exactly once, after the count and before the model request");
  });
  test(`H9 ${name}: usage above what the count allows breaks the contract`, async () => {
    const counted = name === "anthropic" ? 1200 : 900, allowed = allowedInputTokens(counted);
    const withUsage = (u) => ({ ...ok, usage: { ...ok.usage, ...u } });
    const total = (u) => (name === "openai" ? { ...u, total_tokens: u.input_tokens + (u.output_tokens ?? ok.usage.output_tokens) } : u);
    for (const u of [total({ input_tokens: allowed + 1 }), total({ input_tokens: 300_000 }), total({ input_tokens: counted, output_tokens: 4001 }), ...(name === "anthropic" ? [{ cache_read_input_tokens: allowed }, { cache_creation_input_tokens: allowed }] : [])]) {
      const e = await caught(call(base({ fetchImpl: transport(cnt(), reply(200, withUsage(u))) })));
      assert.deepEqual([e.requestSent, costMicro(base().model, e.usage), Object.keys(e.usage)], [true, null, ["untrusted"]], JSON.stringify(u));
    }
    const fine = await call(base({ fetchImpl: transport(cnt(), reply(200, withUsage(total({ input_tokens: allowed })))) }));
    assert.ok(costMicro(base().model, fine.usage) > 0, "exactly the allowed input is fine");
    const noUsage = { ...ok }; delete noUsage.usage;
    const e = await caught(call(base({ fetchImpl: transport(cnt(), reply(200, noUsage)) })));
    assert.deepEqual([e.requestSent, costMicro(base().model, e.usage)], [true, null], "no usage at all");
  });
}

test("H7 openai: explicit standard tier; any other tier, a background run or attached tools break the contract", async () => {
  for (const [over, why] of [[{ service_tier: "priority" }, /service tier/], [{ service_tier: "flex" }, /service tier/], [{ service_tier: "fast" }, /service tier/], [{ service_tier: "ultrafast" }, /service tier/],
    [{ service_tier: "auto" }, /service tier/], [{ service_tier: "scale" }, /service tier/], [{ service_tier: null }, /service tier/], [{ service_tier: undefined }, /service tier/],
    [{ background: true }, /background/], [{ tools: [{ type: "web_search" }] }, /tools/]]) {
    const f = transport(O_CNT(), reply(200, { ...O_OK, ...over }));
    const e = await caught(callOpenAI(o({ fetchImpl: f })));
    assert.match(e.message, why);
    assert.deepEqual([e.requestSent, e.counted, costMicro("gpt-6.1-sol", e.usage), f.seen.length], [true, 900, null, 2], JSON.stringify(over));
  }
});
test("H7 anthropic: explicit standard tier; a reported priority or batch tier or another region breaks the contract", async () => {
  for (const [usage, why] of [[{ service_tier: "priority" }, /service tier/], [{ service_tier: "batch" }, /service tier/], [{ service_tier: "auto" }, /service tier/], [{ inference_geo: "us" }, /region/], [{ inference_geo: "eu" }, /region/]]) {
    const e = await caught(callAnthropic(a({ fetchImpl: transport(A_CNT(), reply(200, { ...A_OK, usage: { ...A_OK.usage, ...usage } })) })));
    assert.match(e.message, why);
    assert.deepEqual([e.requestSent, costMicro("claude-sonnet-5-5", e.usage)], [true, null], JSON.stringify(usage));
  }
  for (const usage of [{ service_tier: "standard" }, { service_tier: "standard", inference_geo: "global" }, {}]) {
    const r = await callAnthropic(a({ fetchImpl: transport(A_CNT(), reply(200, { ...A_OK, usage: { ...A_OK.usage, ...usage } })) }));
    assert.ok(costMicro("claude-sonnet-5-5", r.usage) > 0, JSON.stringify(usage));
  }
});
test("H8 model identity: the requested model or a dated snapshot of it, nothing else", async () => {
  for (const m of ["claude-opus-5-5", "claude-sonnet-5", "claude-sonnet-5-5-latest", "claude-sonnet-5-5-fast", "claude-sonnet-5-5-2026", "claude-sonnet-5-50", "", null, 7, undefined]) {
    const e = await caught(callAnthropic(a({ fetchImpl: transport(A_CNT(), reply(200, { ...A_OK, model: m })) })));
    assert.deepEqual([/different model/.test(e.message), e.requestSent, costMicro("claude-sonnet-5-5", e.usage)], [true, true, null], String(m));
  }
  for (const m of ["gpt-6.2-sol", "gpt-6.1-terra", "gpt-6.1-sol-mini", "gpt-6.1-sol-fast", "gpt-6.1-sol-20261101", "gpt-6.1", "", null]) {
    const e = await caught(callOpenAI(o({ fetchImpl: transport(O_CNT(), reply(200, { ...O_OK, model: m })) })));
    assert.deepEqual([/different model/.test(e.message), e.requestSent, costMicro("gpt-6.1-sol", e.usage)], [true, true, null], String(m));
  }
  assert.equal((await callAnthropic(a({ fetchImpl: transport(A_CNT(), reply(200, { ...A_OK, model: "claude-sonnet-5-5-20261104" })) }))).text, "PATCH");
  assert.equal((await callOpenAI(o({ fetchImpl: transport(O_CNT(), reply(200, { ...O_OK, model: "gpt-6.1-sol-2026-11-04" })) }))).text, "{}");
});

test("H10 no key: nothing is sent, and it is said which case it is", async () => {
  for (const [, call, base] of PROVIDERS) for (const apiKey of ["", undefined, null]) {
    const f = transport();
    const e = await caught(call(base({ apiKey, fetchImpl: f })));
    assert.deepEqual([e.requestSent, e.nosend, e.counted, f.seen.length], [false, "no-key", null, 0]);
  }
});

test("H11 the ledger keeps 'nothing sent', 'count sent' and 'model request sent' apart", () => {
  assert.deepEqual(NOTHING_SENT.filter((x) => COUNT_SENT.includes(x)), []);
  assert.deepEqual([...NOTHING_SENT, ...COUNT_SENT], NOSEND);
  for (const x of ["count", "input-limit-count", "bound", "stop-after-count", "ledger-after-count"]) assert.ok(COUNT_SENT.includes(x), x);
  const l = new Ledger(new MemoryStore(emptyState()));
  const fence = l.openOrder("o1", "k".repeat(16)).order.attempt;
  l.reserve("r1", "o1", 1_000_000, fence); l.reserve("r2", "o1", 1_000_000, fence); l.reserve("r3", "o1", 1_000_000, fence);
  assert.deepEqual([l.abort("r1", { requestSent: false, outcome: "count-possibly-sent" }).state, l.snapshot().reservations.r1.outcome], ["released", "count-possibly-sent"]);
  assert.deepEqual([l.abort("r2", { outcome: "count-unknown-size" }).state, l.snapshot().reservations.r2.actualMicro], ["aborted-charged", 1_000_000]);
  assert.equal(l.settle("r3", 5000, { outcome: "model-request-sent" }).outcome, "model-request-sent");
  const b = l.snapshot().budget;
  assert.deepEqual([b.spentMicro, b.reservedMicro], [1_005_000, 0], "nothing stays reserved");
});

test("H12 a real order gets the initial attempt and one rework; the limit can only go down", () => {
  const l = new Ledger(new MemoryStore(emptyState()));
  const key = "k".repeat(16);
  const fence = l.openOrder("o1", key, { maxCycles: 1 }).order.attempt;
  assert.equal(l.nextCycle("o1", fence), 1);
  assert.throws(() => l.nextCycle("o1", fence), RefusedError);
  // Default (mock, tests): the ledger's own limit of three.
  const f2 = (() => { l.setStatus("o1", "aeo:approved", {}, fence); return l.openOrder("o2", "m".repeat(16)).order.attempt; })();
  for (const n of [1, 2, 3]) assert.equal(l.nextCycle("o2", f2), n);
  assert.throws(() => l.nextCycle("o2", f2), RefusedError);
  // A request for more than the ledger allows changes nothing; nonsense is refused.
  l.setStatus("o2", "aeo:approved", {}, f2);
  const f3 = l.openOrder("o3", "n".repeat(16), { maxCycles: 99 }).order.attempt;
  for (const n of [1, 2, 3]) assert.equal(l.nextCycle("o3", f3), n);
  assert.throws(() => l.nextCycle("o3", f3), RefusedError);
  for (const bad of [-1, 1.5, "1", NaN]) assert.throws(() => new Ledger(new MemoryStore(emptyState())).openOrder("x", key, { maxCycles: bad }), RefusedError);
  const run = readFileSync(fileURLToPath(new URL("../run.mjs", import.meta.url)), "utf8");
  assert.match(run, /export const REAL_MAX_REWORK = 1;/);
  assert.match(run, /openOrder\(order\.id, key, MODE === "real" \? \{ maxCycles: REAL_MAX_REWORK \} : \{\}\)/);
});
