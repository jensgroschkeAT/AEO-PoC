import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, symlinkSync, linkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { callAnthropic, modelAvailable as aModel, ENDPOINT as A_URL, COUNT_ENDPOINT as A_COUNT } from "../adapters/anthropic.mjs";
import { callOpenAI, modelAvailable as oModel, ENDPOINT as O_URL, COUNT_ENDPOINT as O_COUNT } from "../adapters/openai.mjs";
import { requestJson } from "../adapters/http.mjs";
import { costMicro } from "../pricing.mjs";
import { readUntrustedFile } from "../intake.mjs";
import { reply, transport, A_OK, O_OK } from "./stubs.mjs";

const A_CNT = reply(200, { input_tokens: 1200 }), O_CNT = reply(200, { object: "response.input_tokens", input_tokens: 900 });
const a = (over = {}) => ({ apiKey: "test-key", model: "claude-sonnet-5-5", system: "S", user: "U".repeat(6000), maxOutputTokens: 4000, reservedMicro: 4_000_000, timeoutMs: 1000, ...over });
const o = (over = {}) => ({ ...a(), model: "gpt-6.1-sol", ...over });

test("anthropic: one count request, one model request, no tools, bounded output", async () => {
  const f = transport(A_CNT, reply(200, A_OK));
  const r = await callAnthropic(a({ fetchImpl: f }));
  assert.deepEqual(f.seen.map((s) => s.url), [A_COUNT, A_URL]);
  const body = JSON.parse(f.seen[1].init.body);
  assert.deepEqual(Object.keys(body).sort(), ["max_tokens", "messages", "model", "service_tier", "system"]);
  assert.equal(body.service_tier, "standard_only");
  assert.deepEqual([body.max_tokens, f.seen[1].init.redirect, r.text, r.counted], [4000, "error", "PATCH", 1200]);
  assert.equal(costMicro("claude-sonnet-5-5", r.usage), 5940, "(2400 + 3000) plus the regional uplift");
});
test("openai: one count request, one model request, nothing stored, no tools", async () => {
  const f = transport(O_CNT, reply(200, O_OK));
  const r = await callOpenAI(o({ fetchImpl: f }));
  assert.deepEqual(f.seen.map((s) => s.url), [O_COUNT, O_URL]);
  const body = JSON.parse(f.seen[1].init.body);
  assert.deepEqual([body.store, body.tools, body.background, body.service_tier, body.max_output_tokens, r.text, r.counted], [false, [], false, "default", 4000, "{}", 900]);
  assert.deepEqual(Object.keys(body).sort(), ["background", "input", "instructions", "max_output_tokens", "model", "service_tier", "store", "tools"]);
});
for (const [name, call, base, cnt, ok] of [["anthropic", callAnthropic, a, A_CNT, A_OK], ["openai", callOpenAI, o, O_CNT, O_OK]]) {
  test(`${name}: missing key sends nothing at all`, async () => {
    const f = transport();
    await assert.rejects(call(base({ apiKey: "", fetchImpl: f })), (e) => e.requestSent === false);
    assert.equal(f.seen.length, 0);
  });
  test(`${name}: a failed or odd token count means no model request`, async () => {
    for (const bad of [reply(500, { error: { type: "api_error" } }), reply(200, { input_tokens: "many" }), reply(200, {}), new Error("offline")]) {
      const f = transport(bad);
      await assert.rejects(call(base({ fetchImpl: f })), (e) => e.requestSent === false);
      assert.equal(f.seen.length, 1, "only the count request");
    }
  });
  test(`${name}: a request that could exceed its reservation is not sent`, async () => {
    const f = transport(cnt);
    await assert.rejects(call(base({ reservedMicro: 1000, fetchImpl: f })), (e) => e.requestSent === false && e.nosend === "bound" && e.counted === (name === "anthropic" ? 1200 : 900) && /exceed/.test(e.message));
    assert.equal(f.seen.length, 1);
  });
  test(`${name}: provider error on the model request is not retried and counts as sent`, async () => {
    const f = transport(cnt, reply(529, { error: { type: "overloaded_error" } }));
    await assert.rejects(call(base({ fetchImpl: f })), (e) => e.requestSent === true && /HTTP 529/.test(e.message));
    assert.equal(f.seen.length, 2, "no automatic retry");
  });
  test(`${name}: timeout while the body is still being read aborts and counts as sent`, async () => {
    const slowBody = (url, init) => Promise.resolve({ ok: true, status: 200, text: () => new Promise((_, rej) => init.signal.addEventListener("abort", () => rej(new Error("aborted")))) });
    let n = 0;
    const f = (url, init) => (n++ === 0 ? Promise.resolve(cnt) : slowBody(url, init));
    await assert.rejects(call(base({ timeoutMs: 30, fetchImpl: f })), (e) => e.requestSent === true && /timeout/.test(e.message));
  });
  test(`${name}: an incomplete answer is a failure that still reports its usage`, async () => {
    const cut = name === "anthropic" ? { ...ok, stop_reason: "max_tokens" } : { ...ok, status: "incomplete", incomplete_details: { reason: "max_output_tokens" } };
    const f = transport(cnt, reply(200, cut));
    await assert.rejects(call(base({ fetchImpl: f })), (e) => { assert.deepEqual([e.requestSent, /incomplete/.test(e.message), e.usage], [true, true, cut.usage]); return true; });
  });
  test(`${name}: the key never appears in an error`, async () => {
    const f = async () => { throw new Error("connect failed for key secret-123"); };
    await assert.rejects(call(base({ apiKey: "secret-123", fetchImpl: f })), (e) => !e.message.includes("secret-123"));
  });
}
test("anthropic: tool use or a different model in the answer is rejected", async () => {
  await assert.rejects(callAnthropic(a({ fetchImpl: transport(A_CNT, reply(200, { ...A_OK, content: [{ type: "tool_use", name: "bash" }] })) })), /unexpected content block/);
  await assert.rejects(callAnthropic(a({ fetchImpl: transport(A_CNT, reply(200, { ...A_OK, model: "claude-opus-5-5" })) })), /different model/);
});
test("openai: tool calls, another model or a snapshot alias in the answer are rejected", async () => {
  await assert.rejects(callOpenAI(o({ fetchImpl: transport(O_CNT, reply(200, { ...O_OK, output: [{ type: "function_call" }] })) })), /unexpected output item/);
  await assert.rejects(callOpenAI(o({ fetchImpl: transport(O_CNT, reply(200, { ...O_OK, model: "gpt-6-astra" })) })), /different model/);
  await assert.rejects(callOpenAI(o({ fetchImpl: transport(O_CNT, reply(200, { ...O_OK, model: "gpt-6.1-sol-mini" })) })), /different model/);
});
test("http: the body is size-limited and the deadline covers it", async () => {
  const huge = { ok: true, status: 200, text: async () => "x".repeat(3_000_000) };
  await assert.rejects(requestJson({ url: "https://example.invalid", timeoutMs: 1000, fetchImpl: async () => huge }), (e) => e.requestSent === true && /too large/.test(e.message));
  const stream = { ok: true, status: 200, body: { getReader: () => { let i = 0; return { read: async () => (i++ < 30 ? { done: false, value: new Uint8Array(100_000) } : { done: true }), cancel: async () => {} }; } } };
  await assert.rejects(requestJson({ url: "https://example.invalid", timeoutMs: 1000, fetchImpl: async () => stream }), /too large/);
  await assert.rejects(requestJson({ url: "https://example.invalid", timeoutMs: 0, fetchImpl: async () => huge }), (e) => e.requestSent === false);
});
test("model availability check is a GET without a model call", async () => {
  const f = transport(reply(200, { id: "claude-sonnet-5-5" }), reply(200, { id: "gpt-6.1-sol" }), reply(404, { error: { type: "not_found_error" } }));
  assert.equal(await aModel({ apiKey: "k", model: "claude-sonnet-5-5", timeoutMs: 1000, fetchImpl: f }), true);
  assert.equal(await oModel({ apiKey: "k", model: "gpt-6.1-sol", timeoutMs: 1000, fetchImpl: f }), true);
  await assert.rejects(aModel({ apiKey: "k", model: "claude-nope", timeoutMs: 1000, fetchImpl: f }), /HTTP 404/);
  assert.deepEqual(f.seen.map((s) => [s.init.method, s.init.body]), [["GET", undefined], ["GET", undefined], ["GET", undefined]]);
});
test("intake: only one expected regular file of limited size is read", () => {
  const mk = () => mkdtempSync(join(tmpdir(), "aeo-in-"));
  let d = mk(); writeFileSync(join(d, "change.patch"), "ok");
  assert.equal(readUntrustedFile(d, "change.patch", { maxBytes: 10 }), "ok");
  assert.throws(() => readUntrustedFile(d, "change.patch", { maxBytes: 1 }), /larger than/);
  writeFileSync(join(d, "extra"), "x");
  assert.throws(() => readUntrustedFile(d, "change.patch", { maxBytes: 10 }), /exactly one file/);
  d = mk(); writeFileSync(join(d, "target"), "secret"); const e = mk(); symlinkSync(join(d, "target"), join(e, "change.patch"));
  assert.throws(() => readUntrustedFile(e, "change.patch", { maxBytes: 10 }), /not a regular file/);
  d = mk(); mkdirSync(join(d, "change.patch"));
  assert.throws(() => readUntrustedFile(d, "change.patch", { maxBytes: 10 }), /not a regular file/);
  d = mk(); const h = mk(); writeFileSync(join(h, "src"), "x"); linkSync(join(h, "src"), join(d, "change.patch"));
  assert.throws(() => readUntrustedFile(d, "change.patch", { maxBytes: 10 }), /hard-linked/);
  d = mk(); writeFileSync(join(d, "change.patch"), Buffer.from([65, 0, 66]));
  assert.throws(() => readUntrustedFile(d, "change.patch", { maxBytes: 10 }), /binary/);
});
